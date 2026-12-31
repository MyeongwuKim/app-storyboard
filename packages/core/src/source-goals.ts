import { indexRenderEntries } from "./board-entries.js";
import ts from "typescript";
import { relative, sep } from "node:path";
import { matchPath } from "react-router";
import { indexWireframeRoutes, type RenderEntry } from "./wireframe-routes.js";
import { createWireframeReader } from "./wireframe-source.js";
import { createProjectCode, sourceLocation } from "./project-code.js";
import { routeLocation } from "./router-location.js";
import { suggestionSchema, type Goal, type GoalGraph, type GoalHint } from "./goal-model.js";
import type { AnalysisRun, WireframeElement, SourceLocation, Screen } from "./result.js";

type Event = NonNullable<NonNullable<AnalysisRun["exploration"]>["events"]>[number];
type State = Screen["instances"][number]["states"][number];
const point = ({file,line,column}:SourceLocation) => ({file,line,column});
const key = (p: Goal["source"]) => JSON.stringify([p.file,p.line,p.column]);
const pathOf = (url:string) => routeLocation(new URL(url));
const testPath = /(^|\/)(?:tests?|__tests__|fixtures|stories|\.storybook|coverage|build|dist|node_modules|\.next)(\/|$)|\.(?:test|spec|stories|config)\.[cm]?[jt]sx?$/;
const routePattern = (pattern:string, path:string) => {
  try { return !!matchPath(pattern,path); } catch { return false; }
};
const safePath = (p?:string) => p && /^\/(?!\/)[\w./%:-]*$/.test(p) ? p : undefined;

/** 분석기와 재생기가 하나의 TS 프로그램을 공유한다. 선행 조건은 실행 권한으로 쓰지 않는다. */
export function sourceGoals(root:string, app:string, starts:URL[], runtime = false, board?: {
  snapshot?: ReadonlyMap<string, string>;
  redirect: Parameters<typeof indexWireframeRoutes>[3];
  event: (goal: Goal, item: WireframeElement) => void;
}) {
  const project = createProjectCode(root, undefined, app, board?.snapshot);
  const sources = project.sources.filter(file => {
    const path = relative(app,file.fileName).split(sep).join("/");
    return !path.startsWith("../") && !testPath.test(path) && /\.[cm]?[jt]sx?$/.test(path);
  });
  const routes = indexWireframeRoutes(root,project.checker,sources,board?.redirect);
  if (board && !routes.size) indexRenderEntries(root, sources, project.checker, routes);
  const reader = createWireframeReader(root,project.checker,project.sources,runtime,!!board);
  const model:GoalGraph = {files:sources.length, goals:[],unexpanded:0,truncated:false,
    ai:"off",suggestions:[],observations:[],queries:[]};
  const signatures=new Set<string>();
  const bySource = new Map<string,Goal[]>();
  const byId = new Map<string,Goal>();
  const writes = new Map<string,Goal[]>();
  const needed = new Map<Goal,string[]>();
  const hints = new Map<Goal,string[]>();
  // Outlet 양쪽은 별도 렌더 진입점이다. 공통 부모의 전체 하위 트리를 경로마다 다시 만들지 않는다.
  const layouts=new Map<ts.Node,{paths:string[];entries:RenderEntry[]}>();
  for(const route of routes.values()) for(const entry of route.entries){
    const group=layouts.get(entry.node)??{paths:[],entries:[entry]};
    group.paths.push(route.path);
    layouts.set(entry.node,group);
  }
  const roots=[...layouts.values()];
  const expanded=new Set<string>();
  // 비라우터 앱도 실제 render 호출에서 컴포넌트와 전달된 props를 따라간다.
  for(const source of sources) {
    function visit(node:ts.Node) {
      if(ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text==="render"
          && node.arguments.length && (ts.isJsxElement(node.arguments[0]) || ts.isJsxSelfClosingElement(node.arguments[0]) ||
          ts.isJsxFragment(node.arguments[0]))) roots.push({paths:[],entries:[{node:node.arguments[0]}]});
      ts.forEachChild(node,visit);
    }
    if(source.languageVariant===ts.LanguageVariant.JSX) visit(source);
  }
  function expand(entries:RenderEntry[], paths:string[]=[]) {
    const route=paths.length===1?paths[0]:undefined;
    const read=reader.read(entries,"root",true,layouts);
    model.unexpanded+=read.unresolved.length;
    function walk(item:WireframeElement, parents:Goal["components"], repeated=false) {
      if(model.goals.length>=6000){model.truncated=true;return;}
      expanded.add(key(item.source));
      const nested=item.kind==="component"?[...parents,point(item.source)]:parents;
      item.children.forEach(child=>walk(child,nested,repeated || !!item.repeat));
      if(item.kind==="component") return;
      for(const event of item.events) {
        if(!["Link","onClick","onChange"].includes(event.name)) continue;
        const at=key(item.source);
        const list=bySource.get(at)??[];
        const deps=read.guardDependencies(item.id);
        const calls=event.callGraph?.nodes??[];
        const targets=calls.filter(n=>n.kind==="router");
        // 문자열 뒤에 연산자가 있으면 접두어일 뿐이므로 실제 도착 경로로 단정하지 않는다.
        const literal=targets.length===1?targets[0].source?.snippet.match(/^[^(]+\(\s*(["'])(\/[^"'\\]*)\1\s*[,)]/)?.[2]:undefined;
        const destination=safePath(event.path??literal);
        const handler=event.handler && point(event.handler);
        const components = read.sites.get(item.id)?.map(point) ?? parents;
        const signature=JSON.stringify([at,event.name,destination,handler,components,paths]);
        if(signatures.has(signature))continue;
        signatures.add(signature);
        const condition=deps.conditions.map(p=>p.snippet).join(" ");
        const requires=new Set<Goal["requires"][number]>();
        if(condition) requires.add("condition");
        if(/auth|session|loggedIn|currentUser|signedIn/i.test(condition)) requires.add("session");
        if(/permission|role|canEdit|isAdmin/i.test(condition)) requires.add("permission");
        if(deps.urlReads.length || /searchParams|location.search|query\b/i.test(condition)) requires.add("query");
        if(event.name==="onChange" || /\bdisabled\s*=/.test(item.source.snippet)) requires.add("input");
        const reads=[...deps.queries,...calls.flatMap(n=>n.kind==="api"&&n.source?[n.source]:[])].map(point);
        if(reads.length || repeated || item.repeat) requires.add("data");
        const goal:Goal={id:"g"+(model.goals.length+1),route,routes:paths.length?paths:undefined,source:point(item.source),handler,components,
          guards:[...deps.conditions,...deps.urlReads].map(point),reads,requires:[...requires],destination,
          control:event.name==="onChange"?"input":event.name==="Link"?"link":item.kind==="button"?"button":"control",
          calls:calls.flatMap(n=>n.source?[{kind:n.kind,source:point(n.source)}]:[]),
          effect:destination || targets.length?"route":calls.some(n=>["state-update","store-action"].includes(n.kind))?"state":"unknown",
          reveals:[],alternatives:[],scenario:[]};
        hints.set(goal,["dialog","menu","tab","switch","pressed","expanded","search","file","close","open","toggle","select","filter"]
          .filter(word=>[item.source.snippet,...calls.map(n=>n.name)].some(text=>text.toLowerCase().includes(word))));
        list.push(goal);bySource.set(at,list);byId.set(goal.id,goal);model.goals.push(goal);
        board?.event(goal,item);
        needed.set(goal,[...deps.references.keys()]);
        for(const ref of read.writesByEvent.get(event.id)??[]){
          const group=writes.get(ref)??[];
          group.push(goal);writes.set(ref,group);
        }
      }
    }
    read.elements.forEach(child=>walk(child,[]));
  }
  for(const r of roots) {
    if(model.truncated) break;
    try {expand(r.entries,r.paths);} catch {model.unexpanded++;}
  }
  // 커스텀 라우터·지연 로딩 등 루트 확장 밖의 JSX는 경로를 지어내지 않고 보조 목표로 둔다.
  const scanned=new Set<ts.Node>();
  for(const file of sources){
    if(file.languageVariant!==ts.LanguageVariant.JSX || model.truncated) continue;
    function scan(node:ts.Node){
      if((ts.isJsxSelfClosingElement(node)||ts.isJsxOpeningElement(node)) &&
        node.attributes.properties.some(p=>ts.isJsxAttribute(p)&&["onClick","onChange","href","to"].includes(p.name.getText())) &&
        !expanded.has(key(sourceLocation(root,node)))){
        const fn=ts.findAncestor(node,ts.isFunctionLike);
        const name=fn && (ts.isFunctionDeclaration(fn)?fn.name:ts.isVariableDeclaration(fn.parent)?fn.parent.name:undefined);
        if(name && ts.isIdentifier(name) && !scanned.has(name)) {
          scanned.add(name);
          try {expand([{component:true,node:name}]);} catch {model.unexpanded++;}
          return;
        }
      }
      ts.forEachChild(node,scan);
    }
    scan(file);
  }

  const entryPaths=new Set(starts.map(u=>pathOf(u.href).pathname));
  const incoming=new Map<string,Goal[]>();
  for(const g of model.goals) if(g.destination){
    const to=incoming.get(g.destination)??[];to.push(g);incoming.set(g.destination,to);
  }
  for(const g of model.goals){
    const parents=new Set<Goal>();
    for(const ref of needed.get(g)??[]) for(const parent of writes.get(ref)??[]){
      if(parent===g || parent.routes && g.routes && !parent.routes.some(r=>g.routes!.includes(r))) continue;
      parents.add(parent);
      if(!parent.reveals.includes(g.id)) parent.reveals.push(g.id);
      if(parent.effect==="state") parent.effect="reveal";
    }
    if(!parents.size && g.routes && !g.routes.some(r=>[...entryPaths].some(p=>routePattern(r,p)))){
      for(const route of g.routes) for(const [path,links] of incoming){
        if(routePattern(route,path)) for(const p of links) if(p!==g)parents.add(p);
      }
    }
    g.alternatives=[...parents].map(p=>p.id);
  }

  // 최단 선행 경로는 후보일 뿐이다. 중간 클릭이 실제로 다음 요소를 드러내야만 계속한다.
  function plan(){
    const children=new Map<string,Goal[]>();
    const seeds:Goal[]=[];
    for(const g of model.goals){
      g.scenario=[];
      if(!g.alternatives.length){g.scenario=[g.id];seeds.push(g);}
      for(const parent of g.alternatives){
        const next=children.get(parent)??[];next.push(g);children.set(parent,next);
      }
    }
    for(const source of seeds) for(const child of children.get(source.id)??[]){
      const chosen=model.suggestions.find(s=>s.goal===child.id)?.via;
      if(child.scenario.length===source.scenario.length+1 && chosen===source.id)
        child.scenario=[...source.scenario,child.id];
      if(child.scenario.length || source.scenario.length>=32)continue;
      child.scenario=[...source.scenario,child.id];seeds.push(child);
    }
  }
  plan();
  function questions():GoalHint[]{
    return model.goals.filter(g=>g.alternatives.length>1 || g.effect==="unknown")
      .slice(0,48).map(g=>({id:g.id,control:g.control,requires:g.requires,effect:g.effect,depth:g.scenario.length,
        alternatives:g.alternatives.slice(0,8),branches:g.reveals.length,
        calls:[...new Set(g.calls.map(c=>c.kind))].slice(0,8),intentHints:hints.get(g)??[]}));
  }
  const preferred=new Set<string>();
  function review(answer:unknown, reused=false){
    const {choices}=suggestionSchema.parse(answer);
    const allowed=new Map(questions().map(q=>[q.id,q]));
    const accepted=new Set<string>();
    for(const choice of choices){
      const q=allowed.get(choice.goal);
      if(!q || accepted.has(q.id) || choice.via!==null && !q.alternatives.includes(choice.via)) continue;
      accepted.add(q.id);
      if(choice.via)preferred.add(choice.via);
      if(choice.intent!=="unknown")preferred.add(q.id);
      model.suggestions.push(choice);
    }
    plan();
    model.ai=accepted.size?(reused?"reused":"reviewed"):"failed";
  }

  function candidates(source:Goal["source"], url:URL, handler?:Goal["source"], target?:string, includeUnscoped=false){
    const path=pathOf(url.href).pathname;
    let options=(bySource.get(key(source))??[]).filter(g=>!g.routes || g.routes.some(r=>routePattern(r,path)));
    if(!includeUnscoped && options.some(g=>g.routes))options=options.filter(g=>g.routes);
    if(handler && options.some(g=>g.handler))
      options=options.filter(g=>g.handler && key(g.handler)===key(handler));
    if(target && options.some(g=>g.destination))options=options.filter(g=>g.destination===pathOf(target).pathname);
    return options;
  }
  function match(source:Goal["source"]|undefined, url:URL, handler?:Goal["source"], target?:string){
    if(!source)return;
    const options=candidates(source,url,handler,target);
    if(options.length===1)return options[0];
    // 여러 경로가 동일한 콜백을 공유해도 조건이나 목적지가 다르면 하나로 확정하지 않는다.
    if(!runtime && handler && options.length && options.every(g=>g.handler && key(g.handler)===key(handler) &&
      g.destination===options[0].destination && g.control===options[0].control &&
      JSON.stringify(g.guards)===JSON.stringify(options[0].guards))) return options[0];
    return undefined;
  }

  // 실제 props 참조로 확인한 호출 경로에 한해서만 공통 선언의 모호성을 해소한다.
  function boundGoal(row:Event) {
    return row.runtime?.siteMatched ? byId.get(row.runtime.inferredGoal ?? "") : undefined;
  }
  const reached=new Set<string>();
  const planned=new Set<string>();
  const pending=new Map<string,Goal>();
  const linked=new Map<string,string>();
  const next=new WeakMap<State,Set<string>>();
  function bind(row:Event,state:State,base:number){
    const control=state.elements?.find(e=>e.id===row.elementId);
    const sourceMatch=boundGoal(row) ?? match(control?.source,new URL(state.url),control?.handler,row.expectedUrl);
    // 렌더 경로로 좁힌 후보는 선행 동작 선택에만 쓰며 정적 후보의 검증 결과를 대신하지 않는다.
    const g=sourceMatch ?? byId.get(row.runtime?.inferredGoal??"");
    if(!g)return base+2;
    if(sourceMatch)linked.set(row.id,g.id);
    const prompted=next.get(state)?.has(g.id);
    // 새 선언과 조건 해제 경로를 우선하되 브라우저 전용 후보도 대기열에 남긴다.
    const first=!planned.has(g.id);
    planned.add(g.id);
    pending.set(row.id,g);
    const unlock=g.reveals.some(id=>!reached.has(id));
    if(prompted && !reached.has(g.id))return -2;
    if(first && unlock)return -1;
    if(first && (g.effect==="route" || preferred.has(g.id)))return 0;
    if(first)return Math.min(1,base);
    return base+2;
  }
  function complete(row:Event,to?:State){
    const g=pending.get(row.id);
    pending.delete(row.id);
    if(!g || !to || row.status!=="verified")return;
    reached.add(g.id);
    const ids=new Set(g.reveals);
    for(const goal of model.goals) if(goal.scenario.at(-2)===g.id)ids.add(goal.id);
    next.set(to,ids);
  }
  // 다음 묶음을 미리 채우다가 다단계 경로의 마지막 클릭에 필요한 노드까지 소비하지 않는다.
  const suffix=new Map<string,number>();
  for(const g of model.goals) g.scenario.forEach((id,i)=>{
    suffix.set(id,Math.max(suffix.get(id)??0,g.scenario.length-i-1));
  });
  function capacity(remaining:number){
    let reserve=0;
    for(const g of pending.values()) if(!reached.has(g.id) && g.reveals.length)
      reserve=Math.max(reserve,suffix.get(g.id)??0);
    return remaining>0?Math.max(1,remaining-reserve):remaining;
  }
  function report(events:Event[],screens:Screen[],final:boolean):GoalGraph {
    // 재개 시 동일 소스와 엔진에서 다시 만드는 정적 그래프는 중간 체크포인트마다 복사하지 않는다.
    if(!final)return {...model,goals:[]};
    const states=new Map<string,State>();
    for(const screen of screens) for(const instance of screen.instances) for(const state of instance.states)
      states.set([screen.id,instance.id,state.id].join("|"),state);
    const stateOf=(p:Event["from"])=>states.get([p.screenId,p.instanceId,p.stateId].join("|"));
    const actions=new Map<string,{event:Event;before:State;after?:State}>();
    // 실제 전달 함수가 예측 경로에 없으면 클릭은 보존하되 그 목표의 증거로 귀속하지 않는다.
    function compatible(row:Event, goal:Goal) {
      const callee=row.runtime?.callee;
      return !callee || goal.calls.some(call=>call.kind==="function" && key(call.source)===key(callee));
    }
    const proven=new Map<string,string>();
    const stepKey=(id:string, url:string, fingerprint:string)=>JSON.stringify([id,url,fingerprint]);
    for(const row of events){
      const before=stateOf(row.from);
      if(row.status!=="verified" || !before || !row.traversal)continue;
      const el=before.elements?.find(e=>e.id===row.elementId);
      const g=boundGoal(row) ?? match(el?.source,new URL(before.url),el?.handler,row.expectedUrl);
      if(g && compatible(row,g))proven.set(stepKey(row.elementId,before.url,row.traversal.fingerprint),g.id);
    }
    const observations:GoalGraph["observations"]=[];
    const queries:GoalGraph["queries"]=[];
    for(const row of events){
      const state=stateOf(row.from);
      if(!state)continue;
      const el=state.elements?.find(e=>e.id===row.elementId);
      const source=el?.source;
      if(!source)continue;
      const url=pathOf(state.url);
      const g=boundGoal(row) ?? byId.get(linked.get(row.id)??"")??match(source,url,el.handler,row.expectedUrl);
      const to=row.status==="verified"&&row.to?stateOf(row.to):undefined;
      if(g && compatible(row,g)){
        const reveal=g.reveals.some(id=>{
          const ref=byId.get(id)!.source;
          const present=(frame:State)=>frame.elements?.some(e=>e.bounds&&e.source&&key(e.source)===key(ref));
          return to && present(to) && !present(state);
        });
        const outcome=!to?"unverified":g.destination?pathOf(to.url).pathname===g.destination?"confirmed":"different":
          reveal?"confirmed":"observed";
        const via=row.traversal?.actions.flatMap(a=>{
          if(!("token" in a) || !a.beforeUrl)return [];
          const known=a.before && proven.get(stepKey(a.id,a.beforeUrl,a.before));
          if(known)return [known];
          const info=project.lookup(a.token);
          const prior=match(info?.source,new URL(a.beforeUrl),info?.handler,a.expectedUrl);
          return prior?[prior.id]:[];
        })??[];
        observations.push({event:row.id,goal:g.id,via,outcome});
      }
      const signature=JSON.stringify([url.pathname,key(source),el.handler && key(el.handler),el.name,row.traversal?.action.branch]);
      const other=actions.get(signature);
      if(!other || !other.after)actions.set(signature,{event:row,before:state,after:to});
      if(!other || pathOf(other.before.url).search===url.search)continue;
      const same=(a:State,b:State)=>!!a.fingerprint && a.fingerprint===b.fingerprint &&
        pathOf(a.url).pathname===pathOf(b.url).pathname;
      const outcome=!to||!other.after?"unverified":same(state,other.before)&&same(to,other.after)?
        "same-observed-action":"different";
      queries.push({first:other.event.id,second:row.id,outcome});
    }
    return {...model,observations,queries};
  }
  return {project,model,routes,sources,questions,review,candidates,bind,complete,capacity,report,
    files:sources.map(file=>({path:relative(root,file.fileName).split(sep).join("/"),content:file.text}))};
}
