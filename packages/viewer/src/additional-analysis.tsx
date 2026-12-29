import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { coverageReport, frameReady, interactionEvidence } from "@app-storyboard/core/exploration-stats";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { frameId } from "./flow-graph.js";
import { hotspotStyle, viewportPosition } from "./capture-hotspots.js";
import { useText } from "./language.js";
import "./additional-analysis.css";

type Mode = "route" | "action" | "branch" | "failed" | "record";
type Item = {key:string; title:string; detail:string; disabled?:boolean};
type Snapshot = {revision:string; hints: Record<string,string>};

/** 원본 이벤트 ID와 출발 프레임을 유지한다. 같은 이름의 버튼도 서로 다른 조건일 수 있다. */
function choices(run: AnalysisRun, t:ReturnType<typeof useText>) {
  const { rows,states } = interactionEvidence(run);
  const screens = [...states].map(([key,state])=>{
    const url = new URL(state.url);
    return {key:"branch:"+key,title:state.heading || state.overlay || url.pathname,
      detail:[url.pathname,state.id,state.dataVariant].filter(Boolean).join(" · "),disabled:!frameReady(state)};
  });
  const actions = rows.filter(e=>!e.outcome && e.status!=="verified" && e.status!=="unchanged").map(e=>{
    const state=states.get(frameId(e.from));
    return {key:"action:"+e.id, title:e.name, failed:e.status==="failed",
      detail:[state?.heading || (state && new URL(state.url).pathname),state?.id,e.cause,e.reason].filter(Boolean).join(" · "),
      disabled:e.cause==="safety" || e.cause==="unsupported" || !state};
  });
  const coverage=coverageReport(run).routes;
  const routes=coverage?.missing.map(path=>({key:"route:"+path,title:path,
    detail:t("Source route · no capture","소스 경로 · 미수집")})) ?? [];
  const failedScreens=coverage?.remaining.filter(path=>!coverage.missing.includes(path)).map(path=>({
    key:"route:"+path,title:path,detail:t("Screen not ready","화면 준비 실패")
  })) ?? [];
  return {screens,states,rows,route:routes,action:actions,failed:[...failedScreens,...actions.filter(e=>e.failed)],branch:screens};
}

function ManualCapture({model,id,setId,click,busy}:{model:ReturnType<typeof choices>;id:string;setId:(id:string)=>void;click:(item:Item)=>void;busy:boolean}) {
  const t=useText();
  const state=model.states.get(id);
  const controls=model.rows.filter(row=>frameId(row.from)===id && !["safety","unsupported"].includes(row.cause??""));
  return <>
    <p>{t("Select an outlined control. The isolated browser replays it and records only confirmed transitions.",
      "표시된 영역을 누르면 격리된 브라우저에서 실제로 클릭하고, 확인된 전환만 이어서 기록합니다.")}</p>
    <select aria-label={t("Starting state","기록 시작 상태")} value={id} disabled={busy} onChange={e=>setId(e.target.value)}>
      {model.screens.map(s=><option key={s.key} disabled={s.disabled} value={s.key.slice(7)}>{s.title} · {s.detail}</option>)}
    </select>
    {state && <div className="record-surface">
      <img src={"/runs/1/"+state.capture.file} alt={state.heading || t("Selected state","선택한 화면")} />
      {controls.map(row=>{
        const el=state.elements?.find(item=>item.id===row.elementId);
        const style=el && hotspotStyle(state.capture,viewportPosition(el));
        return style && <button key={row.id} style={style} disabled={busy} title={row.name} aria-label={row.name}
          onClick={()=>click({key:"record:"+row.id,title:row.name,detail:""})} />;
      })}
    </div>}
    {!controls.length && <p>{t("No eligible controls here.","현재 화면에 기록 가능한 조작이 없습니다.")}</p>}
  </>;
}

/** 한 번에 한 선택만 병합한다. 중단해도 앞에서 저장한 실행은 유지한다. */
export function AdditionalAnalysis({run}:{run:AnalysisRun}) {
  const t=useText();
  const revisionAtOpen=useRef(document.documentElement.dataset.additional);
  const connected=!!revisionAtOpen.current;
  const [current,setCurrent]=useState(run);
  const dialog=useRef<HTMLDialogElement>(null);
  const [mode,setMode]=useState<Mode>("route");
  const [query,setQuery]=useState("");
  const [selected,setSelected]=useState<Item[]>([]);
  const [manual,setManual]=useState("");
  const [config,setConfig]=useState<Snapshot>();
  const [busy,setBusy]=useState("");
  const [log,setLog]=useState<string[]>([]);
  const stop=useRef(false), dirty=useRef(false);
  const [opened,setOpened]=useState(false);
  const model=useMemo(()=>opened?choices(current,t):undefined,[current,opened,t]);
  const tabs:Record<Mode,string>={route:t("Missing","미수집 화면"),action:t("Unverified","미검증 동작"),branch:t("Flows","하위 흐름"),
    failed:t("Failed","실패 재시도"),record:t("Record","직접 기록")};
  const items:Item[]=model && mode!=="record"?model[mode].filter(i=>(i.title+" "+i.detail).toLowerCase().includes(query.trim().toLowerCase())):[];
  const unavailable=t("Check the local test connection and reload.","테스트 서버 연결을 확인하고 보드를 새로고침하세요.");
  async function refresh() {
    const response=await fetch("/additional");
    if (!response.ok) throw new Error();
    const snapshot:Snapshot=await response.json();
    if (snapshot.revision !== revisionAtOpen.current) throw new Error();
    setConfig(snapshot);
  }
  async function open() {
    setOpened(true);
    dialog.current?.showModal();
    if (!connected) return;
    try {
      await refresh();
    } catch { setConfig(undefined); setLog([unavailable]); }
  }
  async function execute(batch:Item[]) {
    if (!config || busy || !batch.length) return;
    stop.current=false;
    let revision=config.revision;
    const results:string[]=[], previous=log;
    let updated=false;
    try {
      for (const item of batch) {
        if (stop.current) break;
        setBusy((results.length+1)+" / "+batch.length+" · "+item.title);
        const response=await fetch("/additional",{method:"POST",headers:{"Content-Type":"application/json","X-Storyboard-Action":"select"},
          body:JSON.stringify({key:item.key,revision})});
        if (!response.ok) {
          results.unshift(response.status===409 ? t("Another run is active or the board changed. Reload.","다른 실행이 진행 중이거나 보드가 변경됐습니다. 새로고침하세요.") : unavailable);
          setConfig(undefined);
          break;
        }
        const data=await response.json();
        revision=data.revision;
        revisionAtOpen.current=revision;
        if (data.id) dirty.current=true;
        if (data.id==="1") updated=true;
        if (data.next && mode==="record") setManual(data.next);
        results.unshift(item.title+" · "+data.message);
        setLog([...results]);
      }
      if (updated) setCurrent(await (await fetch("/runs/1/result.json")).json());
      await refresh();
      if (mode==="record") dialog.current?.querySelector(".selection-scroll")?.scrollTo(0,0);
    } catch { setConfig(undefined); results.unshift(unavailable); }
    finally {
      setSelected([]); setBusy("");
      setLog(mode==="record"?[...results,...previous]:results);
    }
  }
  return <>
    <button className="add-analysis" onClick={open}>{t("Add analysis","추가 분석")}</button>
    {createPortal(<dialog ref={dialog} className="analysis-picker" aria-label={t("Add analysis","추가 분석")}
      onCancel={e=>{if(busy)e.preventDefault();}} onClose={()=>{setOpened(false);if(dirty.current)location.reload();}}>
      <header><h2>{t("Add analysis","추가 분석")}</h2>
        <button disabled={!!busy} onClick={()=>dialog.current?.close()}>{dirty.current?t("Show board","보드에 반영"):t("Close","닫기")}</button></header>
      {opened && model && <>
        <nav>{(Object.keys(tabs) as Mode[]).map(key=><button disabled={!!busy} key={key} aria-pressed={mode===key}
          onClick={()=>{setMode(key);setQuery("");setSelected([]);setLog([]);if(!manual)setManual(model.screens.find(s=>!s.disabled)?.key.slice(7)??"");}}>
          {tabs[key]}{key!=="record" && " "+model[key].length}</button>)}</nav>
        {!connected && <p>{t("Read-only. Connect the original isolated server using","읽기 전용입니다. 원래 테스트 서버와 설정으로 연결하세요.")}
          <code>app-storyboard view --result … --project … --server-url … --config … --hybrid</code></p>}
        {mode!=="record" && <input type="search" placeholder={t("Search by screen, action or cause","화면·동작·사유 검색")} value={query}
          onChange={e=>setQuery(e.target.value)}/>}
        <section className="selection-scroll">
          {mode==="record"?<ManualCapture model={model} id={manual} setId={setManual} busy={!!busy || !config} click={item=>void execute([item])}/>:
            items.length ? items.map(item=><label key={item.key}><input type="checkbox" disabled={!!busy||item.disabled||!config}
              checked={selected.some(s=>s.key===item.key)} onChange={e=>setSelected(e.target.checked?[...selected,item]:selected.filter(s=>s.key!==item.key))}/>
              <span><strong>{item.title}</strong><small>{item.key.startsWith("route:") && config?.hints[item.title] || item.detail}</small></span></label>) :
            <p>{t("No matching items.","조건에 맞는 항목이 없습니다.")}</p>}
        </section>
        <div role="status">{busy && <strong>{busy}</strong>}{log.map((line,index)=><p key={index}>{line}</p>)}</div>
        {connected && <footer>
          {busy?<button onClick={()=>{stop.current=true;}}>{t("Stop after this item","현재 항목 이후 중지")}</button>:
            mode!=="record" && <>
              <button onClick={()=>setSelected(selected.length?[]:items.filter(i=>!i.disabled))}>{selected.length?t("Clear","선택 해제"):t("Select all results","검색 결과 전체 선택")}</button>
              <button className="run-selection" disabled={!config||!selected.length} onClick={()=>void execute(selected)}>{t("Run selected","선택 분석")} ({selected.length})</button>
            </>}
        </footer>}
      </>}
    </dialog>,document.body)}
  </>;
}
