import { useImageStatus } from "./source-board-flow.js";
import { useMemo, useState } from "react";
import type { BoardAction, BoardImage, BoardPage } from "@app-storyboard/core/board-model";
import { ComponentProps } from "./component-props.js";
import { useText, type Translate } from "./language.js";
import { at, destination, surfaceKey, type PageIndex } from "./source-board-index.js";

type Props = { group: PageIndex; open: (page: BoardPage) => void };

function kindNames(t: Translate) {
  return {
    navigate: t("Page", "페이지 이동"), back: t("Back", "뒤로 가기"),
    open: t("Open", "열기"), close: t("Close", "닫기"), state: t("UI state", "내부 상태"),
    data: t("Data", "조회·갱신"), input: t("Input", "입력·선택"), external: t("External", "외부·네이티브"),
    none: t("No change", "변화 없음"), unknown: t("Unknown", "미확인"),
  };
}

/** 같은 동작명이라도 조건과 호출 위치가 다를 수 있어 버튼마다 원본 근거를 펼칠 수 있다. */
function Action({group, open, action}: Props & {action: BoardAction}) {
  const t = useText();
  const target = action.kind === "navigate" ? destination(group.board, action.target) : undefined;
  return <div className="sb-edge">
    <details>
      <summary><span className="sb-tag" data-kind={action.kind}>{kindNames(t)[action.kind]}</span> {action.label}</summary>
      <small>{action.component && group.byId.get(action.component)?.name} · {at(action.source)}</small>
      {action.condition && <p>{t("Condition", "조건")} · <code>{action.condition}</code></p>}
      {action.handler && <small>{t("Handler", "핸들러")} · {at(action.handler)}</small>}
      {action.via?.map((point, i) => <small key={i}>↳ {at(point)}</small>)}
    </details>
    {action.target && <span className="sb-destination">{action.kind === "close" ? "↩ " : "→ "}{target ?
      <button onClick={() => open(target)}>{action.target}</button> : <code>{action.target}</code>}
      {action.kind === "close" && " · " + t("Parent", "상위 화면") + " " + group.page.path}</span>}
  </div>;
}

/** 같은 대상을 여닫는 경로는 한 묶음으로 보되 각 호출부와 조건을 합치지 않는다. */
function Disclosures({group, open, actions}: Props & {actions: BoardAction[]}) {
  const t = useText();
  const branches = new Map<string, BoardAction[]>();
  for (const action of actions) {
    const id = surfaceKey(group, action);
    if (!branches.has(id)) branches.set(id, []);
    branches.get(id)!.push(action);
  }
  return [...branches].map(([id, events]) => {
    const sorted = [...events].sort((a,b) => Number(a.kind === "close") - Number(b.kind === "close"));
    return <section className="sb-popup" key={id}>
      <strong>{events[0].target ?? t("Unknown target", "대상 미확인")}</strong>
      {sorted.map(action => <Action key={action.id} action={action} group={group} open={open} />)}
    </section>;
  });
}

function Flows({ group, open }: Props) {
  const t = useText();
  const [query, setQuery] = useState("");
  const names = kindNames(t);
  const matches = group.actions.filter(action =>
    [action.label, action.target, names[action.kind], action.condition, action.source.file]
      .join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const blocks = [
    { title: t("Page navigation", "페이지 이동"), kinds: ["navigate", "back"] },
    { title: t("Open & close", "열기와 닫기"), kinds: ["open", "close"] },
    { title: t("Page state", "화면 내부 상태"), kinds: ["state", "input"] },
    { title: t("Other effects", "데이터와 기타 동작"), kinds: ["external", "data", "none"] },
    { title: t("Unknown", "결과 미확인"), kinds: ["unknown"] },
  ];
  const redirect = destination(group.board, group.page.redirect);
  return <div className="sb-flow">
    <p>{t("From source · not replayed", "소스 기반 · 실제 실행 미검증")}</p>
    {group.page.redirect && <p>{t("Redirect", "리디렉션")} → {redirect ?
      <button onClick={() => open(redirect)}>{redirect.path}</button> : group.page.redirect}</p>}
    <input type="search" value={query} placeholder={t("Find an action, path or condition", "동작·경로·조건 검색")}
      aria-label={t("Search actions", "동작 검색")} onChange={e => setQuery(e.target.value)} />
    {!matches.length && <p>{t("No matching actions.", "일치하는 동작이 없습니다.")}</p>}
    {[...blocks, { title: t("Shared", "공통 동작"), kinds: [] }].map(block => {
      const actions = matches.filter(action => group.shared.has(action.id) ? !block.kinds.length : block.kinds.includes(action.kind));
      if (!actions.length) return null;
      return <details className="sb-block" key={block.title}
        open={!!query || block.kinds.includes("navigate") || block.kinds.includes("open")}>
        <summary>{block.title} <small>{actions.length}</small></summary>
        {block.kinds.includes("open") ? <Disclosures group={group} open={open} actions={actions} /> :
          actions.map(action => <Action key={action.id} action={action} group={group} open={open} />)}
      </details>;
    })}
  </div>;
}

function Interpretation({ group, open }: Props) {
  const t = useText();
  const { insight } = group;
  if (!insight) return <p>{t("No AI interpretation saved.", "저장된 AI 해석이 없습니다.")}</p>;
  return <>
    <p>{t("AI inference · not replayed", "AI 추론 · 실제 실행 미검증")}</p>
    <p className="sb-insight">{insight.summary}</p>
    {insight.flows.map((flow, index) => {
      const page = destination(group.board, flow.target);
      return <section className="sb-explanation" key={index}>
        <h3>{flow.label}{flow.target && <> → {page ?
          <button onClick={() => open(page)}>{flow.target}</button> : flow.target}</>}</h3>
        <p>{flow.reason}</p>
        {flow.actions.map((id, i) => {
          const action = group.board.actions.find(item => item.id === id);
          return action ? <Action key={i} action={action} group={group} open={open} /> :
            <small key={i}>{t("Unknown source", "소스 미확인")}</small>;
        })}
      </section>;
    })}
  </>;
}

/** 기존 JSX·props 조회기를 선택한 컴포넌트에서 시작한다. 선언과 호출부는 원본 ID로 연결한다. */
function Structure({ group }: {group: PageIndex}) {
  const t = useText();
  const [current, setCurrent] = useState(group.roots[0]);
  const graph = useMemo(() => ({...group.board.graph, roots: { [group.page.id]: [current] }}), [current, group]);
  const labels = {
    hook: "Hook", store: "Store", context: "Context", api: "API", query: "Query",
    repeat: t("Repeat", "반복"), state: t("State", "상태"), condition: t("Condition", "조건"),
  };
  if (!current) return <p>{group.page.reason || t("Unresolved component.", "컴포넌트 선언 미확인")}</p>;
  const facts = group.facts.filter(fact => fact.component === current);
  return <>
    <select value={current} aria-label={t("Component", "컴포넌트")} onChange={e => setCurrent(e.target.value)}>
      {group.components.map(item => <option key={item.id} value={item.id}>{item.name} · {at(item.source)}</option>)}
    </select>
    {facts.length > 0 && <details className="sb-block" key={current}>
      <summary>{group.byId.get(current)?.name} · {t("State and data", "상태와 데이터")} <small>{facts.length}</small></summary>
      {facts.map((fact, i) => <details className="sb-fact" key={i}>
        <summary><span className="sb-tag">{labels[fact.kind]}</span> {fact.name}</summary>
        <small>{at(fact.source)}</small>
        {fact.definition && <small>{t("Declaration", "선언")} · {at(fact.definition)}</small>}
        {!!fact.fields?.length && <code>{fact.fields.join(", ")}</code>}
      </details>)}
    </details>}
    <ComponentProps key={current} graph={graph} screenId={group.page.id} elements={[]} inspect={() => {}} />
  </>;
}

function imageTitle(image: BoardImage, t: Translate) {
  const label = image.kind === "capture" ? t("Captured screen", "실제 화면 캡처") :
    image.kind === "example" ? t("Preview · example data", "원본 미리보기 · 예시 데이터") : t("Component preview", "원본 컴포넌트 미리보기");
  return [image.file ? label : t("Unavailable", "미표시"), image.title, image.variant].filter(Boolean).join(" · ");
}

/** 컴포넌트의 예시 렌더는 페이지 캡처와 별도로 표시한다. 이미지가 없는 페이지는 원본 호출 목록만 제공한다. */
function Preview({group}: {group: PageIndex}) {
  const t = useText();
  const { images, page } = group;
  const [selected, select] = useState(() => {
    const captured = images.findIndex(image => image.kind === "capture" && image.file);
    return captured >= 0 ? captured : Math.max(0, images.findIndex(image => image.file));
  });
  const image = images[selected];
  const status = useImageStatus(image);
  return <section className="sb-preview">
    <small>{status}{image?.file && image.kind !== "capture" && t(" · content not verified", " · 콘텐츠 미검증")}</small>
    {image?.file && image.reason && <small>{image.reason}</small>}
    {images.length > 1 && <select aria-label={t("Preview", "미리보기")} value={selected} onChange={e => select(Number(e.target.value))}>
      {images.map((item,i) => <option key={i} value={i}>{imageTitle(item, t)}</option>)}
    </select>}
    {image && images.length === 1 && <b>{imageTitle(image, t)}</b>}
    {image?.file ? <>
      <a href={"/" + image.file} target="_blank" rel="noreferrer"><img src={"/" + image.file} alt={image.title} /></a>
      {!!image.props?.length && <small>Props · {image.props.join(", ")}</small>}
    </> : <>
      <b>{t("Source structure", "소스 구조")}</b>
      <p>{image?.reason || page.reason || t("No page capture or rendered preview.", "연결된 화면 캡처나 렌더링 결과가 없습니다.")}</p>
      {group.roots.map(id => {
        const root = group.byId.get(id)!;
        return <div className="sb-branch" key={id}>
          <strong>{root.name}</strong>
          {root.calls.filter(call => !call.screenIds || call.screenIds.includes(page.id)).map((call,i) =>
            <div key={i}>{call.name} <small>L{call.source.line}</small></div>)}
        </div>;
      })}
    </>}
  </section>;
}

/** 페이지 안에서 화면의 근거를 유지한 채 소스·AI·동작 목록을 전환한다. */
export function PageDetails({group, open}: Props) {
  const t = useText();
  const [mode, change] = useState<"flow" | "components" | "ai">("flow");
  const { page } = group;
  const tabs = { flow: t("Page actions", "페이지 동작") + " " + (group.actions.length - group.shared.size),
    components: t("Components", "컴포넌트") + " " + group.components.length, ai: t("AI interpretation", "AI 해석") };
  return <div className="sb-details">
    <header>
      <h2>{page.name} <code>{page.path}</code></h2>
      <small>{at(page.source)}</small>
      {!!page.layouts.length && <small>{t("Layout", "레이아웃")} · {page.layouts.map(id => group.byId.get(id)?.name ?? id).join(" › ")}</small>}
      {page.reason && <p>{page.reason}</p>}
    </header>
    <Preview group={group} />
    <div className="sb-inspector">
      <nav>{(Object.keys(tabs) as (keyof typeof tabs)[]).map(id =>
        <button key={id} aria-pressed={id === mode} onClick={() => change(id)}>{tabs[id]}</button>)}</nav>
      <div className="detail-scroll" key={mode}>
        {mode === "components" ? <Structure group={group} /> :
          mode === "ai" ? <Interpretation group={group} open={open} /> : <Flows group={group} open={open} />}
      </div>
    </div>
  </div>;
}
