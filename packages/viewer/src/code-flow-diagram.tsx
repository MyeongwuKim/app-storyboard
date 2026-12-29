import { useText } from "./language.js";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { CodeNode, CodeRelation } from "@app-storyboard/core/structure";
import { orthogonalPath } from "./board-edge-routing.js";
import type { FlowStep } from "./code-flow-playback.js";

export type CodeGraph = { root: string; nodes: ReadonlyMap<string, CodeNode>; relations: CodeRelation[] };
export type FlowFocus = "Overview" | "Lifecycle" | "Data and rendering" | "Interactions";

const nodeKinds = { screen: "화면", route: "경로", component: "컴포넌트", hook: "훅", store: "스토어", state: "상태",
  condition: "조건", event: "이벤트", function: "함수", api: "API", bridge: "브리지" };

const relationLabels: Record<string, string> = {
  "When true": "참일 때", "When false": "거짓일 때", "Derives data": "데이터 계산", "Checks condition": "조건 확인",
  "Reads condition input": "조건에 쓰이는 값 읽기", "Controls visibility": "표시 여부 결정", "Defines event": "이벤트 정의",
  "Invokes handler": "핸들러 호출", "Reads prop value": "속성값 읽기", "Supplies prop": "속성 전달", "Registers effect": "이펙트 등록",
  "Effect callback": "이펙트 콜백", "Configures query": "쿼리 설정", "Updates query state": "쿼리 상태 변경",
  "Requests data": "데이터 요청", "Updates state": "상태 변경", "Reads store": "스토어 읽기", "Uses hook": "훅 사용",
  "Reads query state": "쿼리 상태 읽기", "Initializes state or context": "상태 또는 컨텍스트 초기화", "Reads state": "상태 읽기",
  "Renders collection items": "목록 항목 렌더링", "Registers callback": "콜백 등록", "Reads query condition": "쿼리 조건 확인",
  "Enables query": "쿼리 활성화", "Selects query result": "쿼리 결과 선택", "Runs query function": "쿼리 함수 실행",
  "Uses query function": "쿼리 함수 사용", "Returns data": "데이터 반환", "Declared route": "선언된 경로",
  "Related declaration": "관련 선언", "Event handler": "이벤트 핸들러", "Invokes parent callback": "상위 콜백 호출",
  "Returns handler": "핸들러 반환", "Available action": "사용 가능한 동작", "Planned data dependency": "계획에 포함된 데이터 의존 관계",
  "Defines handler": "핸들러 정의", "Source-linked element": "소스에 연결된 요소", "Link destination": "링크 목적지",
  "Opened this screen": "이 화면 열기", "Linked destination": "연결된 목적지", "Mock data": "모의 데이터",
  "Generated mock": "생성된 모의 데이터", "Test API": "테스트 API", Calls: "호출", Renders: "렌더링",
};

/** 정적 관계의 이름만 번역한다. 그래프 필터와 재생 순서 계산에는 원본 값을 유지한다. */
export function relationText(t: ReturnType<typeof useText>, edge: CodeRelation) {
  const { label } = edge;
  if (edge.id.startsWith("flow:") || edge.kind === "transition" && edge.to.startsWith("destination:") && !edge.from.startsWith("flow:")) return label;
  if (label.startsWith("Passes ")) return t(label, label.slice(7) + " 전달");
  const [name, status] = label.split(" · HTTP ");
  if (!Object.hasOwn(relationLabels, name)) return label;
  return t(label, relationLabels[name] + (status ? " · HTTP " + status : ""));
}

const local = (node: CodeNode | undefined) => Boolean(node?.source);

function interest(edge: CodeRelation, nodes: CodeGraph["nodes"], focus: Exclude<FlowFocus, "Overview">) {
  const from = nodes.get(edge.from);
  const to = nodes.get(edge.to);
  if (focus === "Lifecycle") {
    if (edge.label === "Registers effect" || edge.label === "Effect callback") return 12;
    if (edge.label === "Uses hook") return 9;
    if (edge.label === "Initializes state or context" || edge.label === "Reads store") return 7;
  } else if (focus === "Data and rendering") {
    if (edge.kind === "passes" && to?.kind === "component" && !/^Passes (?:aria|className|text|language)/i.test(edge.label)) return 14;
    if (edge.kind === "request" && edge.provenance === "source") return 13;
    if (edge.label === "Runs query function" || edge.label === "Selects query result") return 12;
    if (edge.kind === "passes" && ["Derives data", "Returns data"].includes(edge.label)) return 10;
    if (edge.kind === "guards") return 8;
    if (edge.kind === "renders" && local(to) && !/^Md|^Io|^Fi/.test(to?.name ?? "")) return 5;
  } else {
    if (edge.kind === "transition") return edge.provenance === "observed" ? 13 : 8;
    if (edge.kind === "writes") return 11;
    if (edge.kind === "calls" && from?.kind === "event") return 10;
    if (edge.kind === "handles" && (from?.kind === "component" || from?.kind === "screen")) return 5;
  }
  return 0;
}

/** Keeps the recorded relationships on a path to a selected purpose, including the entry and intermediate nodes. */
export function visibleCodeRelations(graph: CodeGraph, focus: FlowFocus) {
  const output = new Map<string, CodeRelation>();
  const outgoing = new Map<string, CodeRelation[]>();
  for (const edge of graph.relations) {
    if (edge.label === "Reads prop value" || edge.label === "Checks condition") continue;
    const edges = outgoing.get(edge.from) ?? [];
    edges.push(edge);
    outgoing.set(edge.from, edges);
  }
  const previous = new Map<string, CodeRelation | undefined>([[graph.root, undefined]]);
  const queue = [graph.root];
  for (const id of queue) {
    for (const edge of outgoing.get(id) ?? []) {
      if (previous.has(edge.to)) continue;
      previous.set(edge.to, edge);
      queue.push(edge.to);
    }
  }
  function include(edge: CodeRelation) {
    const trail = [edge];
    for (let parent = previous.get(edge.from); parent; parent = previous.get(parent.from)) trail.push(parent);
    for (const item of trail.reverse()) output.set(item.id, item);
  }
  for (const edge of graph.relations.filter(({ from, kind }) => from === graph.root && kind === "enters").slice(0, 2)) include(edge);
  const purposes = focus === "Overview" ? ["Lifecycle", "Data and rendering", "Interactions"] as const : [focus];
  for (const purpose of purposes) {
    const ranked = graph.relations.map((edge) => ({ edge, score: interest(edge, graph.nodes, purpose) }))
      .filter(({ edge, score }) => score && previous.has(edge.from))
      .sort((a, b) => b.score - a.score);
    const limit = focus === "Overview" ? (purpose === "Data and rendering" ? 5 : purpose === "Lifecycle" ? 2 : 1) : 11;
    const used = new Set<string>();
    for (const { edge } of ranked) {
      if (used.size >= limit) break;
      const key = edge.kind + ":" + (graph.nodes.get(edge.to)?.kind ?? "") + ":" +
        (edge.label.startsWith("Passes ") ? "Passes value" : edge.label);
      if (used.has(key) && used.size >= 1) continue;
      used.add(key);
      include(edge);
    }
  }
  if (!output.size) for (const edge of graph.relations.filter(({ from }) => from === graph.root).slice(0, 8)) include(edge);
  return [...output.values()];
}

const width = 172;
const gutter = 31;

function cardHeight(name: string) {
  const units = Array.from(name).reduce((sum, letter) => sum + (/[^\u0000-\u007F]|[A-Z]/.test(letter) ? 1.6 : 1), 0);
  return 29 + Math.max(1, Math.ceil(units / 22)) * 15;
}

/** Orders nodes by directed distance from the screen and routes arrows between the displayed nodes. */
function geometry(graph: CodeGraph, relations: readonly CodeRelation[], maxColumns: number) {
  const { root, nodes } = graph;
  const levels = new Map([[root, 0]]);
  const queue = [root];
  for (const id of queue) {
    for (const { from, to } of relations) {
      if (from !== id || levels.has(to)) continue;
      levels.set(to, levels.get(id)! + 1);
      queue.push(to);
    }
  }
  const rows = new Map<number, string[]>();
  const disconnected = Math.max(...levels.values()) + 1;
  for (const id of new Set([root, ...relations.flatMap(({ from, to }) => [from, to])])) {
    const level = levels.get(id) ?? disconnected;
    const row = rows.get(level) ?? [];
    row.push(id);
    rows.set(level, row);
  }
  const size = Math.max(...Array.from(rows.values(), ({ length }) => length));
  const columns = Math.min(maxColumns, size);
  const mapWidth = columns * (width + gutter) + gutter;
  const points = new Map<string, { x: number; y: number; height: number }>();
  let y = 16;
  for (const [, row] of [...rows].sort(([a], [b]) => a - b)) {
    for (let offset = 0; offset < row.length; offset += columns) {
      const line = row.slice(offset, offset + columns);
      const left = (mapWidth - line.length * width - (line.length - 1) * gutter) / 2;
      const heights = line.map((id) => cardHeight(nodes.get(id)?.name ?? ""));
      line.forEach((id, index) => points.set(id, { x: left + index * (width + gutter), y, height: heights[index] }));
      y += Math.max(...heights) + 28;
    }
  }
  const boxes = [...points.values()].map(({ x, y, height }) => ({ left: x - 6, top: y - 6, right: x + width + 6, bottom: y + height + 6 }));
  const lines = relations.flatMap((edge) => {
    if (edge.from === edge.to) return [];
    const from = points.get(edge.from)!;
    const to = points.get(edge.to)!;
    const down = from.y < to.y;
    const start = { x: from.x + width / 2, y: down ? from.y + from.height : from.y };
    const end = { x: to.x + width / 2, y: down ? to.y : to.y + to.height };
    const path = orthogonalPath({ ...start, y: start.y + (down ? 8 : -8) }, { ...end, y: end.y + (down ? -8 : 8) }, boxes, []);
    if (!path) return [];
    return [{ ...edge, d: [start, ...path, end].map(({ x, y }, index) => `${index ? "L" : "M"}${x},${y}`).join(" ") }];
  });
  return { points, lines, width: mapWidth, height: y - 12 };
}

export function CodeFlowDiagram({ graph, relations, selected, select, steps, cursor, playing, duration, run, focused }: {
  graph: CodeGraph; relations: CodeRelation[]; selected?: string; select: (id: string) => void;
  steps: FlowStep[]; cursor: number; playing: boolean; duration: number; run: number; focused: boolean;
}) {
  const t = useText();
  const scroll = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; top: number; left: number }>(null);
  const center = useRef<{ x: number; y: number }>(null);
  const followed = useRef<string>(null);
  const [viewport, setViewport] = useState({ width: 500, height: 400 });
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const panel = scroll.current;
    if (!panel) return;
    const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => {
      if (width && height) setViewport({ width, height });
    });
    observer.observe(panel);
    return () => observer.disconnect();
  }, []);
  const columns = Math.max(1, Math.min(3, Math.floor((viewport.width - gutter) / (width + gutter))));
  const map = useMemo(() => geometry(graph, relations, columns), [graph, relations, columns]);
  const marker = useId();
  const connected = new Set(map.lines.flatMap(({ from, to }) => from === selected || to === selected ? [from, to] : []));
  const active = steps[cursor];
  const visited = steps.slice(0, Math.max(0, cursor));
  const trail = new Set(visited.flatMap(({ nodes }) => nodes));
  const travelled = new Set(visited.flatMap(({ edges }) => edges.map(({ id }) => id)));
  const moving = new Set(active?.edges.map(({ id }) => id));
  const offset = Math.max(0, (viewport.width - map.width * scale) / 2);
  const startTarget = active?.nodes[0];

  useLayoutEffect(() => {
    const panel = scroll.current;
    const next = center.current;
    if (!panel || !next) return;
    panel.scrollTo({ left: offset + next.x * scale - panel.clientWidth / 2, top: next.y * scale - panel.clientHeight / 2 });
    center.current = null;
  }, [offset, scale]);
  useEffect(() => {
    const panel = scroll.current;
    const point = startTarget && map.points.get(startTarget);
    if (!panel || !point) return;
    const key = `${cursor}:${run}:${startTarget}`;
    if (followed.current === key) return;
    followed.current = key;
    const left = offset + point.x * scale, top = point.y * scale;
    const outside = left < panel.scrollLeft + 8 || left + width * scale > panel.scrollLeft + panel.clientWidth - 8 ||
      top < panel.scrollTop + 8 || top + point.height * scale > panel.scrollTop + panel.clientHeight - 8;
    if (outside) panel.scrollTo({ left: left + width * scale / 2 - panel.clientWidth / 2,
      top: top + point.height * scale / 2 - panel.clientHeight / 2,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }, [startTarget, map.points, offset, scale, run, cursor]);

  function zoom(factor: number) {
    const panel = scroll.current;
    const next = Math.min(2, Math.max(0.05, scale * factor));
    if (panel && next !== scale) center.current = {
      x: (panel.scrollLeft + panel.clientWidth / 2 - offset) / scale, y: (panel.scrollTop + panel.clientHeight / 2) / scale,
    };
    setScale(next);
  }

  function fit() {
    const target = Math.min(1, (viewport.width - 12) / map.width, (viewport.height - 12) / map.height);
    center.current = null;
    setScale(Math.max(0.05, target));
    scroll.current?.scrollTo({ left: 0, top: 0 });
  }

  return <div className="code-graph-frame">
    <div className="code-graph-scroll" ref={scroll} role="group" aria-label={t("Directed code relationships", "코드 관계와 방향")} tabIndex={0}
      onPointerDown={(event) => {
        if (event.pointerType === "touch" || event.button !== 0 || (event.target as HTMLElement).closest("button")) return;
        const panel = event.currentTarget;
        panel.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, y: event.clientY, top: panel.scrollTop, left: panel.scrollLeft };
        panel.dataset.panning = "true";
      }}
      onPointerMove={(event) => {
        if (!drag.current) return;
        event.currentTarget.scrollTo({ left: drag.current.left + drag.current.x - event.clientX,
          top: drag.current.top + drag.current.y - event.clientY });
      }}
      onLostPointerCapture={(event) => { drag.current = null; delete event.currentTarget.dataset.panning; }}>
    <div className="code-graph-scaled" style={{ width: Math.max(viewport.width, map.width * scale), height: map.height * scale }}>
    <div className="code-graph-map" style={{ width: map.width, height: map.height, transform: `translateX(${offset}px) scale(${scale})`,
      "--code-step-duration": `${Math.min(duration * 0.78, 1700)}ms` } as CSSProperties}>
      <svg width={map.width} height={map.height} aria-hidden="true">
        <defs><marker id={marker} markerWidth="7" markerHeight="7" refX="7" refY="3.5" orient="auto">
          <path d="M 1 1 L 6 3.5 L 1 6" stroke="context-stroke" />
        </marker></defs>
        {map.lines.map((edge) => <g key={edge.id} data-origin={edge.provenance}
          data-playback={active ? moving.has(edge.id) ? "active" : travelled.has(edge.id) ? "passed" : "pending" : undefined}
          data-dimmed={Boolean(!active && selected && selected !== edge.from && selected !== edge.to)}><title>{relationText(t, edge)}</title>
          <path d={edge.d} markerEnd={`url(#${marker})`} />
          {moving.has(edge.id) && <path key={`${cursor}:${run}`} className="code-travelling-edge" pathLength={1} d={edge.d}
            style={{ animationPlayState: playing ? "running" : "paused" }} />}</g>)}
      </svg>
      {[...map.points].map(([id, point]) => {
        const node = graph.nodes.get(id);
        if (!node) return null;
        return <button key={id} type="button" className="code-graph-node"
          style={{ left: point.x, top: point.y, width, height: point.height }}
          aria-pressed={selected === id} data-kind={node.kind} data-neighbor={connected.has(id)} title={node.name}
          data-element-root={focused && graph.root === id}
          data-playback={active ? active.nodes.includes(id) ? "active" : trail.has(id) ? "passed" : "pending" : undefined}
          onClick={() => select(id)}>
          <strong>{node.name}</strong><span>{t(node.kind, nodeKinds[node.kind])}{node.source && t(` · line ${node.source.line}`, ` · ${node.source.line}행`)}</span>
        </button>;
      })}
    </div>
    </div>
    </div>
    <div className="code-graph-tools" aria-label={t("Code graph controls", "코드 그래프 도구")}>
      <button type="button" aria-label={t("Zoom in code graph", "코드 그래프 확대")} title={t("Zoom in", "확대")} onClick={() => zoom(1.2)}>+</button>
      <button type="button" aria-label={t("Reset code graph zoom", "코드 그래프 배율 초기화")} title={t("Reset zoom", "배율 초기화")} onClick={() => zoom(1 / scale)}>{Math.round(scale * 100)}%</button>
      <button type="button" aria-label={t("Zoom out code graph", "코드 그래프 축소")} title={t("Zoom out", "축소")} onClick={() => zoom(1 / 1.2)}>−</button>
      <button type="button" aria-label={t("Fit code graph", "코드 그래프 전체 보기")} onClick={fit}>{t("Fit", "전체 보기")}</button>
    </div>
  </div>;
}
