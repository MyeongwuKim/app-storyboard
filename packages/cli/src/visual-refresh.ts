import { localEntryPath, routeLocation } from "@app-storyboard/core/router-location";
import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { capturePage } from "@app-storyboard/core/capture-page";
import type { CapturedPage, ReplayAction } from "@app-storyboard/core/capture-page";
import { captureScope, loadCaptureStorage, matchesCaptureScope, saveCaptureScope } from "@app-storyboard/core/capture-session";
import { writeAnalysisResult } from "./analysis-cache.js";
import type { AnalysisRun, NetworkSettings } from "@app-storyboard/core/result";
import type { ProjectPlan, DataProfile } from "@app-storyboard/core/plan";
import { fixtureVisualKey } from "@app-storyboard/core/image-policy";
import { createElementAnalyzer } from "@app-storyboard/core/analyze-elements";
import { resourceKey } from "@app-storyboard/core/image-policy";
import { sourceAttribute } from "@app-storyboard/core/source-id";
import { augmentPlanImages } from "./mock-images.js";
import { compileDataProfiles } from "./data-profiles.js";
import { checkIsolatedNetwork, type resolveCaptureOptions } from "./config.js";
import { needsVisualRefresh } from "./render-reuse.js";
import { analysisLog, reportProgress, reportStage } from "./progress.js";

type State=AnalysisRun["screens"][number]["instances"][number]["states"][number];
type Endpoint=AnalysisRun["transitions"][number]["from"];
type Saved={directory:string;plan:ProjectPlan;run:AnalysisRun};
type Options = ReturnType<typeof resolveCaptureOptions> & { apiOrigins?: readonly string[]; expectedScope?: string };
const comparisonLabel = "Test API comparison";

/** 시작점과 재생 중 열 수 있는 각 화면 주소가 같은 프런트엔드에 속하는지 검사한다. */
function verifyFrameOrigins(run: AnalysisRun, origin: string) {
  function verify(value: string) {
    const url = URL.parse(value);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.origin !== origin || url.username || url.password) {
      throw new Error("All saved capture URLs must match the frontend origin.");
    }
  }
  verify(run.startUrl);
  run.startUrls?.forEach(verify);
  for (const root of run.navigation?.roots ?? []) verify(root.url);
  for (const screen of run.screens) for (const instance of screen.instances) {
    verify(instance.url);
    for (const state of instance.states) verify(state.url);
  }
}

/** 저장된 캡처의 세션·데이터 조건을 대조한다. 검증한 상태를 그대로 브라우저에 전달한다. */
export async function verifyCaptureContext(options: Options, saved: Saved) {
  if (Boolean(options.isolatedExploration) !== Boolean(saved.run.isolatedExploration))
    throw new Error("The saved run and current isolatedExploration settings differ.");
  if (options.isolatedExploration) checkIsolatedNetwork(options.server, options.network);
  verifyFrameOrigins(saved.run, options.server.origin);
  const state = options.storageStatePath
    ? await loadCaptureStorage(options.storageStatePath, options.server, options.apiOrigins) : undefined;
  const scope = captureScope(options, state);
  if (Boolean(state) !== (saved.run.session === "storage-state") || options.expectedScope && scope !== options.expectedScope ||
      !await matchesCaptureScope(saved.directory, scope)) {
    throw new Error("Cannot verify the original test session and capture settings. Use the same session and config or run a new analysis.");
  }
  return { state, scope };
}

/** 캐시를 읽을 때 인증 결과는 현재 세션과 대조한다. 게스트는 관리 서버 포트가 달라져도 이전 주소의 일관성을 확인한다. */
export async function verifyCachedCapture(options: Options, saved: Saved) {
  if (options.isolatedExploration || saved.run.isolatedExploration || options.storageStatePath || saved.run.session === "storage-state") return verifyCaptureContext(options, saved);
  verifyFrameOrigins(saved.run, new URL(saved.run.startUrl).origin);
}
type Frame={screen:AnalysisRun["screens"][number];instance:AnalysisRun["screens"][number]["instances"][number];state:State;endpoint:Endpoint};
const key=(e:Endpoint)=>JSON.stringify([e.screenId,e.instanceId,e.stateId]);
const frames=(run:AnalysisRun)=>run.screens.flatMap(screen=>screen.instances.flatMap(instance=>instance.states.map(state=>({screen,instance,state,endpoint:{screenId:screen.id,instanceId:instance.id,stateId:state.id}}))));
const selector=(token:string)=>`[${sourceAttribute}="${token}"]:visible`;
function chooseProfile(frame:Frame,profiles:DataProfile[],plan:ProjectPlan){
  const {state,instance}=frame;
  if(!state.network?.responses?.some(x=>x.source==="generated-mock"))return;
  const ops=new Set(state.network.responses.filter(x=>x.source==="generated-mock").map(x=>x.operation));
  const ids=Object.values(instance.params??{});
  const variant=state.dataVariant??"populated";
  const scored=profiles.filter(x=>x.variant===variant).map(profile=>{
    const route=plan.targets.find(t=>t.id===profile.targetId)?.path;
    const same=route===routeLocation(new URL(state.url)).pathname;
    const parameter=ids.length&&profile.fixtures.some(f=>ids.some(id=>f.variables?.includes(JSON.stringify(id))));
    const overlap=profile.fixtures.filter(f=>ops.has(f.operation)).length;
    return {profile,score:(same?100:0)+(parameter?200:0)+overlap};
  }).sort((a,b)=>b.score-a.score);
  if(scored[0]?.score&&scored[0].score!==scored[1]?.score)return scored[0].profile;
}
function positive(frame:Frame,parent?:Frame){
  const {state}=frame;
  const overlay=state.overlay;
  if(overlay&&overlay.length>20&&overlay!==parent?.state.overlay)return {visible:[selector(overlay)],hidden:[],text:[]};
  const before=new Set(parent?.state.elements?.map(x=>x.sourceSelector));
  const distinct=state.elements?.find(x=>x.bounds&&x.sourceSelector&&!before.has(x.sourceSelector)&&x.name.length<80);
  if(distinct&&parent)return {visible:[distinct.sourceSelector!],hidden:[],text:[]};
  if(state.heading&&state.heading!==parent?.state.heading)return {visible:[],hidden:[],text:[state.heading]};
  return undefined;
}
/** 저장된 검증 전환만 재생한다. 새 시나리오나 임의 선택자를 만들어 탐색하지 않는다. */
function replayFor(frame:Frame,byKey:Map<string,Frame>,run:AnalysisRun,seen=new Set<string>()):{start:Frame;actions:ReplayAction[]}|undefined{
  if(frame.instance.initialStateId===frame.state.id)return {start:frame,actions:[]};
  const id=key(frame.endpoint);if(seen.has(id))return;
  const next=new Set([...seen,id]);
  for(const t of run.transitions.filter(t=>t.trigger!=="direct-url"&&key(t.to)===id)){
    const parent=byKey.get(key(t.from)),element=parent?.state.elements?.find(x=>x.id===t.elementId);
    if(!parent||!element?.sourceSelector||!element.source||parent.state.readiness?.status!=="ready")continue;
    const observed=run.discovery?.structure?.transitions.find(edge=>edge.id===t.transitionId)?.replay
      ?.flatMap(replay=>replay.steps).find(step=>step.transitionId===t.transitionId&&
        [...step.expect.visible,...step.expect.text].some(x=>x.trim()));
    const condition=positive(frame,parent)??(observed&&{visible:observed.expect.visible,hidden:observed.expect.hidden,text:observed.expect.text});
    if(!condition)continue;
    const prefix=replayFor(parent,byKey,run,next);if(!prefix)continue;
    // sourceSelector는 원본 JSX 지문과 동일한 컨트롤에만 연결된다. 실제 재생기의 가시성/폼/안전 검사는 유지된다.
    const exact=parent.state.elements?.filter(e=>e.sourceSelector===element.sourceSelector&&e.bounds);
    const control=exact?.length===1?element.sourceSelector:undefined;
    if(!control)continue;
    const url=frame.state.url!==parent.state.url?localEntryPath(new URL(frame.state.url)):undefined;
    return {start:prefix.start,actions:[...prefix.actions,{selector:control,label:t.label??element.name??"Verified action",expect:{...condition,url}}]};
  }
}
/** 전환에 쓰인 요소가 사라지면 재촬영을 취소한다. 나머지 요소는 새 화면에서 확인한 위치만 남긴다. */
function preservedElements(frame:Frame,visit:CapturedPage,run:AnalysisRun){
  const needed=new Set(run.transitions.filter(t=>key(t.from)===key(frame.endpoint)&&t.trigger!=="direct-url").flatMap(t=>t.elementId??[]));
  const old=frame.state.elements??[];
  const result=old.map(e=>{
    const exact=visit.elements.filter(v=>v.token&&e.sourceSelector?.includes(v.token)&&v.name===e.name);
    const match=exact.length===1?exact[0]:exact.find(v=>v.id===e.id)??visit.elements.find(v=>v.id===e.id&&v.name===e.name&&(!e.sourceSelector||v.token&&e.sourceSelector.includes(v.token)));
    if(!match&&needed.has(e.id))return null;
    return {...e, bounds:match?.bounds, viewportClip:match?.viewportClip,
      fullBounds:match?.fullBounds, fullPositionReason:match?.fullPositionReason};
  });
  if(result.some(x=>x===null))return;
  return result.filter((x):x is NonNullable<typeof x>=>!!x);
}

/** 재촬영과 비교 화면 모두 같은 방문에서 얻은 PNG 크기와 스크롤 결과로 두 캡처를 교체한다. */
async function saveImages(directory: string, file: string, visit: CapturedPage) {
  const { image, fullImage, capturedAt, scrollRegions, scrollCaptureIssue } = visit;
  await writeFile(join(directory, file), image);
  const capture: State["capture"] = { kind: "viewport", file, capturedAt,
    width: image.readUInt32BE(16), height: image.readUInt32BE(20) };
  let fullCapture: State["fullCapture"];
  if (fullImage) {
    const fullFile = file.replace(/\.png$/, "-full.png");
    await writeFile(join(directory, fullFile), fullImage);
    fullCapture = { kind: "full-page", file: fullFile, capturedAt, scrollRegions,
      width: fullImage.readUInt32BE(16), height: fullImage.readUInt32BE(20) };
  }
  return { capture, fullCapture, scrollCaptureIssue };
}

/** selected는 일반·비교 촬영을 모두 포함한다. 미완료 화면은 저장된 이미지가 있어도 failed에만 센다. */
export type VisualRefreshSummary={selected:number;refreshed:number;retained:number;failed:number;fixtureImages:number;elapsedMs:number;visualWaitMs:number;requested:number;succeeded:number;visible:number;loaded:number;synthetic:number;comparisonFrames?:number};
/** 기존 결과를 별도 실행 디렉터리로 복제하고 이미지 문제가 있는 프레임만 원본 경로로 재캡처한다. */
export async function refreshVisualRun(options:Options,saved:Saved,network:NetworkSettings,retryFailed=false,liveRoot=false){
  if (options.isolatedExploration && liveRoot) throw new Error("isolatedExploration does not permit live API comparisons.");
  const context = await verifyCachedCapture({ ...options, network }, saved);
  const started=Date.now(), run=structuredClone(saved.run), augmentation=await augmentPlanImages(saved.plan), plan=augmentation.plan;
  const compiled=compileDataProfiles(plan.projectPath,(plan.dataProfiles??[]).filter(p=>p.variant==="populated")).valid;
  const all=frames(run),byKey=new Map(all.map(f=>[key(f.endpoint),f]));
  const approved=new Set(network.imageOrigins);
  const selected=all.filter(frame=>{
    const s=frame.state;
    // 비교 상태는 원본 전환 경로가 없으므로 --live-root로 같은 루트를 방문할 때만 갱신한다.
    if (s.label === comparisonLabel && s.id.startsWith("visual-live-")) return false;
    const profile=chooseProfile(frame,plan.dataProfiles??[],plan);
    const fixture=profile&&compiled.find(p=>p.profile.targetId===profile.targetId&&p.profile.variant===profile.variant);
    const revision=fixture&&fixtureVisualKey([...fixture.mocks,...fixture.getMocks]);
    // 이미지 로딩이 끝나도 스크롤 수집이 미완료인 화면은 명시적으로 재시도할 수 있다.
    if (retryFailed && s.scrollCaptureIssue && !s.access && s.readiness?.status === "ready" &&
        (!s.dataVariant || s.dataVariant === "populated")) return true;
    return needsVisualRefresh(s,approved,revision,retryFailed);
  });
  const roots=new Set(run.navigation?.roots.map(r=>routeLocation(new URL(r.url)).pathname)??[]);
  const liveFrames=liveRoot?all.filter(f=>roots.has(routeLocation(new URL(f.state.url)).pathname)&&f.state.id===f.instance.initialStateId&&
    f.state.network?.responses?.some(r=>r.source==="generated-mock")&&
    !f.instance.states.some(s=>s.label===comparisonLabel&&s.visual?.status==="ready"&&!s.scrollCaptureIssue)).map(frame => {
      const id = "visual-live-" + resourceKey(frame.state.url).slice(0,12);
      return { frame, id, previous: frame.instance.states.findIndex(s => s.id === id) };
    }) : [];
  // 재시도 대상인 기존 비교 화면은 이전 결과 재사용 수에서 제외한다.
  const retained = all.length - selected.length - liveFrames.filter(item => item.previous >= 0).length;
  const totals:VisualRefreshSummary={selected:selected.length+liveFrames.length,refreshed:0,retained,failed:0,fixtureImages:augmentation.count,elapsedMs:0,visualWaitMs:0,requested:0,succeeded:0,visible:0,loaded:0,synthetic:0};

  /** 완료·실패 중 하나로만 집계하고 저장할 요약과 같은 수치를 진행 화면에 보낸다. */
  function reportFrame(frame: Frame, kind: "capture" | "comparison", reason?: string) {
    if (reason) {
      totals.failed++;
      (run.diagnostics ??= []).push({ url: frame.state.url, code: "visual-refresh", message: reason });
    } else if (kind === "comparison") totals.comparisonFrames = (totals.comparisonFrames ?? 0) + 1;
    else totals.refreshed++;
    const completed = totals.refreshed + (totals.comparisonFrames ?? 0);
    analysisLog("Visual refresh " + (completed + totals.failed) + "/" + totals.selected + (reason ? " · " + reason : ""));
    reportProgress({ type: "metrics", values: { screens: {
      rendered: completed + retained, failed: totals.failed, discovered: totals.selected + retained,
    }, reusedCaptures: retained } });
  }
  if(!selected.length&&!liveFrames.length){
    analysisLog("Visual refresh: no affected frames · "+totals.retained+" saved frames retained.",true);
    return {directory:saved.directory,run:saved.run,summary:totals};
  }
  if(options.server.origin!==new URL(run.startUrl).origin){
    if(retryFailed||liveRoot)throw new Error("Image refresh requires the saved frontend origin.");
    analysisLog("Visual refresh deferred: reuse the saved frontend origin.",true);
    return {directory:saved.directory,run:saved.run,summary:totals};
  }
  const { state, scope } = context ?? await verifyCaptureContext({ ...options, network }, saved);
  await mkdir(options.outputDirectory,{recursive:true});
  const directory=await mkdtemp(join(options.outputDirectory,"run-"));
  await cp(join(saved.directory,"captures"),join(directory,"captures"),{recursive:true});
  const changedFingerprints=new Map<string,Set<string>>();
  const endpointFingerprints=new Map<string,string>();
  const browser=await chromium.launch();
  try{
    reportStage("render","running","Refresh image-dependent captures");
    for(const frame of selected){
      const replay=replayFor(frame,byKey,run);
      const profile=chooseProfile(frame,plan.dataProfiles??[],plan);
      const fixture=profile&&compiled.find(p=>p.profile.targetId===profile.targetId&&p.profile.variant===profile.variant);
      const needsMock=frame.state.network?.responses?.some(r=>r.source==="generated-mock");
      let reason:string|undefined;
      if(!replay)reason="No verified replay path for the saved state.";
      else if(needsMock&&!fixture)reason="The original generated data profile could not be matched.";
      else{
        const scoped=fixture?{...network,mocks:[...fixture.getMocks,...network.mocks],graphqlMocks:[...fixture.mocks,...network.graphqlMocks]}:network;
        const entry=positive(replay.start);
        const visit=await capturePage(browser,new URL(replay.start.state.url),plan.projectPath,scoped,run.viewport,options.readiness,replay.actions,Date.now()+22000,
          {isolatedExploration:options.isolatedExploration,storageState:state||undefined,appDirectory:options.appDirectory,mask:options.privacy.mask,navigationSelector:options.navigation.selector},entry);
        if(!visit.ok)reason="The saved replay could not be reproduced: "+visit.cause;
        else if(visit.access||visit.readiness.status!=="ready"||visit.url.href!==frame.state.url||
          frame.state.overlay&&visit.overlay!==frame.state.overlay||
          !frame.state.overlay&&frame.state.heading&&visit.heading!==frame.state.heading)reason="The original screen state could not be confirmed.";
        // 스크롤 재시도에 실패하면 기존 전체·부분 이미지와 좌표를 보존한다. 짧아진 화면은 정상 갱신한다.
        else if (visit.scrollCaptureIssue && (frame.state.fullCapture || frame.state.scrollCaptureIssue)) {
          reason = "Full page refresh was incomplete (" + visit.scrollCaptureIssue + "). Previous captures retained.";
        }
        else{
          const elements=preservedElements(frame,visit,run);
          if(!elements)reason="An existing verified event control no longer matched.";
          else{
            Object.assign(frame.state, await saveImages(directory, frame.state.capture.file, visit));
            // 새 이미지 태그/placeholder 변경으로 화면 지문이 달라질 수 있다. 실제 재생으로 확인한 지문만 재연결한다.
            const previous=frame.state.fingerprint;
            let raw=previous;
            try{const parsed=JSON.parse(previous??"");if(Array.isArray(parsed)&&typeof parsed[0]==="string")raw=parsed[0]}catch{}
            if(raw){const set=changedFingerprints.get(raw)??new Set<string>();set.add(visit.fingerprint);changedFingerprints.set(raw,set)}
            endpointFingerprints.set(key(frame.endpoint),visit.fingerprint);
            frame.state.fingerprint=JSON.stringify([visit.fingerprint,visit.readiness.status,visit.network.missingRequired]);
            frame.state.elements=elements;
            frame.state.network=visit.network;frame.state.visual=visit.visual;
            frame.state.readiness=visit.readiness;
            if (visit.scrollCaptureIssue) reason = "Full page refresh was incomplete (" + visit.scrollCaptureIssue + "). Partial capture saved.";
            totals.visualWaitMs+=visit.visual.elapsedMs;
            totals.requested+=visit.visual.requested;totals.succeeded+=visit.visual.succeeded;
            totals.visible+=visit.visual.visible;totals.loaded+=visit.visual.loaded;totals.synthetic+=visit.visual.synthetic;
          }
        }
      }
      if(reason&&!frame.state.visual){
        frame.state.visual={status:"partial",requested:0,succeeded:0,visible:0,loaded:0,synthetic:0,elapsedMs:0,retry:true,
          resources:[{origin:"document",key:key(frame.endpoint),type:"image",source:needsMock?"generated-mock":"test-api",status:"missing",reason,visible:true}]};
      }
      reportFrame(frame, "capture", reason);
    }
    // 같은 루트의 실제 데이터 화면은 비교 상태로만 저장하고 재시도할 때 같은 ID를 교체한다.
    if(liveFrames.length){
      const analyze=createElementAnalyzer(plan.projectPath,(path,current)=>{
        const url=URL.parse(path,current);return url?.origin===options.server.origin?url:undefined;
      },options.appDirectory);
      for(const { frame, id, previous } of liveFrames){
        const visit=await capturePage(browser,new URL(frame.state.url),plan.projectPath,network,run.viewport,options.readiness,[],Date.now()+22000,
          {isolatedExploration:options.isolatedExploration,storageState:state||undefined,appDirectory:options.appDirectory,mask:options.privacy.mask,navigationSelector:options.navigation.selector},
          frame.state.heading?{text:[frame.state.heading],visible:[],hidden:[]}:undefined);
        if(!visit.ok||visit.access||visit.readiness.status!=="ready"||visit.url.href!==frame.state.url||
          visit.visual.status!=="ready"||!visit.visual.loaded||!visit.network.responses?.some(r=>r.source==="test-api"&&r.outcome==="ok")){
          reportFrame(frame, "comparison", "Live API image comparison could not be confirmed.");
          continue;
        }
        if (previous >= 0 && visit.scrollCaptureIssue) {
          reportFrame(frame, "comparison", "Live API full page refresh was incomplete (" + visit.scrollCaptureIssue + "). Previous captures retained.");
          continue;
        }
        const file="captures/"+id+".png";
        const images = await saveImages(directory, file, visit);
        const comparison: State = {id,label:comparisonLabel,heading:visit.heading,overlay:visit.overlay,url:visit.url.href,
          fingerprint:JSON.stringify([visit.fingerprint,visit.readiness.status,visit.network.missingRequired]),...images,
          elements:analyze(visit.elements,visit.url,true).map(({action,unverified,...element})=>element),network:visit.network,
          readiness:visit.readiness,visual:visit.visual,dataVariant:"populated"};
        if (previous >= 0) frame.instance.states[previous] = comparison;
        else frame.instance.states.push(comparison);
        reportFrame(frame, "comparison", visit.scrollCaptureIssue ?
          "Live API full page refresh was incomplete (" + visit.scrollCaptureIssue + "). Partial capture saved." : undefined);
        analysisLog("Live API comparison: "+JSON.stringify({requested:visit.visual.requested,succeeded:visit.visual.succeeded,visible:visit.visual.visible,loaded:visit.visual.loaded,elapsedMs:visit.visual.elapsedMs}),true);
      }
    }
  }finally{await browser.close()}
  // 원본 이벤트 ID와 검증된 목적지는 그대로 두고 다음 재생에 사용할 지문만 관찰 결과로 갱신한다.
  function rewriteAction(action:ReplayAction){
    if("selector" in action||!action.before)return action;
    const candidates=changedFingerprints.get(action.before);
    return candidates?.size===1?{...action,before:[...candidates][0]}:action;
  }
  for(const row of run.exploration?.events??[]){
    if(row.traversal){
      row.traversal.actions=row.traversal.actions.map(rewriteAction);
      row.traversal.action=rewriteAction(row.traversal.action) as typeof row.traversal.action;
      row.traversal.fingerprint=endpointFingerprints.get(key(row.from))??row.traversal.fingerprint;
    }
    if(row.recheck){
      row.recheck.actions=row.recheck.actions.map(rewriteAction);
      if(endpointFingerprints.has(key(row.from))&&row.status!=="verified")row.recheck.signature="visual-refresh:"+endpointFingerprints.get(key(row.from));
    }
  }
  totals.elapsedMs=Date.now()-started;
  run.visualRefresh=totals;
  await saveCaptureScope(directory, scope);
  await writeFile(join(directory,"plan.json"),JSON.stringify(plan,null,2)+"\n");
  await writeAnalysisResult(directory, run);
  reportStage("render",totals.failed?"partial":"done");
  analysisLog("Visual refresh: "+JSON.stringify(totals),true);
  return {directory,run,summary:totals};
}
