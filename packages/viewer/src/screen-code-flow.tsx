import { useMemo, useState } from "react";
import type { ApplicationStructure, CodeNode, CodeRelation } from "@app-storyboard/core/structure";
import type { AnalysisRun, ScreenElement } from "@app-storyboard/core/result";
import type { BoardFrame, BoardTarget, BoardTransition } from "./flow-graph.js";
import { isSupportingTransition } from "./flow-graph.js";
import { CodeFlowDiagram, visibleCodeRelations, type FlowFocus } from "./code-flow-diagram.js";
import { playbackRoutes, playbackSteps } from "./code-flow-playback.js";
import type { FlowStep } from "./code-flow-playback.js";
import { CodeFlowPlayer, useCodeFlowPlayer } from "./code-flow-player.js";

const originLabel = { source: "Source", inferred: "Inferred", observed: "Observed" };
const codeKinds = { function: "function", boundary: "function", hook: "hook", "store-action": "store", "state-update": "state", router: "route", api: "api", bridge: "bridge" } as const;
const flowRelations = { api: "request", hook: "uses", function: "calls", store: "reads", state: "writes",
  component: "renders", event: "handles", condition: "guards", prop: "passes", route: "enters" } as const;
export const dataSourceLabel = { mock: "Mock data", "generated-mock": "Generated mock", "test-api": "Test API" } as const;

export type CodeFlowInput = {
  title: string;
  structure?: ApplicationStructure;
  target?: BoardTarget;
  frame?: BoardFrame;
  element?: ScreenElement;
  sourceTransitions?: string[];
  outgoing?: BoardTransition[];
  incoming?: BoardTransition;
  dataProfile?: NonNullable<NonNullable<AnalysisRun["discovery"]>["dataProfiles"]>[number];
};

/** 화면의 정적 구조와 실행 근거를 같은 화면에 연결한다. 요소를 고르면 확인된 핸들러의 하위 그래프만 사용한다. */
export function buildCodeFlow({ title, structure, target, frame, element, outgoing, incoming, dataProfile, sourceTransitions }: CodeFlowInput) {
  const nodes = new Map<string, CodeNode>();
  const relations: CodeRelation[] = [];
  const sourceScreen = !element && target && structure?.screens[target.id];
  const root = sourceScreen ? sourceScreen.entryId : element ? `element:${element.id}` : "screen:selected";
  const evidence = target?.evidence[0];
  nodes.set(root, { id: root, name: element?.name ?? title, kind: element ? "event" : "screen",
    source: element?.source ?? (evidence ? { file: evidence.file, line: evidence.line, column: 1, snippet: evidence.quote } : undefined) });
  if (sourceScreen && structure) {
    const indexed = new Map(structure.relations.map((edge) => [edge.id, edge]));
    const selected = sourceScreen.relationIds.flatMap((id) => indexed.get(id) ?? []);
    const key = (from: string, to: string) => JSON.stringify([from, to]);
    const configured = selected.filter(({ label }) => label === "Configures query");
    const queries = new Set(configured.map(({ from, to }) => key(from, to)));
    const callbacks = new Set(selected.filter(({ label }) => label === "Runs query function")
      .flatMap(({ from, to }) => configured.filter((edge) => edge.to === from).map((edge) => key(edge.from, to))));
    for (const edge of selected) {
      const pair = key(edge.from, edge.to);
      if (edge.label === "Reads query state" && queries.has(pair) || edge.label === "Uses query function" && callbacks.has(pair)) continue;
      relations.push(edge);
    }
    const used = new Set([root, ...relations.flatMap(({ from, to }) => [from, to])]);
    for (const node of structure.nodes) if (used.has(node.id)) nodes.set(node.id, node);
  }
  function link(from: string, to: CodeNode, kind: CodeRelation["kind"], label: string, provenance: CodeRelation["provenance"]) {
    nodes.set(to.id, to);
    relations.push({ id: JSON.stringify([from, to.id, kind, label]), from, to: to.id, kind, label, provenance });
  }
  function addCapturedGraph(capture: ScreenElement, anchor: string) {
    const graph = capture.callGraph;
    if (!graph) return;
    const idOf = (id: string) => `${anchor}:${id}`;
    for (const node of graph.nodes) nodes.set(idOf(node.id), { ...node, id: idOf(node.id), kind: codeKinds[node.kind] });
    const entry = nodes.get(idOf(graph.entryId));
    if (entry) link(anchor, entry, "handles", "Event handler", "source");
    for (const { from, to, location, relation } of graph.edges) {
      const node = nodes.get(idOf(to));
      if (!node || !nodes.has(idOf(from))) continue;
      const kind = node.kind === "api" ? "request" : node.kind === "state" || node.kind === "store" ? "writes" : "calls";
      relations.push({ id: JSON.stringify([idOf(from), idOf(to), location.file, location.line, location.column]),
        from: idOf(from), to: idOf(to), kind, provenance: "source",
        label: relation === "prop-callback" ? "Invokes parent callback" : relation === "returns-handler" ? "Returns handler" :
          kind === "request" ? "Requests data" : kind === "writes" ? "Updates state" : "Calls", source: location });
    }
  }
  const matchesElement = (edge: BoardTransition) => !element || edge.transition?.elementId === element.id ||
    Boolean(edge.graph && sourceTransitions?.includes(edge.graph.id));
  const graphEdges = new Map([...(incoming ? [incoming] : []), ...(outgoing ?? [])].flatMap((edge) =>
    edge.graph?.flow?.length && matchesElement(edge) ? [[edge.graph.id, edge.graph] as const] : []));
  const eventAnchors = new Map<string, string>();
  for (const edge of (outgoing ?? []).filter((edge) => !isSupportingTransition(edge) && matchesElement(edge))) {
    if (element) {
      eventAnchors.set(edge.id, root);
      continue;
    }
    const id = `action:${edge.id}`;
    const action = edge.transition?.elementId && frame?.state.elements?.find((item) => item.id === edge.transition?.elementId);
    const evidence = edge.graph?.source;
    link(root, { id, name: edge.label.split(/\r?\n/)[0], kind: "event", source: action ? action.source ?? evidence : evidence },
      "handles", "Available action", edge.observed ? "observed" : edge.graph?.provenance ?? "inferred");
    if (action) addCapturedGraph(action, id);
    eventAnchors.set(edge.id, id);
  }
  const inferredEnds = new Map<string, string>();
  for (const edge of graphEdges.values()) {
    const action = outgoing?.find((item) => item.graph?.id === edge.id && eventAnchors.has(item.id));
    if (!action && !element) continue;
    let previous = action ? eventAnchors.get(action.id)! : root;
    const flow: CodeRelation[] = [];
    for (const [index, { name, kind, evidence }] of (edge.flow ?? []).entries()) {
      const id = `flow:${edge.id}:${index}`;
      const source = { file: evidence.file, line: evidence.line, column: 1, snippet: evidence.quote };
      nodes.set(id, { id, name, kind: kind === "prop" ? "state" : kind, source });
      flow.push({ id, from: previous, to: id, kind: flowRelations[kind], label: name, provenance: "inferred", source });
      previous = id;
    }
    relations.unshift(...flow);
    inferredEnds.set(edge.id, previous);
  }
  if (!element && dataProfile?.flow?.length) {
    for (const [index, { name, kind, evidence }] of dataProfile.flow.entries()) {
      const id = `data:${dataProfile.targetId}:${index}`;
      link(root, { id, name, kind: kind === "prop" ? "state" : kind,
        source: { file: evidence.file, line: evidence.line, column: 1, snippet: evidence.quote } },
      "reads", "Planned data dependency", "inferred");
    }
  }
  if (element?.callGraph) {
    addCapturedGraph(element, root);
  } else if (element?.handler) {
    link(root, { id: "handler", name: "Event handler", kind: "function", source: element.handler }, "handles", "Defines handler", "source");
  } else if (!element && !sourceScreen) {
    for (const item of (frame?.state.elements ?? []).filter(({ source }) => source).slice(0, 16)) {
      link(root, { id: `element:${item.id}`, name: item.name, kind: "event", source: item.source }, "handles", "Source-linked element", "source");
    }
  }
  if (element?.href && !element.directBlocked) {
    const path = new URL(element.href).pathname;
    link(root, { id: `link:${path}`, name: path, kind: "route", source: element.source }, "transition",
      "Link destination", element.source ? "source" : "observed");
  }
  for (const [index, response] of (element ? [] : frame?.state.network?.responses ?? []).entries()) {
    link(root, { id: `request:${index}`, name: response.operation ?? `${response.method} ${new URL(response.url).pathname}`, kind: "api" },
      "request", `${dataSourceLabel[response.source]} · HTTP ${response.status}`, "observed");
  }
  if (incoming?.observed && !element) {
    const from = `arrival:${incoming.id}`;
    nodes.set(from, { id: from, kind: "event", name: incoming.label });
    link(from, nodes.get(root)!, "transition", "Opened this screen", "observed");
  }
  for (const edge of outgoing ?? []) {
    if ((!edge.observed && !edge.inferred) || !matchesElement(edge) || isSupportingTransition(edge)) continue;
    const destination = { id: `destination:${edge.id}`, kind: "screen" as const, name: edge.destinationTitle ?? "Next screen" };
    const action = eventAnchors.get(edge.id) ?? root;
    link(action, destination,
      "transition", edge.label, edge.observed ? "observed" : edge.graph?.provenance ?? "inferred");
    const end = edge.graph && inferredEnds.get(edge.graph.id);
    if (end && end !== action) link(end, destination, "transition", "Linked destination", "inferred");
  }
  return { root, nodes, relations };
}

const views: FlowFocus[] = ["Overview", "Lifecycle", "Data and rendering", "Interactions"];

/** 화면의 주요 흐름에서 세부 관계로 이동하고, 선택한 기호의 코드와 실제 관계를 표시한다. */
export function ScreenCodeFlow({ graph, selected, select, focused }: {
  graph: ReturnType<typeof buildCodeFlow>;
  selected?: string;
  select: (id: string | undefined) => void;
  focused: boolean;
}) {
  const [view, setView] = useState<FlowFocus>(focused ? "Interactions" : "Overview");
  const [routeId, setRouteId] = useState<string>();
  const [allRelations, setAllRelations] = useState(false);
  const visible = useMemo(() => visibleCodeRelations(graph, view), [graph, view]);
  const routes = useMemo(() => playbackRoutes(graph, visible, view, focused), [graph, visible, view, focused]);
  const route = routes.find(({ id }) => id === routeId) ?? routes[0];
  const steps = useMemo(() => playbackSteps(graph, visible, route), [graph, visible, route]);
  const active = selected && graph.nodes.get(selected);
  const connected = useMemo(() => graph.relations.filter(({ from, to }) => from === selected || to === selected), [graph, selected]);
  return <section className="screen-code-flow" aria-label="Screen code flow">
    <div className="code-flow-heading">
      <h3>{focused ? "Element code flow" : "Screen code flow"}</h3>
      {graph.relations.length > visible.length && <button type="button" className="code-relations-toggle"
        aria-pressed={allRelations} onClick={() => setAllRelations(!allRelations)}>All relationships</button>}
    </div>
    <nav className="code-flow-views" aria-label="Code flow focus">
      {(focused ? ["Interactions"] as const : views).map((name) => <button type="button" key={name}
        aria-pressed={view === name} onClick={() => { setView(name); setRouteId(undefined); }}>{name}</button>)}
    </nav>
    <div className="code-flow-meta">
      <div className="code-graph-legend" aria-label="Evidence legend">
      {Object.entries(originLabel).map(([origin, label]) => <span key={origin} data-origin={origin}>{label}</span>)}
      </div>
      {routes.length > 1 && <label className="code-flow-route">
        <span>Path</span>
        <select aria-label="Playback path" value={route?.id} onChange={(event) => setRouteId(event.currentTarget.value)}>
          {routes.map(({ id, name, action }) => <option key={id} value={id}>{action ? "Action · " + name : name}</option>)}
        </select>
      </label>}
    </div>
    <CodeFlowPlayback key={`${view}:${route?.id ?? ""}`} graph={graph} relations={visible} steps={steps}
      selected={selected} select={select} focused={focused} />
    {active && !allRelations && <div className="code-inspection" aria-label="Code node details">
      <button type="button" className="close-code-inspection" aria-label="Close code node details" onClick={() => select(undefined)}>×</button>
      <SourceExcerpt node={active} />
      {!!connected.length && <details open><summary>Calls and dependencies ({connected.length})</summary>
        <ul>{connected.map(({ id, from, to, label, provenance, source }) => <li key={id}>
          <span data-origin={provenance}>{originLabel[provenance]}</span> {from === selected ? "→" : "←"} {label}{" "}
          <button type="button" onClick={() => select(from === selected ? to : from)}>{graph.nodes.get(from === selected ? to : from)?.name}</button>
          {source && <small>{source.file}:{source.line}</small>}
        </li>)}</ul>
      </details>}
    </div>}
    {allRelations && <div className="code-inspection code-all-relations" aria-label="All code relationships">
      <strong>All relationships ({graph.relations.length})</strong>
      <ul>{graph.relations.map(({ id, from, to, label, provenance }) => <li key={id}>
        <button type="button" onClick={() => { select(from); setAllRelations(false); }}>{graph.nodes.get(from)?.name}</button>
        <span data-origin={provenance}> → {label} → </span>
        <button type="button" onClick={() => { select(to); setAllRelations(false); }}>{graph.nodes.get(to)?.name}</button>
      </li>)}</ul>
    </div>}
  </section>;
}

/** A new graph focus or user action starts a new playback session and releases the previous timer. */
function CodeFlowPlayback({ graph, relations, steps, selected, select, focused }: {
  graph: ReturnType<typeof buildCodeFlow>; relations: CodeRelation[]; steps: FlowStep[];
  selected?: string; select: (id: string) => void; focused: boolean;
}) {
  const player = useCodeFlowPlayer(steps.length);
  return <>
    <CodeFlowPlayer graph={graph} steps={steps} player={player} />
    <CodeFlowDiagram graph={graph} relations={relations} selected={selected} select={select} steps={steps}
      cursor={player.cursor} playing={player.playing} duration={player.duration} run={player.run} focused={focused} />
  </>;
}

export function SourceExcerpt({ node }: { node?: CodeNode }) {
  return node?.source ? <section className="code-excerpt" aria-label="Selected source location">
    <h3>{node.name}</h3><p className="capture-url">{node.source.file}:{node.source.line}:{node.source.column}</p><pre>{node.source.snippet}</pre>
  </section> : <p className="code-empty">Select a source-backed node to view its file and line.</p>;
}
