// 저장된 분석 결과만 읽는다. URL 직접 방문, 시나리오 재생, 소스에서 추정한 이동을 클릭 증거로 쓰지 않는다.
import {score} from "./score.mjs";

const endpoint = e => JSON.stringify([e.screenId,e.instanceId,e.stateId]);
const location = s => s ? [s.file,s.line,s.column].join(":") : null;
const row = (truth,predicted) => ({truth,predicted:predicted ?? null});
const ratio = (n,d) => d ? n/d : null;
const ready = f => f && !f.access && (!f.readiness || f.readiness.status==="ready") &&
  !f.network?.missingRequired?.length && !f.network?.renderFailures?.length;
const path = url => url.hash.startsWith("#/") ? url.hash.slice(1) : url.pathname+url.search;
const data = (items, fn) => Object.fromEntries(items.map(k=>[k,fn(k)]));

// 같은 URL의 탭·모달은 제목으로 구별한다. 입력 앱은 이름이 같은 조작을 같은 상태에서 반복하지 않는다.
export function evaluate(app,run){
  const origin = new URL(run.startUrl).origin;
  const frames = new Map(), states = new Map(), others = [];
  const names = Object.keys(app.states);
  const stateName = f => {
    if(!ready(f)) return null;
    const url = new URL(f.url);
    return url.origin===origin && Object.hasOwn(app.states,f.heading) && app.states[f.heading]===path(url) ? f.heading : null;
  };
  for(const s of run.screens) for(const i of s.instances) for(const f of i.states){
    const id = endpoint({screenId:s.id,instanceId:i.id,stateId:f.id});
    frames.set(id,f);
    if(!ready(f)) continue;
    const name = stateName(f);
    if(name) states.set(name,[...states.get(name)??[],id]);
    else others.push(id);
  }
  const screens = names.map(n=>row(n,states.has(n)?n:null));
  for(const id of others) screens.push(row(null,id));
  const transitions = run.transitions.filter(t=>t.trigger==="element-click");
  const reachable = new Set();
  const first = run.screens.find(s=>s.instances.some(i=>i.states.some(f=>f.id===i.initialStateId&&stateName(f)===names[0])));
  for(const i of first?.instances??[]) if(i.states.some(f=>f.id===i.initialStateId&&stateName(f)===names[0])){
    reachable.add(endpoint({screenId:first.id,instanceId:i.id,stateId:i.initialStateId}));
  }
  const proof = new Map(), classified = new Set();
  const reads = Object.entries(app.reads).map(([name,url])=>row(url,
    states.get(name)?.some(id=>frames.get(id).network?.responses?.some(r=>
      r.method==="GET" && r.outcome==="ok" && r.source==="mock" && new URL(r.url).origin===origin && path(new URL(r.url))===url))?url:null));
  const sources=[], effects=[], props=[], actions=[];
  const results = app.edges.map(c=>{
    const candidates = (states.get(c.from)??[]).flatMap(id=>(frames.get(id).elements??[])
      .filter(el=>el.name===c.label).map(el=>({id,el})));
    const matches = candidates.filter(x=>location(x.el.source)===location(c));
    const observed = matches[0]??candidates[0];
    sources.push(row(location(c),location(observed?.el.source)));
    const nodes = observed?.el.callGraph?.nodes ?? [];
    const effectsFound = [...new Set(nodes.filter(n=>["router","state-update","api","bridge"].includes(n.kind)).map(n=>n.kind))];
    if(["state-update","router"].includes(c.effect)){
      const observedEffect=effectsFound.includes(c.effect)?c.effect:effectsFound[0];
      effects.push(row(c.effect,observedEffect));
      for(const extra of effectsFound) if(extra!==observedEffect) effects.push(row(null,extra));
    }
    const binding = app.props[c.label];
    if(binding){
      const tree = observed && frames.get(observed.id).renderedComponents?.nodes;
      const owner = tree?.find(n=>n.controls.includes(observed.el.id));
      const arg = owner?.props.find(p=>p.name===binding[1]&&p.kind==="function");
      const chain = arg && [owner.name,arg.name,tree[owner.parent]?.name,arg.sharedWith].join(".");
      props.push(row(binding.join("."),chain));
    }
    const evidence = transitions.filter(t=>candidates.some(x=>x.id===endpoint(t.from)&&x.el.id===t.elementId));
    const outputs = evidence.map(t=>{
      classified.add(t);
      const from=endpoint(t.from),to=endpoint(t.to);
      if(!matches.some(x=>x.id===from&&x.el.id===t.elementId)) return "wrong-source";
      const target=stateName(frames.get(to));
      if(from===to||!target) return "invalid-state";
      if(target===c.to) proof.set(t,c.id);
      return target;
    });
    // 1개 동작의 모든 정확한 재관측은 한 번만 인정하고 잘못 연결된 별도 도착은 각각 오탐이다.
    const predictions = new Set(outputs);
    if(c.to) {
      actions.push(row(c.to,predictions.has(c.to)?c.to:predictions.values().next().value));
      predictions.delete(actions.at(-1).predicted);
    }
    for(const wrong of predictions) actions.push(row(null,wrong));
    const events=(run.exploration?.events??[]).filter(e=>candidates.some(x=>x.id===endpoint(e.from)&&x.el.id===e.elementId));
    const missing = !states.has(c.from)?"unreached-state":!observed?"missing-control":!matches.length?"unlinked-source":
      !c.to && !outputs.length ? events.some(e=>e.status==="unchanged")?"unchanged":"negative-unverified":
      outputs.includes(c.to)?null:outputs.length?"wrong-link":events[0]?.cause??events[0]?.status??"no-click";
    return {id:c.id,from:c.from,label:c.label,expected:c.to,collected:!!observed,source:location(observed?.el.source),
      effectsFound,outputs:[...new Set(outputs)].sort(),missing,events:events.map(e=>({status:e.status,cause:e.cause}))};
  });

  // 엔진이 찾아낸 정확한 연결만 따라서 첫 화면부터 연속으로 도달 가능한 동작을 별도로 센다.
  const connected = new Set();
  for(const id of reachable) for(const [t,caseId] of proof) if(endpoint(t.from)===id){
    connected.add(caseId);
    reachable.add(endpoint(t.to));
  }
  const collected=results.filter(r=>r.collected).length;
  return {cases:results.length,collected,collectionRate:ratio(collected,results.length),
    metrics:{screens:score(screens),source:score(sources),actions:score(actions),effects:score(effects),props:score(props),reads:score(reads)},
    connected:connected.size,unknownClicks:transitions.length-classified.size,
    notReady:[...frames.values()].filter(f=>!ready(f)).length,
    duplicates:[...states.values()].reduce((n,ids)=>n+ids.length-1,0),
    diagnostics:run.diagnostics?.length??0,rows:results};
}

// 누락된 회차는 제외 사유를 따로 표시한다. 판정된 회차의 모집단 표준편차와 결과가 달라진 동작을 계산한다.
export function variation(runs){
  const valid=runs.filter(r=>!r.error);
  function stats(values){
    const nums=values.filter(Number.isFinite);
    const mean=ratio(nums.reduce((a,b)=>a+b,0),nums.length);
    return {n:nums.length,mean,min:nums.length?Math.min(...nums):null,
      sd:nums.length?Math.sqrt(nums.reduce((a,b)=>a+(b-mean)**2,0)/nums.length):null};
  }
  const changed=(valid[0]?.rows??[]).filter((_,i)=>new Set(valid.map(r=>JSON.stringify(r.rows[i].outputs))).size>1).map(r=>r.id);
  return {planned:runs.length,completed:valid.length,changed,collectionRate:stats(valid.map(r=>r.collectionRate)),
    ...data(Object.keys(valid[0]?.metrics??{}),key=>data(["precision","recall","f1"],metric=>stats(valid.map(r=>r.metrics[key][metric]))))};
}
