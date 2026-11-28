import type { AnalysisRun } from "@app-storyboard/core/result";
import { isTransientTarget } from "@app-storyboard/core/transition-mounts";
import { arrangeGroup, contextualEdgesFor, packTabs } from "./board-layout.js";
import { boardNodeHeight, frameWidth, isSupportingTransition } from "./flow-graph.js";
import type { BoardTransition, buildBoard } from "./flow-graph.js";
import type { Group } from "./flow-groups.js";

type Board = ReturnType<typeof buildBoard>;
type Discovery = NonNullable<AnalysisRun["discovery"]>;
export type ScreenStateItem = { id: string; title: string; kind: "overlay" | "state"; status: string; reason?: string };
export const dataStateTitle = { populated: "Populated data", empty: "Empty data", loading: "Loading", error: "Data error", permission: "Permission state" };

/** The product overview projects the complete graph onto pages and explicitly selected task milestones. */
export function buildOverview(board: Board, discovery: Discovery) {
  const structure = discovery.structure;
  const targets = new Map(discovery.targets.map((target) => [target.id, target]));
  const claimed = new Set<string>();
  const groups: Group[] = [];
  const nodeByTarget = board.plannedNodes;
  const parents = new Map<string, string>();
  const wireframes = new Set(board.candidates.filter(({ wireframe }) => wireframe).map(({ id }) => id));

  function include(targetId: string) {
    const node = nodeByTarget.get(targetId);
    if (!node || claimed.has(node) || board.previewNodes.has(node)) return [];
    claimed.add(node);
    return [node];
  }
  const published = new Set<string>();
  for (const [index, feature] of (structure?.overview?.features ?? []).entries()) {
    const ids = feature.targets.flatMap((id) => {
      const kind = targets.get(id)?.kind;
      if (kind !== "route" && kind !== "state") return [];
      const nodes = include(id);
      if (nodes.length) published.add(id);
      return nodes;
    });
    if (ids.length) groups.push({ id: `overview:${index}`, title: feature.name, kind: "root", ids, root: ids[0] });
  }
  // The summary can omit low-priority pages. Keep them in the closest declared page group.
  const fallback = new Map<string, Group>();
  const remaining = discovery.targets.filter((target) => target.kind === "route" && !published.has(target.id) &&
    !structure?.screens[target.id]?.preview && !structure?.screens[target.id]?.duplicateOf);
  for (const target of remaining) {
    const ids = include(target.id);
    if (!ids.length) continue;
    const node = ids[0];
    let ancestor = target.parentId && nodeByTarget.get(target.parentId);
    const walked = new Set<string>();
    for (let id = target.parentId; !ancestor && id && !walked.has(id); id = targets.get(id)?.parentId ?? null) {
      walked.add(id);
      ancestor = nodeByTarget.get(id);
    }
    const existing = ancestor && groups.find((group) => group.ids.includes(ancestor));
    if (existing) {
      existing.ids.push(node);
      continue;
    }
    const label = target.group?.trim() || "Other pages";
    const key = label.toLowerCase();
    const group = fallback.get(key) ?? { id: `pages:${key}`, title: label, kind: "root", ids: [], root: node };
    group.ids.push(node);
    fallback.set(key, group);
  }
  groups.push(...fallback.values());

  const children = new Map<string, ScreenStateItem[]>();
  const reverse = new Map<string, string[]>();
  const onward = new Map<string, BoardTransition[]>();
  for (const edge of board.transitions) {
    if (edge.role === "supporting" || !edge.observed && !edge.inferred) continue;
    if (edge.inferred || edge.observed) reverse.set(edge.to, [...(reverse.get(edge.to) ?? []), edge.from]);
    if (edge.role !== "hierarchy") onward.set(edge.from, [...(onward.get(edge.from) ?? []), edge]);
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

  // 소스가 독립 화면으로 분류한 상세는 URL이 같아도 출발 화면 옆에 둔다.
  const semantic = new Set<string>();
  const routed: BoardTransition[] = [];
  const publishedEdges = new Map<string, BoardTransition>();
  for (const edge of board.transitions) {
    if (edge.observed && edge.graph?.surface === "screen" && !publishedEdges.has(edge.graph.id)) {
      publishedEdges.set(edge.graph.id, edge);
    }
  }
  for (const edge of board.transitions) {
    const destination = board.byId.get(edge.to);
    const wireframe = wireframes.has(edge.to);
    if (!edge.inferred || !edge.graph || (!destination?.preview?.frame && !wireframe) || publishedEdges.has(edge.graph.id)) continue;
    const target = board.targetByNode.get(edge.to);
    if (wireframe && (edge.role !== "primary" || edge.graph.surface !== "screen")) continue;
    if (edge.graph.surface !== "screen" && target && isTransientTarget(target)) continue;
    // 앱 재생이 차단됐어도 양쪽 프리뷰를 연결할 소스 경로는 보존한다.
    const plannedFollowUp = !edge.graph.surface && edge.role === "primary" && target?.kind !== "route" &&
      (edge.graph.execution?.status === "planned" || Boolean(board.byId.get(edge.from)?.preview?.frame && edge.graph.condition));
    if (edge.graph.surface === "screen" || plannedFollowUp || edge.role === "hierarchy" && target?.kind !== "route" &&
        !board.transitions.some((item) => item.to === edge.to && item.graph?.surface === "screen")) publishedEdges.set(edge.graph.id, edge);
  }
  const semanticChildren = new Map<string, string>();
  const preferred = [...publishedEdges.values()].sort((a, b) => Number(Boolean(board.byId.get(b.from)?.preview?.frame)) -
    Number(Boolean(board.byId.get(a.from)?.preview?.frame)));
  for (let pending = preferred; pending.length;) {
    const next: BoardTransition[] = [];
    const destinations = new Set(pending.map(({ to }) => to));
    for (const edge of pending) {
      const from = claimed.has(edge.from) ? edge.from : edge.inferred && !destinations.has(edge.from)
        ? nearestPage(edge.from, targets.get(edge.graph?.from ?? "")?.parentId) : undefined;
      const group = groups.find(({ ids }) => from && ids.includes(from));
      if (!group) { next.push(edge); continue; }
      if (!from || from === edge.to || board.previewNodes.has(edge.to)) continue;
      if (!claimed.has(edge.to)) {
        const previousChild = semanticChildren.get(from);
        const last = previousChild ?? from;
        group.ids.splice(group.ids.indexOf(last) + 1, 0, edge.to);
        semanticChildren.set(from, edge.to);
        claimed.add(edge.to);
      }
      if (board.targetByNode.get(edge.to)?.kind !== "route" && !board.byId.get(edge.to)?.isInitial) {
        semantic.add(edge.to);
        if (!parents.has(edge.to)) parents.set(edge.to, from);
      }
      routed.push(from === edge.from ? edge : { ...edge, from });
    }
    if (next.length === pending.length) break;
    pending = next;
  }

  // 런타임 탐색으로 추가된 라우트는 도착 패턴당 한 인스턴스를 표시한다.
  const visibleScreens = new Set([...claimed].flatMap((id) => board.byId.get(id)?.screen.id ?? []));
  for (const edge of board.transitions) {
    if (!edge.observed || edge.role === "supporting" || edge.transition?.dataEvent !== "route") continue;
    const destination = board.byId.get(edge.to);
    const from = claimed.has(edge.from) ? edge.from : nearestPage(edge.from);
    const group = groups.find(({ ids }) => from && ids.includes(from));
    if (!destination || !group || !from || from === edge.to || board.previewNodes.has(edge.to)) continue;
    if (!claimed.has(edge.to)) {
      if (visibleScreens.has(destination.screen.id)) continue;
      group.ids.push(edge.to);
      visibleScreens.add(destination.screen.id);
      claimed.add(edge.to);
    }
    routed.push(from === edge.from ? edge : { ...edge, id: "data-route:" + edge.id, from,
      label: (board.byId.get(edge.from)?.title ?? "Details") + " · " + edge.label });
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
  for (const frame of board.frames) {
    if (!frame.isInitial) attach(frame.id, { id: frame.id, title: frame.state.dataVariant ? dataStateTitle[frame.state.dataVariant] : frame.title,
      kind: "state", status: frame.state.readiness?.status ?? "captured",
      reason: frame.state.readiness?.reasons.join(" ") });
  }
  return { groups, children, parents, onward, routed, semantic, overviewNodes: claimed };
}

/** 기능 그룹은 분석된 내비게이션 루트에 속한다. 루트 목록이 없는 실행은 저장된 시작 경로가 탭의 기준이 된다. */
function tabOwner(run: AnalysisRun, board: Board, groups: Group[]) {
  const pathOf = (url: string) => new URL(url, run.startUrl).pathname.replace(/\/+$/, "") || "/";
  const roots = (run.navigation?.roots ?? []).map(({ url, label }) => ({ id: pathOf(url), title: label }));
  const start = pathOf(run.startUrl);
  const segment = start.split("/").filter(Boolean).at(-1);
  const fallback = roots.find(({ id }) => id === start) ?? { id: start, title: segment
    ? segment.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()) : "App" };
  const targets = new Map(run.discovery?.targets.map((target) => [target.id, target]));
  const owners = new Map(groups.map((group) => {
    for (const id of group.ids) {
      let target = board.targetByNode.get(id);
      const seen = new Set<string>();
      while (target && !seen.has(target.id)) {
        seen.add(target.id);
        if (target.path) {
          const path = pathOf(target.path);
          const match = roots.filter(({ id }) => id === path || id !== "/" && path.startsWith(id + "/"))
            .sort((a, b) => b.id.length - a.id.length)[0];
          if (match) return [group.id, match] as const;
        }
        target = target.parentId ? targets.get(target.parentId) : undefined;
      }
    }
    return [group.id, fallback] as const;
  }));
  return (id: string) => owners.get(id) ?? fallback;
}

/** 그룹 내부 전이로 화면을 배치하고, 그룹 간 전이는 선택 시 표시할 수 있도록 함께 반환한다. */
export function layoutOverview(board: Board, overview: ReturnType<typeof buildOverview>, feature: string, run: AnalysisRun) {
  const groups = feature ? overview.groups.filter(({ id }) => id === feature) : overview.groups;
  const belongs = new Map(groups.flatMap((group) => group.ids.map((id) => [id, group] as const)));
  const links = new Map<string, BoardTransition>();
  for (const edge of [...board.transitions, ...overview.routed]) {
    if (edge.from === edge.to || !belongs.has(edge.from) || !belongs.has(edge.to) || edge.role === "hierarchy" ||
      !edge.observed && !edge.inferred) continue;
    const key = JSON.stringify([edge.from, edge.to, isSupportingTransition(edge)]);
    const current = links.get(key);
    if (!current || !current.observed && edge.observed) links.set(key, edge);
  }
  // 개요에서 생략된 중간 화면을 지나가는 기존 연결은 양쪽 화면이 같은 기능에 있을 때 유지한다.
  for (const group of groups) for (let index = 1; index < group.ids.length; index++) {
    const from = group.ids[index - 1], to = group.ids[index];
    const key = JSON.stringify([from, to, false]);
    if (links.has(key)) continue;
    const seen = new Set([from]);
    const queue = [from];
    for (const current of queue) {
      for (const edge of overview.onward.get(current) ?? []) {
        if (isSupportingTransition(edge) || seen.has(edge.to)) continue;
        if (edge.to === to) {
          links.set(key, { id: `overview:${from}:${to}`, from, to, label: "Via intermediate steps", observed: false,
            inferred: true, primary: false, role: "primary" });
          break;
        }
        seen.add(edge.to);
        if (!overview.overviewNodes.has(edge.to)) queue.push(edge.to);
      }
      if (links.has(key)) break;
    }
  }
  const connections = [...links.values()];
  const primary = connections.filter((edge) => !isSupportingTransition(edge));
  const candidates = board.candidates.filter(({ id }) => belongs.has(id));
  const byCandidate = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const { sections, tabs, positions } = packTabs(groups.map((group) => arrangeGroup(group,
    primary.filter(({ from, to }) => belongs.get(from) === group && belongs.get(to) === group), frameWidth,
    (id) => boardNodeHeight(board.byId.get(id), byCandidate.get(id)))), tabOwner(run, board, groups));
  return { frames: [...positions.keys()].flatMap((id) => board.byId.get(id) ?? []), candidates,
    sections, tabs, connections, positions, contextualEdges: contextualEdgesFor(sections, connections) };
}
