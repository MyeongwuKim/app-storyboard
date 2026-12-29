import { useState } from "react";
import type { RenderedComponents, ScreenElement } from "@app-storyboard/core/result";
import type { ComponentGraph } from "@app-storyboard/core/structure";
import { useText } from "./language.js";
import "./component-props.css";

type Component = ComponentGraph["components"][number];
type Call = Component["calls"][number];
type Position = Component["source"];
type Runtime = { tree: RenderedComponents; elements: ScreenElement[]; inspect: (element: ScreenElement) => void };
const at = ({ file, line, column }: Position) => file + ":" + line + ":" + column;

/** 동일 화면에서 부모와 자식 이름이 모두 일치하는 JSX를 찾는다. 같은 이름의 호출부가 여러 개면 전부 남긴다. */
function bindingsByPair(graph: ComponentGraph | undefined, screenId: string) {
  const sites = new Map<string, { call: Call; child: Component }[]>();
  if (!graph) return sites;
  const definitions = new Map(graph.components.map(c => [c.id, c]));
  const visited = new Set<string>();
  const pending = [...graph.roots[screenId] ?? []];
  while (pending.length) {
    const parent = definitions.get(pending.pop()!);
    if (!parent || visited.has(parent.id)) continue;
    visited.add(parent.id);
    for (const call of parent.calls) {
      if (!call.childId || call.screenIds && !call.screenIds.includes(screenId)) continue;
      const child = definitions.get(call.childId);
      if (!child) continue;
      const pair = parent.name + "/" + child.name;
      sites.set(pair, [...sites.get(pair) ?? [], { call, child }]);
      pending.push(child.id);
    }
  }
  return sites;
}

function SourceMatches({ sites }: { sites: { call: Call; child: Component }[] }) {
  const t = useText();
  const [open, setOpen] = useState(false);
  return <details className="prop-uses" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{t("Matching JSX by name", "이름이 일치하는 JSX 호출부")} · {sites.length}</summary>
    {open && sites.map(({ call, child }) => <div key={at(call.source)}>
      <p>{at(call.source)}</p>
      {call.guards.length > 0 && <p>{t("Condition", "조건")} · <code>{call.guards.join(" → ")}</code></p>}
      {call.props.map((prop, i) => <Binding key={i} prop={prop} child={child} />)}
    </div>)}
  </details>;
}

/** 현재 프레임의 활성 DOM에 기여한 경로만 표시한다. 같은 컴포넌트의 반복 항목도 버튼별로 연결한다. */
function RenderTree({ tree, elements, inspect, filter, sites, focus }: Runtime & {
  filter: string; sites: ReturnType<typeof bindingsByPair>; focus?: string;
}) {
  const t = useText();
  const [expanded, setExpanded] = useState(false);
  const controls = new Map(elements.map(item => [item.id, item]));
  const depths: number[] = [];
  const all = tree.nodes.map(({ name, parent, props, controls: ids }, index) => {
    const depth = parent === undefined ? 0 : depths[parent] + 1;
    depths.push(depth);
    const targets = ids.flatMap(id => controls.get(id) ?? []);
    const title = [name, ...props.map(p => p.name), ...targets.map(e => e.name)].join(" ").toLowerCase();
    const matches = parent === undefined ? [] : sites.get(tree.nodes[parent].name + "/" + name) ?? [];
    return { name, parent, props, targets, index, depth, title, matches };
  });
  // 단일 경로의 공통 Provider·라우터는 한 번에 펼칠 수 있게 접고 화면 본문과 첫 분기는 유지한다.
  let prefix = 0;
  while (prefix + 2 < all.length && !all[prefix].targets.length && all[prefix + 1].parent === prefix &&
      !all.some(row => row.index > prefix + 1 && (row.parent === undefined || row.parent <= prefix))) prefix++;
  if (prefix > 0) prefix--;
  const start = filter || expanded || prefix < 3 ? 0 : prefix;
  const rows = all.slice(start).filter(item => item.title.includes(filter));
  const first = rows.find(row => row.targets.some(el => el.id === focus)) ??
    rows.find(row => row.props.length && row.targets.length && row.props.some(p => p.kind === "function")) ??
    rows.find(row => row.props.length && row.targets.length) ?? rows.find(row => row.props.length);
  return <>
    <p>{t("React paths contributing to the capture. Only public names and types found in source are listed.",
      "캡처에 나타난 React 경로입니다. 소스에서 확인한 공개 prop 이름과 실행 시점의 유형을 표시합니다.")}</p>
    {tree.truncated && <p className="capture-warning">{t("The capture limit was reached.", "관찰 한도에 도달해 일부만 표시합니다.")}</p>}
    {!rows.length && <p role="status">{t("No matching components.", "일치하는 컴포넌트가 없습니다.")}</p>}
    {!filter && prefix >= 3 && <button type="button" className="prop-path-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? t("Collapse ancestors", "상위 경로 접기") : t(`Show ${prefix} ancestors`, `상위 경로 ${prefix}개 펼치기`)}
    </button>}
    <ol className="prop-tree">
      {rows.map(({ index, name, props, targets, parent, depth, matches }) => <li key={index}
        style={{ marginInlineStart: filter ? 0 : Math.min(depth - start, 8) * 9 }}>
        <details open={first?.index === index}>
          <summary><strong>{name}</strong><span>{props.length} props</span></summary>
          {parent !== undefined && <p>{tree.nodes[parent].name} → {name}</p>}
          {props.map(prop => <div className="prop-binding" key={prop.name}>
            <code>{prop.name}</code><span>{prop.kind}</span>
            {prop.sharedWith && parent !== undefined && <small>{t("Same reference", "동일한 참조")} · {tree.nodes[parent].name}.{prop.sharedWith}</small>}
          </div>)}
          {!props.length && <p>{t("No public props recorded.", "기록된 공개 props가 없습니다.")}</p>}
          {!!matches.length && <SourceMatches sites={matches} />}
          {targets.map(el => <button type="button" className="prop-jump" key={el.id} onClick={() => inspect(el)}>
            {t("View code flow", "코드 흐름 보기")} · {el.name} ↗</button>)}
        </details>
      </li>)}
    </ol>
  </>;
}

/** 호출 위치의 전달 순서와 자식의 수신 선언·사용처는 이름이 일치하는 경우에만 함께 표시한다. */
function Binding({ prop, child }: { prop: Call["props"][number]; child?: Component }) {
  const t = useText();
  const field = child?.inputs.find(input => input.name === prop.name);
  return <div className="prop-binding" data-status={prop.status}>
    <code>{prop.name}</code><code>{prop.expression}</code>
    {prop.status !== "supplied" && <small>{prop.status === "overridden" ? t("Overridden later", "이후 값으로 대체됨") :
      t("Unresolved spread or override", "펼침 또는 덮어쓰기 미확인")}</small>}
    {prop.fromProp && <small>{t("Parent prop", "부모 prop")} · {prop.fromProp}</small>}
    {field && prop.status === "supplied" && <>
      <small>{t("Receives", "자식에서 받는 이름")} · <code>{field.local ?? field.name}</code>
        {field.optional === true && t(" (optional)", " (선택)")}
        {field.type && <> · <code>{field.type}</code></>}
        {field.defaultValue && <> · {t("Default", "기본값")} <code>{field.defaultValue}</code></>}</small>
      {field.uses.length > 0 && <details className="prop-uses"><summary>
        {t("Uses", "사용처")} {field.uses.length} · {field.uses.some(u => u.kind === "call") ? t("Called", "호출") :
          field.uses.some(u => u.kind === "forward") ? t("Forwarded", "하위 전달") : t("Read", "참조")}
      </summary>
        {field.uses.map((use, i) => <p key={i}>{use.kind === "call" ? t("Call", "호출") :
          use.kind === "forward" ? t("Forward", "하위 전달") : t("Read", "참조")} {use.target} · {at(use.source)}</p>)}
      </details>}
    </>}
    <small>{at(prop.source)}</small>
  </div>;
}

function SourceTree({ graph, screenId, tree }: { graph: ComponentGraph; screenId: string; tree?: RenderedComponents }) {
  const t = useText();
  const byId = new Map(graph.components.map(item => [item.id, item]));
  const roots = graph.roots[screenId] ?? [];
  const [path, setPath] = useState([roots[0]]);
  const component = byId.get(path.at(-1)!);
  if (!component) return null;
  const children = new Set(tree?.nodes.flatMap(n => n.parent !== undefined && tree.nodes[n.parent]?.name === component.name ? [n.name] : []));
  // 이름 일치는 정렬 단서로만 쓴다. 같은 이름의 컴포넌트가 같은 호출부에서 실행됐다고 표시하지 않는다.
  const relevant = (call: Call) => Number(children.has(call.childId && byId.get(call.childId)?.name || call.name));
  const calls = component.calls.filter(call => !call.screenIds || call.screenIds.includes(screenId))
    .sort((a, b) => relevant(b) - relevant(a));
  const first = calls.find(c => c.childId && c.props.length) ?? calls.find(c => c.props.length);
  return <>
    <p>{t("JSX call sites across screen states. Conditions may be inactive in this capture.",
      "이 화면의 여러 상태에서 찾은 JSX 호출부입니다. 현재 캡처에서 실행되지 않은 분기도 포함합니다.")}</p>
    {graph.truncated && <p className="capture-warning">{t("Source analysis limit reached.", "소스 분석 한도에 도달했습니다.")}</p>}
    {roots.length > 1 && <select aria-label={t("Source root", "분석 시작 컴포넌트")} value={path[0]} onChange={e => setPath([e.target.value])}>
      {roots.map(id => <option key={id} value={id}>{byId.get(id)?.name} · {id}</option>)}
    </select>}
    <nav aria-label={t("Component path", "컴포넌트 경로")}>{path.map((id, i) =>
      <button key={id} type="button" disabled={i === path.length - 1} onClick={() => setPath(path.slice(0, i + 1))}>
        {i > 0 && "› "}{byId.get(id)?.name}</button>)}</nav>
    <p>{at(component.source)}</p>
    {component.inputs.length > 0 && <details className="prop-inputs" key={component.id}>
      <summary>{t("Declared inputs", "수신 props")} · {component.inputs.length}</summary>
      {component.inputs.map(field => <div key={field.name} className="prop-binding">
        <code>{field.name}{field.optional && "?"}</code><code>{field.type ?? field.local ?? "—"}</code>
        {field.local && field.local !== field.name && <small>→ {field.local}</small>}
        {field.defaultValue && <small>{t("Default", "기본값")} · {field.defaultValue}</small>}
        {field.source && <small>{at(field.source)}</small>}
      </div>)}
    </details>}
    {!calls.length && <p>{t("No child call sites found.", "분석한 자식 호출부가 없습니다.")}</p>}
    <ol className="prop-tree" key={component.id}>{calls.map((call, i) => {
      const child = call.childId && byId.get(call.childId) || undefined;
      return <li key={i}><details open={call === first}>
        <summary><strong>{call.name}</strong><span>L{call.source.line} · {call.props.length} props</span></summary>
        <p>{at(call.source)}</p>
        {!!call.guards.length && <p>{t("Condition", "조건")} · <code>{call.guards.join(" → ")}</code></p>}
        {call.props.map((prop, i) => <Binding key={i} prop={prop} child={child} />)}
        {child ? <button type="button" className="prop-jump" onClick={e => {
          const index = path.indexOf(child.id);
          setPath(index < 0 ? [...path, child.id] : path.slice(0, index + 1));
          e.currentTarget.closest(".detail-scroll")?.scrollTo(0, 0);
        }}>{child.name} · {t("Explore child", "자식 구조 보기")} →</button> :
          <p>{t("Child definition unresolved", "자식 선언 위치 미확인")}</p>}
      </details></li>;
    })}</ol>
  </>;
}

/** 실행 관찰과 정적 호출부를 분리해 원본만으로 렌더 여부를 단정하지 않는다. */
export function ComponentProps({ graph, screenId, tree, elements, inspect, element, initialFilter }: Omit<Runtime, "tree"> & {
  tree?: RenderedComponents; graph?: ComponentGraph; screenId: string; element?: ScreenElement; initialFilter?: string;
}) {
  const t = useText();
  const [source, setSource] = useState(!tree);
  const [filter, setFilter] = useState(() => {
    const owner = tree?.nodes.find(item => element && item.controls.includes(element.id));
    return owner?.name ?? initialFilter ?? "";
  });
  const hasSource = Boolean(graph?.roots[screenId]?.length);
  return <section className="component-props" aria-label={t("Component props", "컴포넌트 props")}>
    <div className="prop-modes">
      <button type="button" aria-pressed={!source} disabled={!tree} onClick={() => setSource(false)}>
        {t("Rendered", "실제 렌더링")} {tree?.nodes.length}</button>
      <button type="button" aria-pressed={source} disabled={!hasSource} onClick={() => setSource(true)}>
        {t("JSX & types", "JSX 전달과 타입")}</button>
    </div>
    {source && graph && hasSource && <SourceTree graph={graph} screenId={screenId} tree={tree} />}
    {!source && tree && <>
      <input type="search" aria-label={t("Filter component tree", "렌더링 트리 검색")} placeholder={t("Component, prop or button", "컴포넌트, prop, 버튼 검색")}
        value={filter} onChange={e => setFilter(e.target.value)} />
      <RenderTree tree={tree} elements={elements} inspect={inspect} filter={filter.trim().toLowerCase()}
        sites={bindingsByPair(graph, screenId)} focus={element?.id} />
    </>}
  </section>;
}
