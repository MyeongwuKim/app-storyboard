import { matchPath } from "react-router";
import { createProjectCode } from "./project-code.js";
import { coversDeclaredRoute } from "./source-relations.js";
import { isTransientTarget } from "./transition-mounts.js";
import { indexWireframeRoutes } from "./wireframe-routes.js";
import { createWireframeReader } from "./wireframe-source.js";
import type { PlannedTarget, ProjectPlan } from "./plan.js";
import type { SourceLocation, Wireframe, WireframeElement, WireframeEvent } from "./result.js";
import type { GraphTransition } from "./structure.js";

type Expansion = ReturnType<ReturnType<typeof createWireframeReader>["read"]>;
type Guard = ReturnType<Expansion["guardDependencies"]>;
export type WireframeExpansion = Pick<Expansion, "elements" | "unresolved" | "overlays"> & {
  paths: [string, string][];
  guards: Record<string, Omit<Guard, "references"> & { references: [string, SourceLocation][] }>;
};

const tests = /(?:^|\/)(?:tests?|__tests__|fixtures|stories|\.storybook)(?:\/|$)|\.(?:test|spec|stories)\.[^.]+$/i;
const reference = ({ file, line, snippet }: SourceLocation) => ({ file, line, quote: snippet.split("\n")[0].trim() });
const names = (id: string) => new Set(id.split(/[^\w$]+/).filter(Boolean));

function* flatten(elements: WireframeElement[]): Generator<WireframeElement> {
  for (const item of elements) { yield item; yield* flatten(item.children); }
}

function distinctLabel(item: WireframeElement) {
  return item.label ?? item.children.find(({ label, kind }) => label && kind === "text")?.label;
}

function titleFor(item: WireframeElement) {
  const heading = [...flatten(item.children)].find(({ kind }) => kind === "heading");
  return item.label ?? (heading && distinctLabel(heading)) ?? item.tag.replace(/([a-z])([A-Z])/g, "$1 $2");
}

function bodyLayout(item: WireframeElement) {
  let body = item;
  while (!body.label && body.kind === "component" && body.children.length === 1) body = body.children[0];
  return body;
}

function targetMatches(target: PlannedTarget, item: WireframeElement) {
  if (target.evidence.some(({ file, line, quote }) => file === item.source.file && line === item.source.line && item.source.snippet.includes(quote))) return true;
  return names(target.id).has(item.tag) && target.evidence.some(({ file, line }) => file === item.source.file && Math.abs(line - item.source.line) < 8);
}

function transitionMatch(edge: GraphTransition, event: WireframeEvent) {
  return [edge.source, ...(edge.flow ?? []).filter(({ kind }) => kind === "event").map(({ evidence }) => ({ ...evidence, snippet: evidence.quote }))]
    .some((source) => source?.file === event.source.file && Math.abs(source.line - event.source.line) <= 2 &&
      (source.line === event.source.line || source.snippet.includes(event.name) || edge.event?.event === event.name));
}

/** 화면 ID를 단일 기준으로 소스 관계와 JSX 레이아웃을 결합한다. 대상 프로젝트의 코드는 실행하지 않는다. */
export function compileWireframes(plan: ProjectPlan, reuse: ReadonlyMap<string, WireframeExpansion> = new Map()) {
  const files = plan.inventory.files.filter(({ path, status }) => status !== "excluded" && /\.[cm]?[jt]sx?$/.test(path) && !tests.test(path)).map(({ path }) => path);
  const { checker, sources } = createProjectCode(plan.projectPath, files);
  const routes = indexWireframeRoutes(plan.projectPath, checker, sources);
  const reader = createWireframeReader(plan.projectPath, checker, sources);
  const targets = new Map(plan.targets.map((target) => [target.id, target]));
  const routeIds = new Map<string, string>();
  const aliases = new Map<string, string>();
  const original = plan.structure?.transitions ?? [];
  const wireframes: Wireframe[] = [];
  const inferred = new Map<string, GraphTransition>();
  const eventEdges = new Map<string, Set<string>>();
  const tabs = new Map<string, string>();
  const expansions = new Map<string, WireframeExpansion>();
  let reused = 0;

  function addTarget(id: string, title: string, kind: PlannedTarget["kind"], parentId: string | null, path: string | null, source: SourceLocation) {
    const target: PlannedTarget = { id, title, kind, parentId, path, group: parentId ? targets.get(parentId)?.group ?? null : null,
      requiresAuth: false, preconditions: [], expect: { visible: [], hidden: [], text: [] }, evidence: [reference(source)] };
    targets.set(id, target);
    return target;
  }
  for (const { path, source } of routes.values()) {
    const evidence = reference(source);
    const matches = [...targets.values()].filter((target) => coversDeclaredRoute(target, { path, evidence }));
    const selected = matches.find(({ id, title }) => !id.startsWith("declared-route:") && title !== path) ?? matches[0] ??
      addTarget(`route:${path}`, path, "route", null, path, source);
    if (!selected.evidence.some(({ file, line }) => file === evidence.file && line === evidence.line)) {
      targets.set(selected.id, { ...selected, evidence: [...selected.evidence, evidence] });
    }
    routeIds.set(path, selected.id);
    for (const item of matches) if (item.id !== selected.id) aliases.set(item.id, selected.id);
  }
  const routeFor = (path: string) => Array.from(routeIds.keys()).find((pattern) => pattern === path) ??
    Array.from(routeIds.keys()).find((pattern) => matchPath({ path: pattern, caseSensitive: true }, path));
  function commonOrigin(id: string, root: string) {
    const seen = new Set<string>();
    for (let current = id; current && !seen.has(current); current = targets.get(current)?.parentId ?? "") {
      if ((aliases.get(current) ?? current) === root) return true;
      seen.add(current);
    }
    return original.some(({ from, to }) => to === id && (aliases.get(from) ?? from) === root);
  }
  function addEdge(from: string, to: string, label: string, source: SourceLocation, provenance: "source" | "inferred", role: "primary" | "supporting" = "primary") {
    if (from === to) return;
    const id = JSON.stringify([from, to, role]);
    if (!inferred.has(id)) inferred.set(id, { id, from, to, label, role, surface: "screen", source, provenance });
    return inferred.get(id);
  }
  function attachEvent(event: WireframeEvent, edge?: GraphTransition) {
    if (!edge) return;
    const edges = eventEdges.get(event.id) ?? new Set<string>();
    edges.add(edge.id);
    eventEdges.set(event.id, edges);
  }

  for (const route of routes.values()) {
    const id = routeIds.get(route.path)!;
    const target = targets.get(id)!;
    const routeParent = route.parents.map((path) => routeIds.get(path)).filter((member) => member && member !== id).at(-1);
    if (routeParent && !target.parentId) targets.set(id, { ...target, parentId: routeParent });
    const cached = reuse.get(id);
    if (cached) reused++;
    let expansion = cached ? structuredClone(cached) : undefined;
    let read: Expansion | undefined;
    if (!expansion) {
      read = reader.read(route.entries, id);
      expansion = { elements: read.elements, unresolved: read.unresolved, overlays: read.overlays, paths: [...read.paths], guards: {} };
    }
    const result = expansion;
    // 원본 JSX와 이벤트 코드를 재사용하고, 목적지 및 화면 계층은 현재 라우트 목록에서 다시 연결한다.
    function guardDependencies(key: string) {
      const saved = result.guards[key];
      if (saved) return { ...saved, references: new Map(saved.references), queries: [...saved.queries] };
      read ??= reader.read(route.entries, id);
      const guard = read.guardDependencies(key);
      result.guards[key] = { ...guard, references: [...guard.references], queries: [...guard.queries] };
      return guard;
    }
    expansions.set(id, result);
    for (const [path, label] of result.paths) tabs.set(path, label);
    const matched = new Map<string, { item: WireframeElement; targetId: string; parent: string }>();
    const registered = new Map(result.overlays.map(({ element, presentation }) => [element.id, presentation]));
    const available = [...targets.values()].filter((candidate) => candidate.kind !== "route" &&
      (candidate.kind === "overlay" || original.some(({ to, surface }) => to === candidate.id && surface === "screen")) &&
      commonOrigin(candidate.id, id));
    const usedTargets = new Set(wireframes.map(({ targetId }) => targetId));
    const visited = new Set<string>();
    function collect(items: WireframeElement[], parent = id, inherited?: string, owner?: { condition?: string; label?: string }) {
      for (const item of items) {
        if (visited.has(item.id)) continue;
        visited.add(item.id);
        // 로딩과 스켈레톤의 내부 dialog는 분석 후보 이름과 관계없이 부모 JSX에 남긴다.
        if (item.kind === "component" && isTransientTarget({ id: item.tag, title: "" })) continue;
        const presentation = registered.get(item.id);
        const container = ["overlay", "component", "section"].includes(item.kind) && item.children.length > 0;
        const body = bodyLayout(item);
        const label = container && (body.tag === "section" || body.kind === "overlay") ? body.label : undefined;
        const sameBody = Boolean(label && owner?.label === label);
        const boundary = Boolean(item.condition && item.condition !== inherited);
        const known = container && !sameBody && (boundary || presentation) ?
          available.find((candidate) => !usedTargets.has(candidate.id) && !aliases.has(candidate.id) &&
            (targetMatches(candidate, item) || label && targetMatches(candidate, body))) : undefined;
        if (known && presentation && parent !== id && owner?.condition === item.condition) {
          // 하나의 조건으로 열리는 바깥 컴포넌트와 내부 dialog를 한 화면에 연결한다.
          aliases.set(known.id, parent);
          collect(item.children, parent, item.condition, owner);
          continue;
        }
        const conditional = boundary && label && !sameBody && [...flatten(item.children)].some(({ kind }) => kind === "heading");
        const semantic = known || presentation && (parent === id || owner?.condition !== item.condition) || conditional;
        const name = known?.title ?? titleFor(item);
        const progress = !known && name === item.tag && /\bis\w*(?:Loading|Fetching|Pending|Error)\b/.test(item.condition ?? "");
        if (semantic && !progress && !isTransientTarget({ id: item.tag, title: name })) {
          const targetId = known?.id ?? `${id}:surface:${item.id.slice(id.length + 1)}`;
          if (!targets.has(targetId)) addTarget(targetId, name, presentation ? "overlay" : "state", parent, null, item.source);
          else targets.set(targetId, { ...targets.get(targetId)!, parentId: parent });
          matched.set(item.id, { item, targetId, parent });
          usedTargets.add(targetId);
          wireframes.push({ targetId, presentation: presentation ?? (known?.kind === "overlay" ? "dialog" : "state"), elements: [item], unresolved: [] });
          collect(item.children, targetId, item.condition, { condition: item.condition, label });
          continue;
        }
        collect(item.children, parent, item.condition, owner);
      }
    }
    collect(result.elements);
    const strip = (items: WireframeElement[], seen = new Set<string>()): WireframeElement[] => items.flatMap((item) => {
      if (matched.has(item.id) || seen.has(item.id)) return [];
      seen.add(item.id);
      const children = strip(item.children, seen);
      return children.length || !item.children.length || item.events.length || item.label || item.binding ? [{ ...item, children }] : [];
    });
    const page: Wireframe = { targetId: id, presentation: "page", elements: strip(result.elements), unresolved: result.unresolved };
    wireframes.push(page);
    const dependencies = new Map<string, Guard>();
    for (const { item, targetId } of matched.values()) {
      const wireframe = wireframes.find((frame) => frame.targetId === targetId)!;
      wireframe.elements = [{ ...item, children: strip(item.children) }];
      const boundary = guardDependencies(item.id);
      const body = bodyLayout(item);
      if (body.id !== item.id) {
        const inner = guardDependencies(body.id);
        boundary.queries.push(...inner.queries.filter((query) => !boundary.queries.some(({ file, line }) => file === query.file && line === query.line)));
      }
      dependencies.set(targetId, boundary);
    }
    for (const wireframe of [page, ...[...matched.values()].map(({ targetId }) => wireframes.find((frame) => frame.targetId === targetId)!)]) {
      const from = wireframe.targetId;
      const controls = [...flatten(wireframe.elements)].filter(({ events }) => events.length)
        .sort((a, b) => Number(a.kind === "component") - Number(b.kind === "component"));
      for (const item of controls) for (const event of item.events) {
        const path = event.path && routeFor(event.path.split(/[?#]/)[0]);
        const destination = path && routeIds.get(path);
        if (destination) attachEvent(event, addEdge(from, destination, distinctLabel(item) ?? event.path!, event.source, "source", event.navigation ? "supporting" : "primary"));
        for (const { item: panel, targetId, parent } of matched.values()) {
          if (parent !== from) continue;
          const sourceEdge = original.find((edge) => edge.to === targetId && transitionMatch(edge, event));
          const guard = dependencies.get(targetId)!;
          const write = event.writes?.find(({ name, file }) => guard.references.has(`${file}:${name}`));
          if (!sourceEdge && !write) continue;
          const edge = addEdge(from, targetId, sourceEdge?.label ?? distinctLabel(item) ?? `Open ${targets.get(targetId)!.title}`, event.source, "inferred");
          attachEvent(event, edge);
          if (edge && sourceEdge) Object.assign(edge, { event: sourceEdge.event, flow: sourceEdge.flow, operations: sourceEdge.operations, evidence: sourceEdge.evidence });
          else if (edge && write && !edge.flow) {
            const stateRead = guard.references.get(`${write.file}:${write.name}`)!;
            edge.flow = [
              { kind: "event", name: event.name, evidence: reference(event.source) },
              { kind: "state", name: write.name, evidence: reference(stateRead) },
              ...guard.queries.slice(0, 6).map((source) => ({ kind: "api" as const,
                name: source.snippet.split("\n")[0].replace(/\(.*/, "").trim(), evidence: reference(source) })),
              ...guard.conditions.slice(-2).map((source) => ({ kind: "condition" as const,
                name: source.snippet.replace(/\s+/g, " ").slice(0, 120), evidence: reference(source) })),
              { kind: "component", name: panel.tag, evidence: reference(panel.source) },
            ];
          }
        }
      }
    }
  }

  const published = new Set(wireframes.map(({ targetId }) => targetId));
  const transitions = new Map(inferred);
  for (const edge of original) {
    const from = aliases.get(edge.from) ?? edge.from;
    const to = aliases.get(edge.to) ?? edge.to;
    if (from === to || !published.has(from) || !published.has(to) || edge.role === "hierarchy") continue;
    const id = JSON.stringify([from, to, edge.role]);
    const earlier = transitions.get(id);
    if (earlier) {
      earlier.navigationKind ??= edge.navigationKind;
      earlier.event ??= edge.event;
      earlier.flow ??= edge.flow;
      earlier.operations ??= edge.operations;
      earlier.evidence ??= edge.evidence;
    } else transitions.set(id, { ...edge, id, from, to, provenance: "inferred", execution: undefined, replay: undefined });
  }
  for (const { targetId, elements } of wireframes) for (const item of flatten(elements)) for (const event of item.events) {
    const path = event.path && routeFor(event.path.split(/[?#]/)[0]);
    const destination = path && routeIds.get(path);
    event.transitions = [...transitions.values()].filter((edge) => edge.from === targetId &&
      (!event.path || edge.to === destination) && (eventEdges.get(event.id)?.has(edge.id) || transitionMatch(edge, event))).map(({ id }) => id);
  }

  const roots = new Map([...tabs].flatMap(([path, title]) => {
    const route = routeFor(path);
    const id = route && routeIds.get(route);
    return id ? [[id, title === path ? targets.get(id)!.title : title] as const] : [];
  }));
  for (const id of roots.keys()) targets.set(id, { ...targets.get(id)!, parentId: null });
  const unresolvedTargets = [...targets.values()].filter(({ id, kind }) => !published.has(id) && !aliases.has(id) && kind !== "component");
  return { targets: [...targets.values()], wireframes, transitions: [...transitions.values()], aliases, unresolvedTargets, declaredRoutes: routes.size, roots,
    expansions, reused };
}
