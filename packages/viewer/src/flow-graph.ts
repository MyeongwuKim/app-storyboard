import { documentUrl, routeLocation } from "@app-storyboard/core/router-location";
import { frameReady, interactionEvidence } from "@app-storyboard/core/exploration-stats";
import { MarkerType, Position } from "@xyflow/react";
import type { Translate } from "./language.js";
import type { Edge, XYPosition } from "@xyflow/react";
import type { AnalysisRun, ObservedTransition, PreviewReport, Screen, Wireframe } from "@app-storyboard/core/result";
import type { GraphTransition } from "@app-storyboard/core/structure";
import { mountedScreenTransitions } from "@app-storyboard/core/transition-mounts";
import { edgeGeometry, orthogonalPath, placeEdgeLabel, segments } from "./board-edge-routing.js";
import type { Box } from "./board-edge-routing.js";
import { arrangeGroup, contextualEdgesFor, stackGroups } from "./board-layout.js";
import { groupFlows, navigationRoots } from "./flow-groups.js";
import type { Group } from "./flow-groups.js";

export type TransitionEndpoint = ObservedTransition["from"];
type State = Screen["instances"][number]["states"][number];
export type BoardTarget = NonNullable<AnalysisRun["discovery"]>["targets"][number];

export type BoardFrame = {
  id: string;
  rootId: string;
  endpoint: TransitionEndpoint;
  screen: Screen;
  state: State;
  path: string;
  aliases?: string[];
  title: string;
  params?: Record<string, string>;
  isInitial: boolean;
  variations: number;
  preview?: PreviewReport;
  previewOnly?: boolean;
  appState?: State;
};

export type BoardCandidate = { id: string; url?: string; label: string; reason: string; discovered?: boolean; target?: BoardTarget; preview?: PreviewReport;
  wireframe?: Wireframe; path?: string; screenId?: string };
export type BoardSection = Group & { x: number; y: number; width: number; height: number };

export type BoardTransition = {
  id: string;
  from: string;
  to: string;
  label: string;
  observed: boolean;
  primary: boolean;
  transition?: ObservedTransition;
  role?: "primary" | "supporting" | "hierarchy";
  inferred?: boolean;
  destinationTitle?: string;
  graph?: GraphTransition;
  /** 배치용 대표 노드와 원본 전환의 실제 출발·도착을 구분한다. */
  actualFrom?: string;
  actualTo?: string;
  evidenceReason?: string;
  alternate?: boolean;
  /** 대표선으로 묶인 동작의 실제 출발·도착과 근거를 보존한다. */
  actions?: BoardTransition[];
};

export type TransitionEdge = Edge<{
  connection: BoardTransition;
  geometry?: NonNullable<ReturnType<typeof edgeGeometry>>;
  emphasis: "normal" | "related" | "muted" | "selected";
  open?: () => void;
}, "storyboard">;

export const frameWidth = 236;
export const wireframeCardHeight = 334;

/** 캔버스 표시 여부만 판단한다. 원래 전이와 코드 흐름에는 분류 결과를 저장하지 않는다. */
export function isSupportingTransition(edge: BoardTransition) {
  return edge.role === "supporting" || edge.role === "hierarchy" || edge.primary || isReturn(edge);
}

/** 탭 이동과 단순 보조 동작을 복귀로 표시하지 않도록 명시된 방향과 버튼 이름을 확인한다. */
export function isReturn({ graph, label }: BoardTransition) {
  return graph?.navigationKind === "return" ||
    /^(?:back|go back|return(?: to)?|close|dismiss|cancel|go home)\b/i.test(label.trim()) ||
    /(?:뒤로\s*가기|뒤로|닫기|이전으로|홈으로(?:\s*가기)?|(?:홈|이전 화면)\s*(?:으로\s*)?(?:돌아가기|복귀))$/u.test(label.trim());
}

export function boardNodeHeight(frame?: BoardFrame, candidate?: BoardCandidate) {
  return frame ? Math.ceil(frameWidth * frame.state.capture.height / frame.state.capture.width) + 128 :
    candidate?.wireframe ? wireframeCardHeight : 190;
}

/** 화면 상태의 참조 키다. 여러 인스턴스가 같은 state ID를 사용해도 충돌하지 않는다. */
export function frameId({ screenId, instanceId, stateId }: TransitionEndpoint) {
  return JSON.stringify([screenId, instanceId, stateId]);
}

/** 준비 조건과 필수 읽기 결과를 함께 확인한다. 준비 정보가 없는 기존 결과도 열 수 있다. */
export function isIncomplete(state: State) {
  return !frameReady(state);
}

/** 기존 화면 계층을 스크린샷 노드로 펼치고, 전이의 이름은 원래 요소나 명시된 동작에서 가져온다. */
export function buildBoard(run: AnalysisRun) {
  const frames = run.screens.flatMap((screen) => screen.instances.flatMap((instance) => {
    const rootId = frameId({ screenId: screen.id, instanceId: instance.id, stateId: instance.initialStateId });
    const initial = instance.states.find((state) => state.id === instance.initialStateId)!;
    return [initial, ...instance.states.filter((state) => state !== initial)].map((state): BoardFrame => {
      const endpoint = { screenId: screen.id, instanceId: instance.id, stateId: state.id };
      const url = routeLocation(new URL(state.url), run.routeInventory);
      const isInitial = state === initial;
      return { id: frameId(endpoint), rootId, endpoint, screen, state, isInitial, variations: instance.states.length - 1,
        path: url.pathname + url.search, params: instance.params, aliases: isInitial ? instance.observedUrls : undefined,
        title: isInitial || (state.label && state.label === state.dataVariant) ? state.heading || screen.title :
          (state.heading && state.heading !== initial.heading ? state.heading : state.label) || screen.title };
    });
  }));

  const byId = new Map(frames.map((frame) => [frame.id, frame]));
  const missing = run.candidates ?? [];
  const candidates: BoardCandidate[] = missing.map(({ url, label, reason, screenId }, index) => ({ id: "candidate-" + index, url, label, reason, screenId }));
  const evidence: Pick<BoardTransition, "from" | "to" | "primary" | "observed">[] = [];
  const sourceParents: typeof evidence = [];
  for (const frame of frames) {
    if (!frame.isInitial) evidence.push({ from: frame.rootId, to: frame.id, primary: false, observed: false });
  }
  for (const [index, candidate] of missing.entries()) {
    for (const link of candidate.links) {
      const from = frameId(link.from);
      if (byId.has(from)) evidence.push({ from, to: candidates[index].id, primary: link.relationship === "primary-navigation", observed: false });
    }
  }
  const planned = run.discovery?.targets ?? [];
  const wireframes = run.discovery?.wireframes && new Map(run.discovery.wireframes.map((item) => [item.targetId, item]));
  const previews = new Map(run.discovery?.previews?.map((report) => [report.targetId, report]));
  const targetsById = new Map(planned.map((target) => [target.id, target]));
  const structure = run.discovery?.structure;
  const graph = new Map(structure?.transitions.map((edge) => [edge.id, edge]));
  const entryPaths = new Map<string, Set<string>>();
  for (const { from, to, role } of graph.values()) {
    const path = targetsById.get(from)?.path;
    if (role !== "primary" || !path) continue;
    const paths = entryPaths.get(to) ?? new Set<string>();
    paths.add(path);
    entryPaths.set(to, paths);
  }
  function entryPath(id: string) {
    const paths = entryPaths.get(id);
    return paths?.size === 1 ? [...paths][0] : null;
  }
  const mounted = mountedScreenTransitions(structure?.transitions ?? [], new Map(planned.map((target) => [target.id, target])));
  const observedDetails = new Map<string, BoardFrame>();
  const entryTargets = new Map(planned.filter((target) => target.kind === "route" && target.endpoint)
    .map((target) => [frameId(target.endpoint!), target.id]));
  const usedDetails = new Set<string>();
  const interactions = interactionEvidence(run);
  const clicks = new Set(interactions.clicks);
  // 자동 클릭 결과에 이미 분석한 상세 컴포넌트의 원본 컨트롤이 추가된 경우에만 코드 그래프를 연결한다.
  for (const transition of clicks) {
    if (transition.dataEvent !== "detail" || transition.transitionId) continue;
    const from = byId.get(frameId(transition.from));
    const to = byId.get(frameId(transition.to));
    if (!from || !to || from.path !== to.path || usedDetails.has(to.id) || isIncomplete(to.state)) continue;
    const entry = entryTargets.get(from.rootId);
    if (!entry) continue;
    const files = new Set(from.state.elements?.flatMap(({ source }) => source?.file ?? []));
    const revealed = new Set(to.state.elements?.flatMap(({ source }) => source && !files.has(source.file)
      ? source.file.split("/").at(-1)?.replace(/\.[^.]+$/, "") ?? [] : []));
    const matches = planned.filter((target) => {
      if (target.parentId !== entry || target.kind !== "overlay" || target.endpoint || !structure?.screens[target.id] ||
          structure.screens[target.id].duplicateOf) return false;
      const component = target.evidence.map(({ quote }) => /^\s*<([A-Z]\w*)\b/.exec(quote)?.[1]).find(Boolean) ??
        (/^[A-Z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*$/.test(target.title) ? target.title : undefined);
      return component && (revealed.has(component) || [...revealed]
        .filter((file) => file.startsWith(component) && /^[A-Z]/.test(file.slice(component.length))).length >= 2);
    });
    if (matches.length !== 1 || observedDetails.has(matches[0].id)) continue;
    observedDetails.set(matches[0].id, to);
    usedDetails.add(to.id);
  }
  const plannedNodes = new Map<string, string>();
  const targetByNode = new Map<string, BoardTarget>();
  const previewNodes = new Set<string>();
  function associate(id: string, target: BoardTarget) {
    plannedNodes.set(target.id, id);
    const previous = targetByNode.get(id);
    if (!previous || previous.status !== "captured" && target.status === "captured") targetByNode.set(id, target);
    if (structure?.screens[target.id]?.preview) previewNodes.add(id);
  }
  for (const item of planned) {
    if (structure?.screens[item.id]?.duplicateOf) continue;
    if (wireframes) {
      const wireframe = wireframes.get(item.id);
      if (!wireframe) continue;
      const id = "discovery:" + item.id;
      let path = item.path ?? entryPath(item.id);
      const seen = new Set([item.id]);
      for (let parent = item.parentId; !path && parent && !seen.has(parent); parent = targetsById.get(parent)?.parentId ?? null) {
        path = targetsById.get(parent)?.path ?? entryPath(parent);
        seen.add(parent);
      }
      associate(id, item);
      candidates.push({ id, label: item.title, reason: "", discovered: true, target: item, wireframe, path: path ?? undefined });
      continue;
    }
    const report = previews.get(item.id);
    const observedDetail = observedDetails.get(item.id);
    const appFrame = (item.endpoint && byId.get(frameId(item.endpoint))) ?? observedDetail;
    if (appFrame && (item.status === "captured" || !report?.frame)) {
      associate(appFrame.id, item);
      appFrame.preview ??= report;
      if (observedDetail && !appFrame.state.heading) appFrame.title = item.title;
    } else if (report?.status === "rendered" && report.frame) {
      const screenId = "preview:" + item.id;
      const endpoint = { screenId, instanceId: screenId, stateId: report.frame.id };
      const id = frameId(endpoint);
      let pathname = item.path;
      const seen = new Set<string>([item.id]);
      for (let parent = item.parentId; !pathname && parent && !seen.has(parent); parent = targetsById.get(parent)?.parentId ?? null) {
        pathname = targetsById.get(parent)?.path ?? entryPath(parent);
        seen.add(parent);
      }
      pathname ??= entryPath(item.id);
      const url = new URL(pathname ?? "/", run.startUrl);
      const screen: Screen = { id: screenId, title: item.title, pathname: url.pathname,
        instances: [{ id: screenId, url: url.href, initialStateId: report.frame.id, states: [report.frame] }] };
      const frame: BoardFrame = { id, rootId: id, endpoint, screen, state: report.frame, path: url.pathname + url.search,
        title: item.title, isInitial: item.kind === "route", variations: 0, preview: report, previewOnly: true, appState: appFrame ? appFrame.state : undefined };
      frames.push(frame);
      byId.set(id, frame);
      associate(id, item);
    } else if (item.kind !== "component" || report) {
      const id = "discovery:" + item.id;
      associate(id, item);
      candidates.push({ id, url: item.path ? new URL(item.path, run.startUrl).href : undefined,
        label: item.title, reason: item.reason ?? "Awaiting a verified capture.", discovered: true, target: item, preview: report });
    }
  }
  for (const edge of structure?.transitions ?? []) {
    if (edge.surface !== "screen") continue;
    const destination = byId.get(plannedNodes.get(edge.to) ?? "");
    const target = destination && targetByNode.get(destination.id);
    if (destination && target && !destination.isInitial) {
      const initial = byId.get(destination.rootId);
      if (!destination.state.heading || destination.state.heading === initial?.state.heading) {
        const title = target.evidence?.map(({ quote }) => /^\s*(?:title|aria-label)\s*=\s*["']([^"']+)["']/.exec(quote)?.[1]).find(Boolean);
        destination.title = title ?? target.title;
      }
    }
  }
  // 제목이 부모와 같은 모달은 실제 표시된 대화상자와 소스의 제목 리터럴을 교차 확인한다.
  for (const frame of frames) {
    if (frame.isInitial || frame.state.heading !== byId.get(frame.rootId)?.state.heading) continue;
    const dialogs = frame.state.elements?.filter(({ source }) => /role\s*=\s*["'](?:alert)?dialog["']/.test(source?.snippet ?? "")) ?? [];
    const titles = [...new Set(planned.flatMap(({ evidence }) => (evidence ?? []).flatMap(({ quote }) => {
      const value = /(?:^|\s)title\s*=\s*["']([^"']+)["']/.exec(quote)?.[1];
      return value && dialogs.some(({ name }) => name.startsWith(value)) ? [value] : [];
    })))];
    if (titles.length === 1) frame.title = titles[0];
  }
  for (const item of planned) {
    const canonical = structure?.screens[item.id]?.duplicateOf;
    const id = canonical && plannedNodes.get(canonical);
    if (id) plannedNodes.set(item.id, id);
  }
  for (const item of planned) {
    const from = item.parentId && plannedNodes.get(item.parentId);
    const to = plannedNodes.get(item.id);
    if (from && to && from !== to) sourceParents.push({ from, to, primary: false, observed: false });
    const frame = to && byId.get(to);
    if (frame && frame.previewOnly && from && from !== frame.id) frame.rootId = byId.get(from)?.rootId ?? from;
  }
  const plannedEdges = (structure?.transitions ?? []).flatMap((entry): BoardTransition[] => {
    const from = plannedNodes.get(entry.from);
    const to = plannedNodes.get(entry.to);
    return from && to && from !== to ? [{ ...entry, id: "source:" + entry.id, from, to, inferred: true, destinationTitle: targetByNode.get(to)?.title,
      observed: false, primary: false, graph: entry }] : [];
  });
  const supporting = new Set(plannedEdges.filter(({ role }) => role === "supporting").map(({ from, to }) => JSON.stringify([from, to])));
  const { entries: rootEntries, restoredTabs, routeSections } = navigationRoots(run);
  const roots = new Set(rootEntries.map(({ url }) => routeLocation(new URL(url)).pathname));
  const stateEntries = new Map<string, string>();
  const observedTransitions = run.transitions.flatMap((transition, index): BoardTransition[] => {
    if (transition.trigger !== "direct-url" && !clicks.has(transition)) return [];
    const from = byId.get(frameId(transition.from));
    const to = byId.get(frameId(transition.to));
    if (!from || !to) return [];
    const elements = from.state.elements?.filter((item) => transition.elementId
      ? item.id === transition.elementId : transition.href && item.href === transition.href) ?? [];
    const element = elements.find((item) => !item.navigation) ?? elements[0];
    const primary = transition.relationship === "primary-navigation" || element?.navigation === "primary";
    const recorded = transition.transitionId ? graph.get(transition.transitionId) : undefined;
    const relation = recorded && !recorded.surface ? mounted.get(JSON.stringify([recorded.from, recorded.to])) ?? recorded : recorded;
    evidence.push({ from: from.id, to: to.id, primary, observed: transition.trigger !== "direct-url" });
    // 소스 계획이 없으면 각 상태를 처음 연 클릭을 진입 경로로 삼고 복귀·반복 동작은 보조선으로 남긴다.
    const firstEntry = !structure && transition.trigger !== "direct-url" && from.rootId === to.rootId &&
      from.id !== to.id && !to.isInitial && !stateEntries.has(to.id);
    if (firstEntry) stateEntries.set(to.id, from.id);
    const supportingAction = transition.dataEvent === "state" && !firstEntry || primary || from.path !== to.path && roots.has(from.path) && roots.has(to.path) ||
      !from.isInitial && to.isInitial && from.rootId === to.rootId || supporting.has(JSON.stringify([from.id, to.id])) ||
      sourceParents.some((edge) => edge.from === to.id && edge.to === from.id);
    return [{ id: "transition-" + index, from: from.id, to: to.id,
      label: transition.label && element?.name && /^[\p{ASCII}]+$/u.test(transition.label) && /[^\p{ASCII}]/u.test(element.name) ?
        element.name : transition.label || element?.name || (transition.trigger === "direct-url" ? "Direct URL visit" : "Click"),
      observed: transition.trigger !== "direct-url", primary, transition, graph: relation, destinationTitle: to.title,
      role: relation?.surface === "screen" ? "primary" : supportingAction ? "supporting" : "primary" }];
  });
  // 탭별 실행에서도 화면에 실제로 나타난 내비게이션 링크는 탭을 합쳐 볼 때 연결할 수 있다.
  const sourceTabs = new Map(structure?.navigation?.map((entry) => [entry.path, entry]));
  const tabFrames = new Map(frames.filter((frame) => frame.isInitial && sourceTabs.has(frame.path))
    .map((frame) => [frame.path, frame] as const));
  const tabLinks: BoardTransition[] = [];
  for (const [path, frame] of tabFrames) for (const element of frame.state.elements ?? []) {
    if (element.navigation !== "primary" || !element.href) continue;
    const destination = routeLocation(new URL(element.href));
    const tab = tabFrames.get(destination.pathname);
    const binding = sourceTabs.get(destination.pathname);
    const from = targetByNode.get(frame.id), to = tab && targetByNode.get(tab.id);
    if (!tab || !binding || !from || !to || destination.pathname === path ||
        documentUrl(new URL(element.href), run.routeInventory).href !== documentUrl(new URL(tab.state.url), run.routeInventory).href ||
        destination.origin !== new URL(frame.state.url).origin || observedTransitions.some((edge) => edge.from === frame.id && edge.to === tab.id)) continue;
    const id = JSON.stringify(["tab", from.id, to.id]);
    const { file, line, quote } = binding.evidence;
    tabLinks.push({ id, from: frame.id, to: tab.id, label: binding.label, destinationTitle: tab.title, role: "primary",
      primary: false, observed: false, inferred: true, graph: { id, from: from.id, to: to.id, role: "primary",
        label: binding.label, provenance: "source", source: { file, line, column: 1, snippet: quote } } });
  }
  // 경로가 같아도 조회 조건이 다르면 다른 화면이다. 같은 문서에 초기 화면이 여럿이면 임의로 고르지 않는다.
  const destinations = new Map<string, BoardFrame | null>();
  for (const frame of frames) {
    if (!frame.isInitial || frame.previewOnly) continue;
    const address = documentUrl(new URL(frame.state.url), run.routeInventory).href;
    destinations.set(address, destinations.has(address) ? null : frame);
  }
  const expectedEdges: BoardTransition[] = [];
  for (const event of interactions.rows) {
    if (event.outcome || event.status === "verified" || !event.expectedUrl) continue;
    const from = byId.get(frameId(event.from));
    const address = new URL(event.expectedUrl);
    if (!from || address.origin !== new URL(from.state.url).origin) continue;
    const to = destinations.get(documentUrl(address, run.routeInventory).href);
    if (!to || to.id === from.id || seenExpected(from.id, to.id)) continue;
    const element = from.state.elements?.find(({ id }) => id === event.elementId);
    if (!element?.source && !element?.handler && !element?.href) continue;
    expectedEdges.push({ id: "expected:" + event.id, from: from.id, to: to.id, label: event.name,
      observed: false, primary: element.navigation === "primary", inferred: true, role: "primary", evidenceReason: event.reason });
  }
  function seenExpected(from: string, to: string) {
    return [...observedTransitions, ...plannedEdges, ...tabLinks, ...expectedEdges].some((edge) => edge.from === from && edge.to === to);
  }
  const transitions = [...observedTransitions, ...plannedEdges, ...tabLinks, ...expectedEdges];
  const orderedFlow = plannedEdges.filter(({ role }) => role === "primary");
  const hierarchy = plannedEdges.filter(({ role }) => role === "hierarchy");
  const runtimeGroups = groupFlows(run, frames, candidates, evidence, sourceParents, rootEntries);
  const featureViews = (structure?.features ?? []).flatMap(({ id, name, targets }) => {
    const ids = [...new Set(targets.flatMap((target) => plannedNodes.get(target) ?? []))]
      .filter((item) => !previewNodes.has(item));
    if (!ids.length) return [];
    const firstRoute = ids.find((id) => targetByNode.get(id)?.kind === "route");
    return [{ id, title: name, ids, kind: "root" as const, root: firstRoute ?? ids[0] }];
  });
  const featureClaims = new Set<string>();
  const featureGroups = featureViews.flatMap((group) => {
    const ids = group.ids.filter((id) => !featureClaims.has(id));
    ids.forEach((id) => featureClaims.add(id));
    return ids.length ? [{ ...group, ids, root: ids.includes(group.root) ? group.root : ids[0] }] : [];
  });
  const groups = [...featureGroups, ...runtimeGroups.map((group) => ({ ...group,
    root: group.root && !featureClaims.has(group.root) ? group.root : undefined,
    ids: group.ids.filter((id) => !featureClaims.has(id)) })).filter(({ ids }) => ids.length)];
  const coreCandidates = new Set(orderedFlow.flatMap(({ from, to }) => [from, to]));
  if (structure) for (const [id, target] of targetByNode) if (target.kind === "route") coreCandidates.add(id);
  // 미완료 캡처 중 내비게이션 루트와 검증된 상태가 있는 화면의 대표 프레임은 흐름의 시작점으로 유지한다.
  const anchors = new Set([...groups.map(({ root }) => root), ...frames.filter(({ state }) => !isIncomplete(state)).map(({ rootId }) => rootId)]);
  const unverifiedFrameIds = new Set(frames.filter(({ id, state }) => !anchors.has(id) && isIncomplete(state)).map(({ id }) => id));
  // 초기 프레임과 같은 인스턴스라는 정보보다 단계별로 확인한 클릭의 출발점을 우선한다.
  const placement = evidence.filter(edge => edge.observed || edge.from !== byId.get(edge.to)?.rootId || !stateEntries.has(edge.to))
    .sort((a, b) => Number(b.observed) - Number(a.observed));
  const variants = new Map(frames.filter(frame => !frame.isInitial && frame.state.dataVariant &&
    !stateEntries.has(frame.id) && frame.path === byId.get(frame.rootId)?.path).map(frame => [frame.id, frame.rootId]));
  return { frames, byId, candidates, transitions, evidence: structure ? [...orderedFlow, ...hierarchy, ...evidence] : [...placement, ...sourceParents],
    groups, featureViews, unverifiedFrameIds, coreCandidates, previewNodes, targetByNode, plannedNodes, rootEntries, restoredTabs, routeSections, variants };
}

/** 접힌 상태의 전이는 대표 화면에 붙인다. 미검증 후보와 캡처의 표시 여부를 레이아웃에 반영한다. */
export function layoutBoard(board: ReturnType<typeof buildBoard>, collapsed: ReadonlySet<string>, showDirect: boolean,
  showUnverified = false, showSupporting = false, feature = "") {
  const selectedGroup = board.featureViews.find(({ id }) => id === feature);
  const inScope = (id: string) => (!selectedGroup || selectedGroup.ids.includes(id)) && (showUnverified || !board.previewNodes.has(id));
  const frames = board.frames.filter((frame) => inScope(frame.id) && (showUnverified || !board.unverifiedFrameIds.has(frame.id) || board.coreCandidates.has(frame.id)) &&
    (frame.isInitial || !collapsed.has(frame.rootId)));
  const candidates = board.candidates.filter((candidate) => inScope(candidate.id) &&
    (showUnverified || !candidate.discovered || board.coreCandidates.has(candidate.id) || Boolean(selectedGroup)));
  const visibleIds = new Set([...frames, ...candidates].map(({ id }) => id));
  const visible = (id: string) => {
    const frame = board.byId.get(id);
    return frame && collapsed.has(frame.rootId) ? frame.rootId : id;
  };
  const connections = new Map<string, BoardTransition>();
  const observedEndpoints = new Set(board.transitions.filter((edge) => edge.observed && (showSupporting || !isSupportingTransition(edge)))
    .map(({ from, to }) => JSON.stringify([visible(from), visible(to)])));
  for (const entry of board.transitions) {
    const from = visible(entry.from);
    const to = visible(entry.to);
    if (from === to || !visibleIds.has(from) || !visibleIds.has(to) || isSupportingTransition(entry) && !showSupporting ||
      !entry.observed && (!entry.inferred && !showDirect || observedEndpoints.has(JSON.stringify([from, to])))) continue;
    const key = JSON.stringify([from, to, entry.label, entry.observed]);
    const previous = connections.get(key);
    if (previous) previous.actions!.push(entry);
    else connections.set(key, { ...entry, from, to, actions: [entry], actualFrom: entry.actualFrom ?? entry.from, actualTo: entry.actualTo ?? entry.to });
  }

  const pair = ({ from, to }: Pick<BoardTransition, "from" | "to">) => JSON.stringify([from, to]);
  const forwardPairs = new Set(board.transitions.filter((edge) => !isSupportingTransition(edge)).map(pair));
  const supportingPairs = new Set(board.transitions.filter(isSupportingTransition).map(pair).filter((key) => !forwardPairs.has(key)));
  const placementLinks = board.evidence.flatMap((entry) => {
    const { from, to, primary } = entry;
    if (primary || supportingPairs.has(pair(entry))) return [];
    const start = board.byId.has(from) ? visible(from) : from;
    const end = board.byId.has(to) ? visible(to) : to;
    return start === end ? [] : [{ from: start, to: end }];
  });
  if (board.routeSections) {
    // 수집한 경로의 부모는 배치에만 사용한다. 중복된 경로나 실제 진입이 있는 화면에는 적용하지 않는다.
    const parent = new Map<string, string | null>();
    const incoming = new Set(placementLinks.map(entry => entry.to));
    for (const frame of frames) {
      if (!frame.isInitial || frame.path.includes("?")) continue;
      const path = frame.path.replace(/\/+$/, "");
      if (path) parent.set(path, parent.has(path) ? null : frame.id);
    }
    for (const frame of frames) {
      if (!frame.isInitial || incoming.has(frame.id)) continue;
      const path = frame.path.split("?")[0].replace(/\/+$/, "");
      for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
        const from = parent.get(path.slice(0, end));
        if (from) {
          placementLinks.push({ from, to: frame.id });
          break;
        }
      }
    }
  }
  const candidateById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const groups = (selectedGroup ? [selectedGroup] : board.groups).flatMap((group) => {
    const ids = group.ids.filter((id) => visibleIds.has(id));
    if (!ids.length) return [];
    const allowed = new Set(ids);
    return arrangeGroup({ ...group, ids }, placementLinks.filter(({ from, to }) => allowed.has(from) && allowed.has(to)),
      frameWidth, (id) => boardNodeHeight(board.byId.get(id), candidateById.get(id)), board.variants);
  });
  const { sections, positions } = stackGroups(groups);
  const displayed = [...connections.values()];
  return { frames, candidates, sections, tabs: [], connections: displayed, positions, contextualEdges: contextualEdgesFor(sections, displayed) };
}

type CanvasLayout = {
  connections: BoardTransition[];
  positions: ReadonlyMap<string, XYPosition>;
  sections: BoardSection[];
  frames: BoardFrame[];
  candidates: BoardCandidate[];
  contextualEdges: ReadonlySet<string>;
};

/** 첫 섹션은 실제 동작으로 이어진 흐름을 우선하고, 동작이 없으면 준비된 시작 화면을 사용한다. */
export function initialSection({ sections, connections, frames, contextualEdges }: CanvasLayout) {
  const sources = new Set(connections.filter(edge => edge.observed && !contextualEdges.has(edge.id) && !isSupportingTransition(edge))
    .map(edge => edge.from));
  const ready = new Set(frames.filter(frame => !isIncomplete(frame.state)).map(frame => frame.id));
  return sections.find(section => section.root && sources.has(section.root)) ??
    sections.find(section => section.ids.some(id => sources.has(id))) ??
    sections.find(section => section.root && ready.has(section.root)) ?? sections[0];
}

/** 화면 테두리를 피해서 그룹 내부 전이와 선택된 화면의 그룹 간 전이만 그린다. */
export function routeCanvasEdges(layout: CanvasLayout, showSupporting: boolean, active?: string) {
  const { frames, candidates, sections, positions, connections, contextualEdges } = layout;
  const frameById = new Map(frames.map((frame) => [frame.id, frame]));
  const candidateById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const sectionFor = new Map(sections.flatMap((section) => section.ids.map((id) => [id, section] as const)));
  const clearance = 18;
  const boxes = Array.from(positions, ([id, { x, y }]): Box => ({ left: x - clearance, top: y - 22,
    right: x + frameWidth + clearance, bottom: y + boardNodeHeight(frameById.get(id), candidateById.get(id)) + 22 }));
  const used: ReturnType<typeof segments> = [];
  const ordered = connections.filter((edge) =>
    (showSupporting || !isSupportingTransition(edge)) && (!contextualEdges.has(edge.id) || active === edge.from || active === edge.to)
  ).sort((a, b) =>
    Number(contextualEdges.has(a.id)) - Number(contextualEdges.has(b.id)) ||
    Number(isSupportingTransition(a)) - Number(isSupportingTransition(b)) || Number(b.observed) - Number(a.observed));

  const routes = ordered.flatMap((connection) => {
    const { from, to } = connection;
    const start = positions.get(from)!;
    const end = positions.get(to)!;
    const right = start.x <= end.x;
    const targetLeft = right && start.x < end.x;
    const portY = (id: string, tall: boolean) => candidateById.has(id) ? 62 : tall ? 125 : 90;
    const source = { x: start.x + (right ? frameWidth : 0), y: start.y + portY(from, !right) };
    const target = { x: end.x + (targetLeft ? 0 : frameWidth), y: end.y + portY(to, !targetLeft) };
    const exit = { x: source.x + (right ? clearance : -clearance), y: source.y };
    const entry = { x: target.x + (targetLeft ? -clearance : clearance), y: target.y };
    const origin = sectionFor.get(from), destination = sectionFor.get(to);
    const otherGroups = sections.filter((section) => section !== origin && section !== destination)
      .map(({ x, y, width, height }) => ({ left: x - 8, top: y - 8, right: x + width + 8, bottom: y + height + 8 }));
    const path = orthogonalPath(exit, entry, [...boxes, ...otherGroups], used);
    if (!path) return [];
    const geometry = edgeGeometry([source, ...path, target], boxes);
    if (!geometry) return [];
    // 필터가 켜질 때만 나타나는 경로는 기본 배치의 우선순위에 영향을 주지 않는다.
    if (!contextualEdges.has(connection.id) && !isSupportingTransition(connection)) used.push(...segments(path));
    return [{ connection, geometry, right, targetLeft }];
  });
  const taken: Box[] = [];
  const cards = boxes.map(({ left, top, right, bottom }) =>
    ({ left: left + clearance, top: top + 22, right: right - clearance, bottom: bottom - 22 }));
  const lines = routes.map(({ geometry }) => segments(geometry.points));
  return routes.map((route, index) => {
    const { geometry, connection } = route;
    const label = geometry.label && placeEdgeLabel(geometry.points, geometry.label, connection.label, cards, taken,
      lines.flatMap((path, other) => other === index ? [] : path), connection.observed);
    return { ...route, geometry: { ...geometry, label } };
  });
}

/** 선택에 따라 경로의 강조와 표시 범위를 바꾼다. 배치한 좌표는 그대로 사용한다. */
export function makeEdges(routes: ReturnType<typeof routeCanvasEdges>, active?: string, selected?: string, t: Translate = en => en): TransitionEdge[] {
  return routes.map(({ connection, geometry, right, targetLeft }): TransitionEdge => {
    const { id, from, to, label, observed } = connection;
    const related = active === from || active === to;
    const emphasis = selected === id ? "selected" : related ? "related" : active ? "muted" : "normal";
    const provenance = connection.graph?.provenance;
    const uiState = observed && connection.transition?.from.screenId === connection.transition?.to?.screenId;
    const color = observed && isReturn(connection) ? "#a04421" : related || emphasis === "selected" ? "#5648bc" : observed ? uiState ? "#387a91" : "#5648bc" : provenance === "source" ? "#626990" : "#73738d";
    return {
      id, type: "storyboard", source: from, target: to,
      sourceHandle: right ? Position.Right + "-out" : Position.Left + "-out",
      targetHandle: targetLeft ? Position.Left + "-in" : Position.Right + "-in",
      markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color },
      ariaLabel: observed ? label : (provenance === "source" ? t("Source link · ", "소스 연결 · ") : provenance === "inferred" ? t("Inferred transition · ", "추론한 전환 · ") :
        connection.inferred ? t("Source plan · ", "소스 분석 계획 · ") : t("URL discovery · ", "URL 탐색 · ")) + label,
      ariaRole: "button",
      zIndex: related || emphasis === "selected" ? 1 : 0,
      style: { stroke: color, strokeWidth: emphasis === "selected" ? 3.2 : related ? 2.5 : 1.65,
        opacity: emphasis === "muted" ? 0.16 : 1, strokeDasharray: !observed ? "6 5" : isSupportingTransition(connection) || connection.alternate ? "2 5" : undefined },
      data: { connection, geometry, emphasis },
    };
  });
}
