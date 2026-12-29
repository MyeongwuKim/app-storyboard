import { routeLocation } from "@app-storyboard/core/router-location";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { isRouteInstance } from "@app-storyboard/core/route-instance";
import { isTransientTarget } from "@app-storyboard/core/transition-mounts";
import { arrangeGroup, contextualEdgesFor, stackGroups } from "./board-layout.js";
import { boardNodeHeight, frameWidth, isIncomplete, isSupportingTransition } from "./flow-graph.js";
import type { BoardTransition, buildBoard } from "./flow-graph.js";
import { groupOverviewFrames } from "./overview-groups.js";
import type { Group } from "./flow-groups.js";

type Board = ReturnType<typeof buildBoard>;
type Discovery = NonNullable<AnalysisRun["discovery"]>;
export type ScreenStateItem = { id: string; title: string; kind: "overlay" | "state" | "instance"; status: string; reason?: string };
export const dataStateTitle = { populated: "Populated data", empty: "Empty data", loading: "Loading", error: "Data error", permission: "Permission state" };

function isEntry(edge: BoardTransition) {
  return !isSupportingTransition(edge) && edge.graph?.navigationKind !== "return" && edge.graph?.navigationKind !== "tab-switch";
}

/** 주요 화면을 모아 탭의 진입점 및 부모 관계를 정하고, 화면에 붙은 기능 태그를 필터용으로 돌려준다. */
export function buildOverview(original: Board, discovery: Discovery, run: AnalysisRun, includeUnverified = false) {
  const { board, canonical, members } = groupOverviewFrames(original);
  const structure = discovery.structure;
  const targets = new Map(discovery.targets.map((target) => [target.id, target]));
  const claimed = new Set<string>();
  const nodeByTarget = board.plannedNodes;
  const parents = new Map<string, string>();
  const wireframes = new Set(board.candidates.filter(({ wireframe }) => wireframe).map(({ id }) => id));

  function include(targetId: string) {
    const node = nodeByTarget.get(targetId);
    if (!node || board.previewNodes.has(node) || structure?.screens[targetId]?.duplicateOf) return;
    claimed.add(node);
  }
  for (const { id, kind } of discovery.targets) if (kind === "route") include(id);
  // 진입 경로가 없는 독립 프리뷰도 열 수 있게 하되, 앱 전환이나 탭의 시작 화면으로 승격하지 않는다.
  for (const { targetId, status, frame } of discovery.previews ?? []) {
    if (status === "rendered" && frame && targets.get(targetId)?.kind === "component") include(targetId);
  }
  // 구형 결과의 태그 목록에는 보드에 표시할 상태 화면도 함께 들어 있다.
  const milestones = new Set(structure?.overview?.milestones ?? structure?.overview?.features.flatMap(({ targets }) => targets) ?? []);
  for (const { id, kind } of discovery.targets) if (kind === "state" && milestones.has(id)) include(id);

  const children = new Map<string, ScreenStateItem[]>();
  const reverse = new Map<string, string[]>();
  for (const edge of board.transitions) {
    if ((edge.role === "hierarchy" || isEntry(edge)) && (edge.observed || edge.inferred)) {
      reverse.set(edge.to, [...(reverse.get(edge.to) ?? []), edge.from]);
    }
  }

  function nearestPage(node: string, parentId?: string | null) {
    const seen = new Set<string>([node]);
    for (let id = parentId; id && !seen.has(id); id = targets.get(id)?.parentId) {
      seen.add(id);
      const parent = nodeByTarget.get(id);
      if (parent && claimed.has(parent)) return parent;
    }
    const base = board.byId.get(node)?.rootId;
    if (base && base !== node && claimed.has(base)) return base;
    const queue = [node];
    for (const next of queue) for (const parent of reverse.get(next) ?? []) {
      if (claimed.has(parent)) return parent;
      if (!seen.has(parent)) { seen.add(parent); queue.push(parent); }
    }
  }

  // 클릭으로 열린 별도 오버레이는 URL이나 소스 분류에 관계없이 출발 화면 옆에 둔다.
  const semantic = new Set<string>();
  const routed: BoardTransition[] = [];
  const publishedEdges = new Map<string, BoardTransition>();
  for (const edge of board.transitions) {
    if (!edge.observed || !isEntry(edge)) continue;
    const target = board.targetByNode.get(edge.to);
    const destination = board.byId.get(edge.to);
    const origin = board.byId.get(edge.from);
    const openedOverlay = origin && destination && destination.state.overlay && destination.state.overlay !== origin.state.overlay &&
      !isIncomplete(destination.state) && (!destination.state.dataVariant || destination.state.dataVariant === "populated") &&
      (!target || !isTransientTarget(target));
    // 구형 계획의 상세 후속 오버레이는 확인된 상세 화면에서 시작한 경우에만 승격한다.
    const legacyOverlay = !edge.graph?.surface && edge.graph?.execution?.status === "verified" &&
      !board.byId.get(edge.from)?.isInitial && target?.kind === "overlay" && !isTransientTarget(target);
    if (edge.graph?.surface === "screen" || openedOverlay || legacyOverlay || !edge.graph && edge.transition?.dataEvent === "detail") {
      publishedEdges.set(edge.graph?.id ?? edge.id, edge);
    }
  }
  for (const edge of board.transitions) {
    const destination = board.byId.get(edge.to);
    const wireframe = wireframes.has(edge.to);
    const sourceOnly = includeUnverified && edge.graph?.surface === "screen" &&
      board.candidates.some((candidate) => candidate.id === edge.to && candidate.discovered);
    if (!edge.inferred || !edge.graph || edge.role !== "hierarchy" && !isEntry(edge) ||
        (!destination?.preview?.frame && !wireframe && !sourceOnly) || publishedEdges.has(edge.graph.id)) continue;
    const target = board.targetByNode.get(edge.to);
    if (wireframe && (edge.role !== "primary" || edge.graph.surface !== "screen")) continue;
    if (edge.graph.surface !== "screen" && target && isTransientTarget(target)) continue;
    // 앱 재생이 차단됐어도 양쪽 프리뷰를 연결할 소스 경로는 보존한다.
    const plannedFollowUp = !edge.graph.surface && edge.role === "primary" && target?.kind !== "route" &&
      (edge.graph.execution?.status === "planned" || Boolean(board.byId.get(edge.from)?.preview?.frame && edge.graph.condition));
    if (edge.graph.surface === "screen" || plannedFollowUp || edge.role === "hierarchy" && target?.kind !== "route" &&
        !board.transitions.some((item) => item.to === edge.to && item.graph?.surface === "screen")) publishedEdges.set(edge.graph.id, edge);
  }
  const preferred = [...publishedEdges.values()].sort((a, b) => Number(Boolean(board.byId.get(b.from)?.preview?.frame)) -
    Number(Boolean(board.byId.get(a.from)?.preview?.frame)));
  for (let pending = preferred; pending.length;) {
    const next: BoardTransition[] = [];
    const destinations = new Set(pending.map(({ to }) => to));
    for (const edge of pending) {
      const from = claimed.has(edge.from) ? edge.from : edge.inferred && !destinations.has(edge.from)
        ? nearestPage(edge.from, targets.get(edge.graph?.from ?? "")?.parentId) : undefined;
      if (!from) { next.push(edge); continue; }
      if (from === edge.to || board.previewNodes.has(edge.to)) continue;
      claimed.add(edge.to);
      if (board.targetByNode.get(edge.to)?.kind !== "route" && !board.byId.get(edge.to)?.isInitial) {
        semantic.add(edge.to);
      }
      routed.push(from === edge.from ? edge : { ...edge, from });
    }
    if (next.length === pending.length) break;
    pending = next;
  }

  // 런타임 탐색으로 추가된 라우트는 도착 패턴당 한 인스턴스를 표시한다.
  for (const edge of board.transitions) {
    if (!edge.observed || !isEntry(edge) || edge.transition?.dataEvent !== "route") continue;
    const destination = board.byId.get(edge.to);
    const from = claimed.has(edge.from) ? edge.from : nearestPage(edge.from);
    if (!destination || !from || from === edge.to || board.previewNodes.has(edge.to)) continue;
    claimed.add(edge.to);
    routed.push(from === edge.from ? edge : { ...edge, id: "data-route:" + edge.id, from, actualFrom: edge.actualFrom ?? edge.from });
  }

  const navigation = navigationTabs(run, original.rootEntries);
  const candidatePaths = new Map(board.candidates.map(({ id, path, url }) => [id, path ?? url]));
  const pathOf = (node: string) => board.byId.get(node)?.path ?? board.targetByNode.get(node)?.path ?? candidatePaths.get(node);
  const entryNodes = new Map<string, string>();
  for (const node of claimed) {
    const path = pathOf(node);
    const frame = board.byId.get(node);
    if (!path || (frame ? !frame.isInitial : board.targetByNode.get(node)?.kind !== "route")) continue;
    const tab = navigation.pathOf(path);
    if (!(navigation.roots.size ? navigation.roots.has(tab) : tab === navigation.fallback.id)) continue;
    const previous = entryNodes.get(tab);
    if (!previous || frame && !board.byId.has(previous) ||
        Boolean(frame) === board.byId.has(previous) && path === tab && pathOf(previous) !== tab) entryNodes.set(tab, node);
  }
  const roots = new Set(entryNodes.values());
  const entries = new Map<string, BoardTransition>();
  const structuralEntries = new Set<string>();
  const directLinks = board.transitions.flatMap((edge) => {
    const link = edge.transition;
    if (!isEntry(edge) || link?.trigger !== "direct-url" || !link.href) return [];
    const element = board.byId.get(edge.from)?.state.elements?.find(({ href, directBlocked }) => href === link.href && !directBlocked);
    return element ? [{ ...edge, label: element.name || edge.label, inferred: true }] : [];
  });

  function setParent(child: string, parent: string) {
    if (roots.has(child)) return false;
    for (let node: string | undefined = parent; node; node = parents.get(node)) if (node === child) return false;
    parents.set(child, parent);
    return true;
  }

  // 실제 클릭, 소스 동작, 화면에 존재하는 링크 순으로 진입 화면을 선택한다.
  const actions = [...routed, ...board.transitions].filter(isEntry);
  const ordered = [...actions.filter(({ observed }) => observed), ...actions.filter(({ inferred, observed }) => inferred && !observed), ...directLinks];
  const resolved = ordered.flatMap((edge) => {
    if (!claimed.has(edge.to)) return [];
    const from = claimed.has(edge.from) ? edge.from : nearestPage(edge.from, board.targetByNode.get(edge.from)?.parentId);
    return from ? [from === edge.from ? edge : { ...edge, id: "entry:" + edge.id, from, actualFrom: edge.actualFrom ?? edge.from }] : [];
  });
  // Root에서 도달 가능한 관계를 우선한다. 순환 및 추가 진입 경로는 연결선으로 남긴다.
  const reached = new Set(roots);
  function adopt(edge: BoardTransition) {
    if (!reached.has(edge.from) || reached.has(edge.to) || !setParent(edge.to, edge.from)) return false;
    entries.set(edge.to, edge);
    reached.add(edge.to);
    return true;
  }
  // 검증된 경로의 연쇄를 모두 확장한 뒤에만 접근하지 못한 화면의 소스 경로를 하나씩 채택한다.
  for (;;) {
    for (let changed = true; changed;) {
      changed = false;
      for (const edge of resolved) if (edge.observed && adopt(edge)) changed = true;
    }
    if (!resolved.some((edge) => !edge.observed && adopt(edge))) break;
  }
  for (const edge of resolved) {
    if (!entries.has(edge.to) && !parents.has(edge.to) && setParent(edge.to, edge.from)) entries.set(edge.to, edge);
  }
  // 클릭을 확인할 수 없는 라우트에는 선언된 상위 관계만 표시한다.
  for (const { from, to } of routed) if (semantic.has(to) && !parents.has(to)) setParent(to, from);
  for (const node of claimed) {
    if (parents.has(node) || roots.has(node)) continue;
    const target = board.targetByNode.get(node);
    const parent = target?.parentId && nearestPage(node, target.parentId);
    if (!parent || !setParent(node, parent) || target.kind !== "route") continue;
    const id = "subpage:" + node;
    entries.set(node, { id, from: parent, to: node,
      label: "Subpage", role: "primary", primary: false, observed: false, inferred: true });
    structuralEntries.add(id);
  }

  const linked = new Set<string>();
  function attach(node: string, item: ScreenStateItem, parentId?: string | null) {
    if (claimed.has(node) || linked.has(node) || board.previewNodes.has(node)) return;
    linked.add(node);
    const parent = nearestPage(node, parentId);
    if (!parent) return;
    children.set(parent, [...(children.get(parent) ?? []), item]);
    parents.set(node, parent);
  }
  for (const target of discovery.targets) {
    if (target.kind !== "state" && target.kind !== "overlay" || structure?.screens[target.id]?.duplicateOf) continue;
    const node = nodeByTarget.get(target.id);
    if (node) attach(node, { id: node, title: target.title, status: wireframes.has(node) ? "Source wireframe" : target.status,
      kind: target.kind, reason: target.reason }, target.parentId);
  }
  // 다른 파라미터의 캡처는 같은 라우트의 대표 화면 아래에 두되, 이미 독립 동선으로 표시한 도착점은 유지한다.
  const routeRoots = new Map<string, string>();
  for (const node of claimed) {
    const frame = board.byId.get(node);
    if (frame?.isInitial && frame.screen.routing?.status === "matched" && frame.params && Object.keys(frame.params).length) {
      const root = routeRoots.get(frame.screen.id);
      if (!root || isIncomplete(board.byId.get(root)!.state) && !isIncomplete(frame.state)) routeRoots.set(frame.screen.id, node);
    }
  }
  function attachInstance(parent: string, item: ScreenStateItem) {
    if (parent === item.id || claimed.has(item.id) || linked.has(item.id)) return;
    linked.add(item.id);
    children.set(parent, [...(children.get(parent) ?? []), item]);
    parents.set(item.id, parent);
  }
  for (const [parent, frames] of members) for (const frame of frames) {
    if (frame.id !== parent) attachInstance(parent, { id: frame.id, title: frame.title,
      kind: frame.isInitial ? "instance" : "overlay", status: frame.state.readiness?.status ?? "captured",
      reason: frame.state.readiness?.reasons.join(" ") });
  }
  const declaredPaths = new Set(discovery.targets.flatMap(({ kind, path }) => kind === "route" && path ? [path] : []));
  const queryKeys = new Set(run.screens.flatMap(({ query }) => Object.keys(query ?? {})));
  for (const candidate of board.candidates) {
    if (!candidate.url || candidate.discovered) continue;
    const address = routeLocation(new URL(candidate.url));
    if (address.origin !== new URL(run.startUrl).origin || declaredPaths.has(address.pathname)) continue;
    // 이전 결과에는 런타임 라우트 ID가 없으므로 같은 출처·패턴·화면 쿼리가 하나로 일치할 때만 연결한다.
    const choices = [...routeRoots].filter(([screenId, node]) => {
      if (candidate.screenId) return candidate.screenId === screenId;
      const { screen } = board.byId.get(node)!;
      return isRouteInstance(screen.pathname, address.pathname) &&
        [...queryKeys].every((key) => JSON.stringify(address.searchParams.getAll(key)) === JSON.stringify(screen.query?.[key] ?? []));
    });
    if (choices.length === 1) attachInstance(choices[0][1], { id: candidate.id,
      title: candidate.label === "Linked screen" ? address.pathname : candidate.label,
      kind: "instance", status: "capture unavailable" });
  }
  for (const frame of board.frames) {
    if (!frame.isInitial) attach(frame.id, { id: frame.id, title: frame.state.label==="Test API comparison" ? "Test API comparison" : frame.state.dataVariant ? dataStateTitle[frame.state.dataVariant] : frame.title,
      kind: "state", status: frame.state.readiness?.status ?? "captured",
      reason: frame.state.readiness?.reasons.join(" ") });
    // 같은 주소의 빈 목록과 데이터가 채워진 상태는 나란히 비교할 수 있게 하되 클릭 경로를 만들지 않는다.
    const root = board.byId.get(frame.rootId);
    if (!frame.isInitial && root && claimed.has(root.id) && parents.get(frame.id) === root.id &&
        frame.state.url === root.state.url && !isIncomplete(frame.state) &&
        (frame.state.dataVariant === "empty" && root.state.dataVariant === "populated" ||
         frame.state.dataVariant === "populated" && root.state.dataVariant === "empty")) claimed.add(frame.id);
  }
  const groups = groupByTab(navigation, claimed, parents, entryNodes, pathOf);
  const { features, featureNames } = tagFeatures(discovery, claimed, nodeByTarget, parents);
  return { displayBoard: board, canonical, members, groups, children, parents, routed, semantic, roots, entries, directLinks, structuralEntries, features, featureNames, overviewNodes: claimed };
}

function navigationTabs(run: AnalysisRun, entries: Board["rootEntries"]) {
  const pathOf = (url: string) => routeLocation(new URL(url, run.startUrl)).pathname.replace(/\/+$/, "") || "/";
  const source = run.discovery?.structure?.navigation?.map(({ path, label }) => ({ id: pathOf(path), title: label }));
  const observed = entries.map(({ url, label }) => ({ id: pathOf(url), title: label }));
  const roots = new Map([...observed, ...(source ?? [])].map((tab) => [tab.id, tab]));
  const start = new URL(run.startUrl).protocol === "file:" ? "/" : pathOf(run.startUrl);
  const segment = start.split("/").filter(Boolean).at(-1);
  const fallback = roots.get(start) ?? { id: start, title: segment
    ? segment.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()) : "App" };
  const ordered = [...roots.keys()].sort((a, b) => b.length - a.length);
  function ownerOf(value?: string | null) {
    const path = value && pathOf(value);
    return path ? ordered.find((id) => id === path || id !== "/" && path.startsWith(id + "/")) : undefined;
  }
  return { pathOf, roots, fallback, ownerOf };
}

/** 각 화면을 부모가 속한 탭에 한 번 배치하고, 확인할 수 없는 소속은 별도로 표시한다. */
function groupByTab({ roots, fallback, ownerOf }: ReturnType<typeof navigationTabs>, nodes: Iterable<string>, parents: ReadonlyMap<string, string>,
  entryNodes: ReadonlyMap<string, string>, pathOf: (node: string) => string | null | undefined) {
  function owner(node: string): string | undefined {
    const parent = parents.get(node);
    return (parent && owner(parent)) || ownerOf(pathOf(node));
  }
  const entries = roots.size ? [...roots.values()] : [fallback];
  const groups = new Map(entries.map(({ id, title }): [string, Group] =>
    [id, { id, title, root: entryNodes.get(id), kind: "root", ids: [] }]));
  const unassigned: Group = { id: "unassigned", title: "Unassigned screens", kind: "unclassified", ids: [] };
  for (const id of nodes) (groups.get(owner(id) ?? (roots.size ? "" : fallback.id)) ?? unassigned).ids.push(id);
  return [...groups.values(), unassigned].filter(({ ids }) => ids.length);
}

/** 분류 이름은 여러 화면에 붙을 수 있다. 분류가 없는 상세에는 진입 화면의 분류를 연결한다. */
function tagFeatures(discovery: Discovery, nodes: ReadonlySet<string>, nodeByTarget: ReadonlyMap<string, string>, parents: ReadonlyMap<string, string>) {
  const direct = new Map<string, string[]>();
  const tags = discovery.structure?.overview?.features ?? discovery.structure?.features ?? [];
  for (const { name, targets } of tags) for (const target of targets) {
    const node = nodeByTarget.get(target);
    if (node && name.trim()) direct.set(node, [...(direct.get(node) ?? []), name.trim()]);
  }
  const fallback = new Map(discovery.targets.flatMap(({ id, group }) => {
    const node = nodeByTarget.get(id);
    return node && group?.trim() ? [[node, group.trim()] as const] : [];
  }));
  const featureNames = new Map<string, string[]>();
  function names(node: string): string[] {
    const saved = featureNames.get(node);
    if (saved) return saved;
    const parent = parents.get(node);
    const inherited = parent ? names(parent) : [];
    const name = fallback.get(node);
    const labels = [...new Set(direct.get(node) ?? (inherited.length ? inherited : name ? [name] : []))];
    featureNames.set(node, labels);
    return labels;
  }
  const byName = new Map<string, { id: string; title: string; ids: Set<string> }>();
  for (const node of new Set([...nodes, ...parents.keys()])) for (const title of names(node)) {
    if (!nodes.has(node)) continue;
    const id = title.toLowerCase();
    const feature = byName.get(id) ?? { id, title, ids: new Set<string>() };
    feature.ids.add(node);
    byName.set(id, feature);
  }
  const features = [...byName.values()].sort((a, b) => a.title.localeCompare(b.title));
  return { features, featureNames };
}

function matchesSearch(value: string | null | undefined, text: string) {
  const label = value?.toLowerCase();
  return label?.includes(text) || label?.replace(/[-_/]+/g, " ").includes(text);
}

/** 필터는 일치한 화면과 진입 경로를 남긴다. 위치는 탭 내부의 부모 관계로만 계산한다. */
export function layoutOverview(_original: Board, overview: ReturnType<typeof buildOverview>, feature: string, query = "") {
  const board = overview.displayBoard;
  const match = overview.features.find(({ id }) => id === feature);
  const text = query.trim().toLowerCase();
  const byCandidate = new Map(board.candidates.map((candidate) => [candidate.id, candidate]));
  const visible = new Set<string>();
  for (const node of match?.ids ?? overview.overviewNodes) {
    const frame = board.byId.get(node);
    const candidate = byCandidate.get(node);
    if (text && ![frame?.title, frame?.path, candidate?.label, candidate?.path, ...(overview.featureNames.get(node) ?? [])]
      .some((value) => matchesSearch(value, text))) continue;
    for (let id: string | undefined = node; id && !visible.has(id); id = overview.parents.get(id)) visible.add(id);
  }
  const groups = overview.groups.flatMap((group) => {
    const ids = group.ids.filter((id) => visible.has(id));
    return ids.length ? [{ ...group, ids, root: group.root && visible.has(group.root) ? group.root : undefined }] : [];
  });
  const belongs = new Map(groups.flatMap((group) => group.ids.map((id) => [id, group] as const)));
  const links = new Map<string, BoardTransition>();
  for (const connection of [...overview.entries.values(), ...board.transitions, ...overview.routed, ...overview.directLinks]) {
    const edge = connection.graph?.navigationKind === "return" ? { ...connection, role: "supporting" as const } : connection;
    if (edge.from === edge.to || !belongs.has(edge.from) || !belongs.has(edge.to) || edge.role === "hierarchy" ||
      !edge.observed && !edge.inferred) continue;
    const key = JSON.stringify([edge.from, edge.to, isSupportingTransition(edge)]);
    const current = links.get(key);
    if (!current || !current.observed && edge.observed) links.set(key, edge);
  }
  const connections = [...links.values()];
  const parentLinks = [...overview.parents].map(([to, from]) => ({ from, to }));
  const { sections, positions } = stackGroups(groups.map((group) => arrangeGroup(group,
    parentLinks.filter(({ from, to }) => belongs.get(from) === group && belongs.get(to) === group), frameWidth,
    (id) => boardNodeHeight(board.byId.get(id), byCandidate.get(id)))));
  const contextualEdges = contextualEdgesFor(sections, connections);
  for (const edge of connections) if (overview.structuralEntries.has(edge.id) ||
      isEntry(edge) && overview.parents.get(edge.to) !== edge.from) contextualEdges.add(edge.id);
  return { frames: [...positions.keys()].flatMap((id) => board.byId.get(id) ?? []),
    candidates: board.candidates.filter(({ id }) => visible.has(id)), sections, tabs: sections, connections: connections.map((edge) => contextualEdges.has(edge.id) ? { ...edge, alternate: true } : edge), positions, contextualEdges };
}
