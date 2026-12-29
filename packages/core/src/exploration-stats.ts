import { privateAddress, sourceFingerprint } from "./observation.js";
import { matchRoutes } from "react-router";
import { documentUrl, routeLocation } from "./router-location.js";
import type { AnalysisRun } from "./result.js";

type Endpoint = AnalysisRun["transitions"][number]["from"];
type Transition = AnalysisRun["transitions"][number];
const key = (endpoint: Endpoint) => JSON.stringify([endpoint.screenId, endpoint.instanceId, endpoint.stateId]);
const location = (source?: { file: string; line: number; column: number }) =>
  source && [source.file, source.line, source.column];

type EventRow = NonNullable<NonNullable<AnalysisRun["exploration"]>["events"]>[number];
type InteractionRow = EventRow & { unconfirmed?: boolean };
const controlKey = (from: Endpoint, id?: string) => JSON.stringify([key(from), id]);

/** 검증 근거가 빠진 이전 기록도 검토 목록에 남긴다. 저장된 원본은 변경하지 않는다. */
export function interactionRows(run: AnalysisRun): InteractionRow[] {
  return interactionEvidence(run).rows;
}

/** 정책상 제외된 동작과 중복은 재시도할 수 있는 동작과 분리한다. */
export function eligibleEvent(event: EventRow) {
  return event.status === "verified" && event.cause === "duplicate" || !event.cause || !["duplicate", "scope", "safety", "unsupported"].includes(event.cause);
}

/** 집계와 보드 모두 서로 다른 준비된 화면을 연결한 클릭만 인정한다. 프레임이 없는 이전 요약은 전환 기록을 유지한다. */
export function interactionEvidence(run: AnalysisRun): {
  states: Map<string, Frame>; clicks: Transition[]; rows: InteractionRow[];
} {
  const states = new Map(run.screens.flatMap(s => s.instances.flatMap(i => i.states.map(state =>
    [key({screenId: s.id, instanceId: i.id, stateId: state.id}), state] as const))));
  const clicks = run.transitions.filter(t => {
    if (t.trigger === "direct-url" || key(t.from) === key(t.to)) return false;
    if (!states.size) return true;
    const from = states.get(key(t.from)), to = states.get(key(t.to));
    if (!from || !to || !frameReady(from) || !frameReady(to)) return false;
    const origin = URL.parse(from.url)?.origin;
    if (!origin || origin === "null" || origin !== URL.parse(to.url)?.origin) return false;
    // 요소 목록 자체를 생략한 이전 기록과, 목록에 해당 조작이 없는 기록을 구분한다.
    return !t.elementId || !from.elements || from.elements.some(el => el.id === t.elementId);
  });
  // 직접 방문이나 다른 항목의 클릭은 이 출발 상태·요소·도착 상태의 전환 증거로 쓸 수 없다.
  const proofs = new Set(clicks.flatMap(t => t.elementId
    ? [JSON.stringify([controlKey(t.from, t.elementId), key(t.to)])] : []));
  // 이미지 없는 도착 관측은 실제 출발 요소, 실행 경로, 준비된 상태 변화가 모두 있어야 한다.
  // 기존 캡처 그래프에는 이미지 없는 가짜 도착 노드를 만들지 않는다.
  function withObservation(row: EventRow): EventRow {
    if (!row.outcome) return row;
    const { outcome, ...without } = row;
    const state = states.get(key(row.from));
    const start = state && URL.parse(state.url);
    const end = URL.parse(outcome.url);
    if (!state || !frameReady(state) || !start || !end || start.origin === "null" || start.origin !== end.origin ||
        privateAddress(end) || state.fingerprint !== undefined && sourceFingerprint(state.fingerprint) !== row.traversal?.fingerprint ||
        row.to || row.cause !== "budget" || !["blocked", "deferred"].includes(row.status) ||
        !state.elements?.some(e => e.id === row.elementId) || row.traversal?.action.id !== row.elementId ||
        row.traversal.action.inputAction || !row.traversal.fingerprint || !outcome.fingerprint ||
        outcome.readiness.status !== "ready" || outcome.network.missingRequired.length || outcome.network.renderFailures?.length ||
        (documentUrl(start,run.routeInventory).href === documentUrl(end,run.routeInventory).href &&
          row.traversal.fingerprint === outcome.fingerprint)) return without;
    return row;
  }
  const rows = (run.exploration?.events ?? []).map(withObservation).map((row): InteractionRow => {
    if (row.status !== "verified" || row.to && proofs.has(JSON.stringify([controlKey(row.from, row.elementId), key(row.to)]))) return row;
    return { ...row, status: "discovered", cause: "selector", to: undefined, unconfirmed: true,
      reason: row.expectedUrl ? "No click on this link was verified." : "The recorded click has no matching transition." };
  });
  return { states, rows, clicks };
}

/** 동일 JSX의 반복 노출을 묶되, 각 출발 상태의 클릭과 도착 화면을 따로 대조해 부분 검증을 유지한다. */
function groupedControls(states: Map<string, Frame>, rows: EventRow[]) {
  const groups = new Map<string, { done: number; total: number }>();
  for (const row of rows) {
    const state = states.get(key(row.from));
    const element = state?.elements?.find(el => el.id === row.elementId);
    const sharedTab = element?.navigation === "primary" && element.href;
    const group = element?.source ? JSON.stringify([location(element.source), location(element.handler), row.name,
      element.href, row.expectedUrl, row.expectedTarget, sharedTab ? "navigation" :
        [row.from.screenId, state?.overlay, state?.dataVariant, row.traversal?.action.branch]]) : controlKey(row.from, row.elementId);
    const progress = groups.get(group) ?? { done: 0, total: 0 };
    progress.total++;
    if (row.status === "verified") progress.done++;
    groups.set(group, progress);
  }
  const counts = [...groups.values()];
  return { done: counts.filter(group => group.done === group.total).length,
    partial: counts.filter(group => group.done > 0 && group.done < group.total).length, total: groups.size };
}

const emptyExposures = () => ({ total: 0, verified: 0, unconfirmed: 0, blocked: 0, discovered: 0, deferred: 0, unchanged: 0, failed: 0 });

/** 같은 출발 상태의 같은 요소만 한 번 센다. 대표 항목 대신 생략된 다른 행은 미검증 노출이다. */
function exposureRows(rows: InteractionRow[]) {
  const unique = new Map<string, InteractionRow>();
  const priority = { verified: 5, unchanged: 4, failed: 3, blocked: 2, deferred: 1, discovered: 0 };
  const rank = (row: InteractionRow) => row.status === "blocked" && row.cause === "duplicate" ? -1 : priority[row.status];
  for (const row of rows) {
    if (row.outcome) continue;
    if (!eligibleEvent(row) && !(row.status === "blocked" && row.cause === "duplicate")) continue;
    const id = controlKey(row.from, row.elementId);
    const prior = unique.get(id);
    if (!prior || rank(row) > rank(prior)) unique.set(id, row);
  }
  return [...unique.values()];
}

/**
 * 뷰어에서 반복 목록의 규모를 설명한다. 소스별 합계는 같은 동작의 증명이 아니므로
 * 개별 노출의 검증 결과를 유지하고 경로·라벨은 CLI 집계에 포함하지 않는다.
 */
export function interactionSources(run: AnalysisRun) {
  const { states, rows } = interactionEvidence(run);
  const exposures = emptyExposures();
  let withoutSource = 0;
  let skippedRepeats = 0;
  const sources = new Map<string, {
    source: string; handler?: string; from: Endpoint; labels: Set<string>; variants: Set<string>;
    destinations: Set<string>; exposures: ReturnType<typeof emptyExposures>;
  }>();
  for (const row of exposureRows(rows)) {
    const state = states.get(key(row.from));
    const element = state?.elements?.find(el => el.id === row.elementId);
    const status = row.unconfirmed ? "unconfirmed" : row.status;
    if (row.status === "blocked" && row.cause === "duplicate") skippedRepeats++;
    exposures.total++;
    exposures[status]++;
    if (!element?.source) {
      withoutSource++;
      continue;
    }
    // 반복된 하단 탭은 출발 화면이 달라도 명시된 목적지마다 따로 센다.
    const source = location(element.source)!;
    const handler = location(element.handler);
    const primary = element.navigation === "primary";
    const id = JSON.stringify([source, handler, element.href, row.expectedUrl, row.expectedTarget, primary && row.name]);
    const group = sources.get(id) ?? {
      source: source.join(":"), handler: handler?.join(":"), from: row.from,
      labels: new Set<string>(), variants: new Set<string>(), destinations: new Set<string>(), exposures: emptyExposures(),
    };
    const owner = state?.renderedComponents?.nodes.find(node => node.controls.includes(row.elementId));
    // 저장되지 않는 props 값은 추정하지 않는다. 확인 가능한 구조와 분기만 구분한다.
    const props = owner?.props.map(p => [p.name, p.kind, p.sharedWith]).sort();
    group.variants.add(JSON.stringify([row.name, owner?.name, props, primary ? undefined : row.from.screenId,
      state?.overlay, state?.dataVariant, row.traversal?.action.branch, row.traversal?.action.inputAction]));
    group.labels.add(row.name);
    if (row.status === "verified" && row.to) group.destinations.add(key(row.to));
    group.exposures.total++;
    group.exposures[status]++;
    sources.set(id, group);
  }
  const groups = [...sources.values()].map(({ labels, variants, destinations, ...group }) => ({
    ...group, name: labels.size === 1 ? labels.values().next().value : undefined, labels: labels.size,
    variants: variants.size, destinations: destinations.size,
  })).sort((a, b) => b.exposures.total - a.exposures.total);
  const done = groups.filter(g => g.exposures.verified === g.exposures.total).length;
  const partial = groups.filter(g => g.exposures.verified > 0).length - done;
  return { groups, total: groups.length, done, partial, exposures, withoutSource, skippedRepeats };
}

/** 빈 목록 외의 데이터가 확인되지 않은 화면 수다. 빈 상태 자체의 렌더링은 인정한다. */
export function emptyDataScreens(run: AnalysisRun) {
  // 비교 대상은 검증을 마친 조회끼리만 대조한다. 배경 조회나 실패한 프레임은 다른 상태의 근거가 아니다.
  const checked = new Set<string>();
  const empty = new Set<string>();
  const populated = new Set<string>();
  for (const { endpoint, status, path, operationName, variant } of run.collectionChecks ?? []) {
    if (!endpoint) continue;
    checked.add(endpoint.screenId);
    if (status !== "verified") continue;
    const id = JSON.stringify([path, operationName]);
    if (variant === "empty") empty.add(id);
    if (variant === "populated") populated.add(id);
  }
  const emptyOnly = [...empty].filter(id => !populated.has(id)).length;
  return emptyOnly + run.screens.filter(({ id, instances }) => {
    if (checked.has(id)) return false;
    const frames = instances.flatMap(({ states }) => states);
    const has = (variant: "empty" | "populated") => frames.some(({ dataVariant, network }) =>
      dataVariant === variant || network?.responses?.some(({ collection }) => collection === variant));
    return has("empty") && !has("populated");
  }).length;
}

/** 데이터 인스턴스가 아닌 소스 컨트롤과 의미 있는 도착 화면으로 탐색 커버리지를 집계한다.
 * 해결되지 않은 조건은 실제 검증된 결과로 집계하지 않으며 원본 이벤트와 전환은 수정하지 않는다.
 */
export function explorationStats(run: AnalysisRun) {
  const frames = new Map(run.screens.flatMap((screen) => screen.instances.flatMap((instance) =>
    instance.states.map((state) => [key({ screenId: screen.id, instanceId: instance.id, stateId: state.id }), {
      screen, state, initial: instance.initialStateId === state.id,
    }] as const))));
  const surface = (endpoint: Endpoint) => {
    const frame = frames.get(key(endpoint));
    return frame ? [frame.screen.id, frame.state.overlay ?? (frame.initial ? "initial" : frame.state.label),
      frame.state.access, frame.state.dataVariant] : [endpoint.screenId, endpoint.stateId];
  };
  function action(endpoint: Endpoint, elementId?: string, fallback?: string) {
    const element = frames.get(key(endpoint))?.state.elements?.find(({ id }) => id === elementId);
    return JSON.stringify([surface(endpoint), element?.source ? location(element.source) : elementId ?? fallback,
      location(element?.handler), element?.source ? undefined : endpoint.instanceId]);
  }
  const { rows: events, clicks: observed } = interactionEvidence(run);
  const unique = new Set(events.map((event) => action(event.from, event.elementId, event.name)));
  const journey = (transition: Transition) => JSON.stringify([action(transition.from, transition.elementId, transition.label), surface(transition.to)]);
  const verifiedJourneys = new Set(observed.map(journey));
  const pending = new Set(events.filter((event) => !event.outcome && ["discovered", "deferred", "failed", "blocked"].includes(event.status) &&
    eligibleEvent(event)
  ).map((event) => JSON.stringify([action(event.from, event.elementId, event.name), event.expectedTarget ?? (event.to ? surface(event.to) : undefined), event.traversal?.action.branch])));
  const subset = (cause: string) => new Set(events.filter((event) => !event.outcome && event.cause === cause).map((event) => action(event.from, event.elementId, event.name))).size;
  return {
    totalEvents: events.length,
    uniqueEvents: unique.size,
    uniqueJourneys: verifiedJourneys.size,
    verifiedTransitions: observed.length,
    uiStateChanges: new Set(observed.filter(({ from, to }) => {
      const a = frames.get(key(from)), b = frames.get(key(to));
      return a && b && routeLocation(new URL(a.state.url), run.routeInventory).pathname === routeLocation(new URL(b.state.url), run.routeInventory).pathname &&
        JSON.stringify(surface(from)) !== JSON.stringify(surface(to));
    }).map(journey)).size,
    pendingBranches: pending.size,
    safetyBlocked: subset("safety"),
    budgetDeferred: subset("budget"),
  };
}

type Discovery = NonNullable<AnalysisRun["discovery"]>;
type Frame = AnalysisRun["screens"][number]["instances"][number]["states"][number];

/** 로그인 안내나 필수 조회 실패가 있는 프레임은 준비된 화면으로 세지 않는다. */
export function frameReady(state: Frame) {
  return !state.access && (!state.readiness || state.readiness.status === "ready") &&
    !state.network?.missingRequired.length && !state.network?.renderFailures?.length;
}

/** 동일 화면의 별칭과 실행에서 빠진 테스트 전용 경로는 앱 목표에서 제외한다. */
export function appTargets(discovery?: Discovery) {
  if (!discovery || discovery.previewOnly || discovery.wireframes) return [];
  return discovery.targets.filter(target => {
    const info = discovery.structure?.screens[target.id];
    return target.kind !== "component" && !info?.duplicateOf && !(info?.preview && target.status === "unattempted");
  });
}

function countTargets(targets: Discovery["targets"]) {
  return {
    total: targets.length,
    done: targets.filter(t => t.status === "captured").length,
    incomplete: targets.filter(t => t.status === "incomplete").length,
    blocked: targets.filter(t => t.status === "blocked").length,
    unattempted: targets.filter(t => t.status === "unattempted").length,
  };
}

type RouteInventory = AnalysisRun["routeInventory"];
export type CombinedRoutes = { total: number; done: number; remaining: string[] };
const placeholder = /(?:^|\/)(?::[\w-]+|\*)(?:\/|$)/;

/** 동적 경로는 실제 주소와 라우터 우선순위로 대조한다. 매개변수 자리표시자는 방문 증거가 아니다. */
function screenCounts(screens: AnalysisRun["screens"], inventory: RouteInventory, candidates?: AnalysisRun["candidates"]) {
  const paths = new Set(inventory?.paths);
  const dynamic = [...paths].filter(path => /[:*?]/.test(path)).map(path => ({ path }));
  function match(address: string) {
    const path = routeLocation(new URL(address), inventory).pathname.replace(/\/+$/, "") || "/";
    if (placeholder.test(path)) return;
    if (paths.has(path) || !dynamic.length) return path;
    return matchRoutes(dynamic, path)?.[0].route.path ?? path;
  }
  const present = new Set<string>();
  const ready = new Set<string>();
  let rendered = 0;
  let observed = 0;
  for (const screen of screens) {
    let counted = false, verified = false;
    for (const instance of screen.instances) {
      const path = match(instance.url);
      if (!path) continue;
      counted = true;
      present.add(path);
      if (instance.states.some(state => (!inventory || state.id === instance.initialStateId) && frameReady(state))) {
        verified = true;
        ready.add(path);
      }
    }
    if (counted) observed++;
    if (verified) rendered++;
  }
  const missing = [...paths].filter(path => !present.has(path));
  // 미방문 링크의 쿼리 값과 실제 ID는 보고서에 노출하지 않고 수만 합친다.
  const extra = new Set<string>();
  for (const { url, screenId } of candidates ?? []) {
    const key = match(url);
    if (key && !screenId && !present.has(key) && !paths.has(key)) extra.add(key);
  }
  const remaining = [...paths].filter(path => !ready.has(path));
  const routes = { total: paths.size, done: paths.size - remaining.length, remaining, missing, otherMissing: extra.size };
  const discovered = observed + missing.length + extra.size;
  return { routes, progress: { label: "Screens", discovered, rendered, failed: discovered - rendered } };
}

/** 현재 실행에서 소스로 확인한 경로만 집계해 세션 간 비교에 사용한다. */
export function routeCoverage(screens: AnalysisRun["screens"], inventory: RouteInventory) {
  return screenCounts(screens, inventory).routes;
}

/** 소스 계획은 기존 목표를 따르고, 직접 수집은 화면에 아직 도달하지 못한 경로까지 분모에 포함한다. */
export function captureProgress(screens: AnalysisRun["screens"], discovery?: Discovery, inventory?: RouteInventory,
  candidates?: AnalysisRun["candidates"]) {
  if (discovery?.wireframes) {
    const discovered = discovery.wireframes.length;
    const rendered = discovery.wireframes.filter(f => f.elements.length).length;
    return { label: "Wireframes", discovered, rendered, failed: discovered - rendered };
  }
  if (discovery?.previewOnly) {
    const previews = discovery.previews ?? [];
    const rendered = previews.filter(p => p.status === "rendered").length;
    return { label: "Previews", discovered: previews.length, rendered, failed: previews.length - rendered };
  }
  const targets = appTargets(discovery);
  if (targets.length) {
    const counts = countTargets(targets);
    return { label: "App targets", discovered: counts.total, rendered: counts.done, failed: counts.incomplete + counts.blocked };
  }
  return screenCounts(screens, inventory, candidates).progress;
}

/** CLI와 저장 보드의 공통 집계. 프리뷰, 화면 내 상태, 소스 검토와 실제로 관찰한 동선은 서로 대체하지 않는다. */
export function coverageReport(run: AnalysisRun) {
  const d = run.discovery;
  const targets = appTargets(d);
  const raw = run.routeInventory && !d ? screenCounts(run.screens, run.routeInventory, run.candidates) : undefined;
  const progress = raw?.progress ?? captureProgress(run.screens, d, run.routeInventory, run.candidates);
  const wireframes = d?.wireframes;
  const primary = { label: progress.label, done: progress.rendered, total: progress.discovered };
  // 아주 큰 계획도 미수집 대상이 남아 있으면 반올림으로 100%가 되지 않도록 한다.
  const unknownScope = primary.label === "Screens" && !raw?.routes.total;
  const percent = !primary.total || unknownScope ? null : primary.done === primary.total ? 100 :
    Math.min(99.9, Math.round(primary.done * 1000 / primary.total) / 10);
  const source = d?.inventory;
  const relationships = d?.structure?.relationshipAnalysis;
  const previews = d?.previews ?? [];
  const profiles = d?.dataProfiles ?? run.collectionChecks ?? [];
  const frames = run.screens.flatMap(s => s.instances.flatMap(i => i.states));
  const images = [...frames.flatMap(f => f.visual ?? []), ...previews.flatMap(p => p.frame?.visual ?? [])];
  // 내부 스크롤을 감지한 캡처만 센다. 검사가 없었던 예전 실행이나 한 장에 들어오는 화면은 분모에 넣지 않는다.
  const scrollFrames = [...frames, ...previews.flatMap(p => p.frame ?? [])]
    .filter(frame => frame.scrollCaptureIssue || frame.fullCapture?.scrollRegions);
  const scroll = { done: scrollFrames.filter(frame => !frame.scrollCaptureIssue).length, total: scrollFrames.length };
  const { states, rows: events, clicks } = interactionEvidence(run);
  // 1개 이벤트가 여러 분기를 가질 수 있어 분기 검증은 원본 이벤트 행끼리 비교한다.
  const eligible = events.filter(eligibleEvent);
  const controls = groupedControls(states, eligible);
  const pendingByCause: Record<string, number> = {};
  for (const event of eligible) {
    if (event.outcome || event.status === "verified" || event.status === "unchanged") continue;
    const cause = event.cause ?? "unknown";
    pendingByCause[cause] = (pendingByCause[cause] ?? 0) + 1;
  }
  const planned = d?.structure?.transitions.filter(edge => edge.role !== "hierarchy" && edge.replay?.length) ?? [];
  const activity = explorationStats(run);
  const data = { emptyOnly: emptyDataScreens(run), done: profiles.filter(p => p.status === "verified").length, total: profiles.length };
  const replays = { done: planned.filter(e => e.execution?.status === "verified").length, total: planned.length };
  const visual = { partial: images.filter(v => v.status === "partial").length, total: images.length,
    requested: images.reduce((n, v) => n + v.requested, 0), succeeded: images.reduce((n, v) => n + v.succeeded, 0),
    visible: images.reduce((n, v) => n + v.visible, 0), loaded: images.reduce((n, v) => n + v.loaded, 0),
    synthetic: images.reduce((n, v) => n + v.synthetic, 0) };
  const preview = { done: previews.filter(p => p.status === "rendered").length, total: previews.length };
  const scenarios = run.scenarioChecks ?? { done: 0, total: 0 };
  const interactions = { done: eligible.filter(e => e.status === "verified").length, total: eligible.length };
  // 직접 수집에서는 유형을 식별할 수 있는 동작만 이동과 상태 변경으로 나눈다.
  // 미분류 핸들러는 전체 이벤트에서만 집계하고 한 동작을 모두 검증한 것으로 간주하지 않는다.
  const destinations = new Map(clicks.filter(t => t.elementId)
    .map(t => [controlKey(t.from, t.elementId), t.to]));
  const changes = { done: 0, total: 0 };
  const navigation = { done: 0, total: 0 };
  for (const event of eligible) {
    const to = destinations.get(controlKey(event.from, event.elementId));
    const action = event.traversal?.action;
    if (!to && !event.expectedUrl && !action) continue;
    const changesScreen = to ? to.screenId !== event.from.screenId || to.instanceId !== event.from.instanceId :
      Boolean(event.expectedUrl || action?.dataAction === "route");
    const bucket = changesScreen ? navigation : changes;
    bucket.total++;
    if (to && event.status === "verified") bucket.done++;
  }
  const conditional = countTargets(targets.filter(t => t.kind === "state" || t.kind === "overlay"));
  const pages = countTargets(targets.filter(t => t.kind === "route"));
  const quality = {
    screens: d ? { done: pages.done, total: pages.total } : raw?.routes.total ?
      { done: raw.routes.done, total: raw.routes.total } : { done: primary.done, total: primary.total },
    states: d ? { done: conditional.done, total: conditional.total } : changes,
    interactions, connections: d ? replays : navigation,
    data: { done: data.done, total: data.total }, images: { done: visual.loaded, total: visual.visible },
  };
  const partial = Boolean(primary.done < primary.total || !primary.total || source?.unanalyzed || scroll.done < scroll.total ||
    relationships && (relationships.status !== "complete" || relationships.pending.length) ||
    preview.done < preview.total || run.candidates?.length || run.exploration?.completion === "partial" ||
    activity.pendingBranches || scenarios.done < scenarios.total || d?.feedback?.stop === "analysis-failed" ||
    !wireframes && !d?.previewOnly && (data.emptyOnly || data.done < data.total || replays.done < replays.total ||
      run.screens.some(s => !s.instances.some(i => i.states.some(frameReady)))));
  return {
    primary, percent, partial, quality, scenarios, controls, scroll,
    components: { observed: frames.filter(f => f.renderedComponents?.nodes.length).length,
      total: frames.length, declarations: run.componentGraph?.components.length ?? 0,
      simulated: frames.filter(f => f.simulations?.length).length },
    routes: raw?.routes,
    pages,
    overlays: countTargets(targets.filter(t => t.kind === "overlay")),
    states: countTargets(targets.filter(t => t.kind === "state")),
    frames: { done: frames.filter(frameReady).length, total: frames.length },
    unvisited: run.candidates?.length ?? 0,
    files: source && { done: source.analyzed, total: source.analyzed + source.unanalyzed, excluded: source.excluded },
    relationships: relationships && { done: relationships.reviewed.length, total: relationships.reviewed.length + relationships.pending.length,
      status: relationships.status },
    preview, data, visual, activity, replays,
    events: { pendingByCause, observedWithoutImage: events.filter(e => e.outcome).length, excluded: events.length - eligible.length, ...interactions,
      unchanged: eligible.filter(e => e.status === "unchanged").length,
      failed: eligible.filter(e => e.status === "failed").length },
  };
}
