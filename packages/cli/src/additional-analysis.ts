import { readFile, writeFile, realpath } from "node:fs/promises";
import { join, basename } from "node:path";
import { captureStoryboard } from "@app-storyboard/core/capture";
import { analysisRunSchema } from "@app-storyboard/core/result";
import { coverageReport, interactionEvidence } from "@app-storyboard/core/exploration-stats";
import { captureScope, loadCaptureStorage, matchesCaptureScope } from "@app-storyboard/core/capture-session";
import { resolveEntry, explainEntry, validEntry, explainDynamicEntries } from "@app-storyboard/core/target-entry";
import type { AdditionalAnalysis } from "@app-storyboard/viewer/server";
import { checkIsolatedNetwork, type resolveCaptureOptions } from "./config.js";
import { sourceKey, selectionSource } from "./explorer-checkpoint.js";
import { mergeCapture } from "./merge-capture.js";
import { pointKey, selectedPath } from "./selected-path.js";

type Options = ReturnType<typeof resolveCaptureOptions>;
const readRun = async (directory:string) => analysisRunSchema.parse(JSON.parse(await readFile(join(directory,"result.json"),"utf8")));
const stamp = ".selection-source";

/** 선택 실행은 로컬 테스트 서버에 한정한다. 이전 실행의 인증·데이터·마스크·소스 조건을 다시 확인한다. */
export async function additionalAnalysis(base:string, options:Options, configPath:string, baseline?:string, companion?:string): Promise<AdditionalAnalysis> {
  checkIsolatedNetwork(options.server,options.network);
  if (!options.isolatedExploration || options.storageStatePath === "-") throw new Error("Use a local isolated test configuration.");
  const scope = async () => captureScope(options, options.storageStatePath ?
    await loadCaptureStorage(options.storageStatePath, options.server) : undefined);
  const expectedScope = await scope();
  const settings = await readFile(configPath,"utf8").catch(()=>"");
  const source = async () => selectionSource(options, await sourceKey(options,configPath));
  // 지문이 없던 이전 형식은 사용자가 지정한 독립된 당시 소스 사본과 대조한다.
  let expected = await readFile(join(base,stamp),"utf8").catch(()=>undefined);
  if (!expected && baseline && await realpath(baseline) !== await realpath(options.projectPath)) {
    expected = selectionSource(options, await sourceKey({...options, projectPath:await realpath(baseline)},configPath));
  }
  const current = async (dir:string) => {
    if (!expected || expected !== await source()) return "기존 결과와 소스가 다르거나 기준 지문이 없습니다. 이전 형식은 --baseline-source에 당시 소스 사본을 지정하세요.";
    if (settings !== await readFile(configPath,"utf8").catch(()=>"") ||
      expectedScope !== await scope() || !await matchesCaptureScope(dir,expectedScope))
      return "테스트 세션, 서버 주소, 모의 데이터 또는 캡처 조건이 다릅니다. 원래 설정으로 다시 연결하세요.";
  };
  const initial = await readRun(base);
  if (!initial.isolatedExploration || initial.projectPath !== options.projectPath ||
    new URL(initial.startUrl).origin !== options.server.origin || initial.discovery)
    throw new Error("Use an isolated capture from the same project and test server.");
  const issue = await current(base);
  if (issue) throw new Error(issue);
  let guestDirectory: string | undefined;
  const guestPaths = new Set<string>();
  function rememberGuest(run: Awaited<ReturnType<typeof readRun>>) {
    const routes = coverageReport(run).routes;
    if (routes) for (const path of run.routeInventory?.paths ?? []) {
      if (!routes.remaining.includes(path)) guestPaths.add(path);
    }
  }
  if (companion) {
    const other = await readRun(companion);
    const guestScope = captureScope({...options,sessionRole:undefined});
    if (other.session !== "guest" || initial.session !== "storage-state" ||
      !await matchesCaptureScope(companion,guestScope) || (await readFile(join(companion,stamp),"utf8")) !== expected)
      throw new Error("Use a guest capture from the same additional analysis.");
    rememberGuest(other);
    guestDirectory = companion;
  }
  return {
    async hints(dir) {
      const run = await readRun(dir);
      const paths = coverageReport(run).routes?.remaining ?? [];
      return Object.fromEntries(await Promise.all(paths.map(async path => {
        const entry = await resolveEntry(run,path,options.network,options.projectPath);
        return [path,entry.needsGuest && guestPaths.has(path) ? "비로그인 세션에서 수집됨" : entry.reason];
      })));
    },
    async execute(dir,key) {
      const stale = await current(dir);
      if (stale) return {message:stale};
      const run = await readRun(dir);
      const path = key.startsWith("route:") ? key.slice(6) : undefined;
      if (path && !coverageReport(run).routes?.remaining.includes(path)) return {message:"미수집 경로를 다시 선택하세요."};
      const entry = path ? await resolveEntry(run,path,options.network,options.projectPath) : undefined;
      if (entry && !entry.url) return {message:entry.reason};
      const guest = !!entry?.needsGuest;
      if (guest && path && guestPaths.has(path)) return {message:"이미 수집한 비로그인 세션에서 확인하세요."};
      const target = entry ? undefined : selectedPath(run,key);
      if (!target && !entry) return {message:"안전하게 복원할 출발 경로나 실행 가능한 요소가 없습니다."};
      const start = new URL(entry?.url ?? target!.start);
      if (start.origin !== options.server.origin || start.username || start.password)
        return {message:"허용된 테스트 서버를 벗어난 경로입니다."};
      const result = await captureStoryboard({
        ...options, startUrls:[start], scenarios:[], navigation:undefined, explore:true,
        selection:target?.selection ?? {steps:[]}, detectE2E:false, recordings:undefined,
        ...(guest ? {storageStatePath:undefined,sessionRole:undefined} : {expectedScope})
      });
      const candidate = await readRun(result.directory);
      const changed = await current(dir);
      if (changed) return {message:changed};
      if (entry && !validEntry(entry,candidate)) return {message:explainEntry(entry,candidate) ?? "도착 화면과 필수 데이터를 확인하지 못했습니다."};
      const rejected = explainDynamicEntries(run,candidate,options.network);
      if (rejected) return {message:rejected};
      const {clicks,rows} = interactionEvidence(candidate);
      const branch = !!target?.selection.branch;
      const prefix = target?.selection.steps.length ?? 0;
      if (target && clicks.length < prefix + Number(branch)) {
        const failed = rows.find(e=>e.status==="failed" || e.status==="unchanged" || e.cause==="readiness");
        return {message:failed?.status === "unchanged" ? "화면 변화 없음 · 전환으로 저장하지 않았습니다." :
          failed?.cause === "data" ? "필요한 테스트 응답이 없습니다." :
          failed?.cause === "readiness" ? "출발 화면이나 선행 상태가 달라 재생하지 못했습니다." :
          "선택한 동작의 도착을 확인하지 못했습니다. 실행 조건과 안전 정책을 확인하세요."};
      }
      if (guest) {
        const nextGuest = guestDirectory ? await mergeCapture(guestDirectory,result.directory,options.outputDirectory) : result.directory;
        await writeFile(join(nextGuest,stamp),expected!,{mode:0o600,flag:"wx"});
        rememberGuest(candidate);
        guestDirectory=nextGuest;
        console.log("Guest storyboard:",guestDirectory);
        return {directory:guestDirectory,separate:true,message:"비로그인 세션에 별도로 저장했습니다."};
      }
      const last = clicks.at(-1);
      let next:string|undefined;
      const directory = await mergeCapture(dir,result.directory,options.outputDirectory,(incoming,mapped)=>{
        if (last && pointKey(incoming)===pointKey(last.to)) next=pointKey(mapped);
      });
      await writeFile(join(directory,stamp),expected!,{mode:0o600,flag:"wx"});
      // 사용자가 화면에서 고른 단계는 입력 원문 없이 검증된 출발 요소와 도착점만 이어서 남긴다.
      const journal = "manual-steps.json";
      const history = JSON.parse(await readFile(join(dir,journal),"utf8").catch(()=>"[]"));
      if (key.startsWith("record:") && next && last) history.push({event:key.slice(7),to:next,at:candidate.finishedAt});
      if (history.length) await writeFile(join(directory,journal),JSON.stringify(history),{mode:0o600,flag:"wx"});
      console.log("Updated storyboard:",directory);
      return {directory,next,message:"검증 결과 저장 · "+basename(directory)};
    }
  };
}
