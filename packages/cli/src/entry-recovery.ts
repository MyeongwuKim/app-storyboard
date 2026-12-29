import type { PlannedScenario, ProjectPlan } from "@app-storyboard/core/plan";
import type { AnalysisRun, ObservedTransition, ScreenElement } from "@app-storyboard/core/result";
import { sourceAttribute } from "@app-storyboard/core/source-id";
import type { GraphTransition } from "@app-storyboard/core/structure";
import { fingerprint } from "./inventory.js";
import { graphReplays } from "./transition-plan.js";

const endpoint = ({ screenId, instanceId, stateId }: ObservedTransition["from"]) =>
  JSON.stringify([screenId, instanceId, stateId]);
const clickKey = ({ from, elementId, to }: Pick<ObservedTransition, "from" | "elementId" | "to">) =>
  JSON.stringify([endpoint(from), elementId, endpoint(to)]);

/** 보완한 경로가 같은 요소에서 같은 상태에 도착하면 관찰 클릭의 데이터 유형을 검증된 전이에 보존한다. */
export function mergeRecoveredClicks(transitions: ObservedTransition[]) {
  const replayed = new Map(transitions.flatMap((item) => item.trigger === "scenario-click" && item.transitionId &&
    item.elementId && /^observed-[a-f0-9]{20}$/.test(item.scenario ?? "") ? [[clickKey(item), item] as const] : []));
  return transitions.filter((item) => {
    if (item.trigger !== "element-click" || item.transitionId) return true;
    const verified = replayed.get(clickKey(item));
    if (!verified) return true;
    verified.dataEvent ??= item.dataEvent;
    return false;
  });
}

/** 클릭을 선언한 JSX나 핸들러의 실제 위치와 인용이 모두 일치해야 한다. */
function matchesSource(edge: GraphTransition, element: ScreenElement) {
  const events = edge.flow?.filter(({ kind }) => kind === "event").map(({ evidence }) => evidence) ?? [];
  const evidence = events.length ? events : edge.source ?
    [{ ...edge.source, quote: edge.source.snippet }] : edge.evidence ?? [];
  return evidence.some(({ file, line, quote }) => [element.source, element.handler].some((source) => {
    if (!source || source.file !== file || !quote.trim()) return false;
    const snippet = source.snippet.split("\n")[line - source.line]?.trim();
    return snippet && (snippet.includes(quote.trim()) || quote.includes(snippet));
  }));
}

/**
 * 안전 탐색에서 이미 성공한 클릭을 미수집 대상의 소스 전이와 대조한다.
 * 출발 캡처와 선택자가 하나로 결정되면 다음 패스에서 검증할 재생 절차만 제안한다.
 * 대상 상태와 전환 성공 여부는 재생기가 도착 조건을 확인한 뒤 기록한다.
 */
export function recoverEntries(plan: ProjectPlan, run: AnalysisRun, authenticated: boolean) {
  const replays = graphReplays(plan);
  const scheduled = new Set(replays.flatMap(({ steps }) => steps.map(({ targetId }) => targetId)));
  const targets = new Map(plan.targets.map((target) => [target.id, target]));
  const results = new Map(run.discovery?.targets.map((target) => [target.id, target]));
  const frames = new Map(run.screens.flatMap((screen) => screen.instances.flatMap((instance) =>
    instance.states.map((state) => [endpoint({ screenId: screen.id, instanceId: instance.id, stateId: state.id }), state] as const))));
  const observed = new Set(run.transitions.filter(({ trigger }) => trigger === "element-click").map(clickKey));
  const origin = new URL(run.startUrl).origin;
  const candidates = new Map<string, PlannedScenario | null>();
  const edges = plan.structure?.transitions.filter((edge) => edge.role !== "hierarchy") ?? [];
  for (const { status, from, to, elementId, traversal } of run.exploration?.events ?? []) {
    if (status !== "verified" || !to || !traversal || traversal.action.inputAction ||
        !observed.has(clickKey({ from, elementId, to }))) continue;
    const before = frames.get(endpoint(from));
    const after = frames.get(endpoint(to));
    if (!before || !after || [before, after].some((state) => state.access || state.readiness?.status !== "ready" ||
        state.dataVariant && state.dataVariant !== "populated" || new URL(state.url).origin !== origin)) continue;
    const element = before.elements?.find(({ id }) => id === elementId);
    const selector = element?.sourceSelector;
    if (!element?.source || !selector || element.skip || element.href || elementId !== traversal.action.id ||
        !/^[\w-]+$/.test(traversal.action.token) ||
        element.callGraph?.nodes.some(({ kind }) => kind === "bridge" || kind === "api") ||
        selector !== `[${sourceAttribute}="${traversal.action.token}"]:visible` ||
        before.elements?.filter((item) => item.sourceSelector === selector).length !== 1) continue;

    const matches = edges.filter((edge) => {
      const start = results.get(edge.from);
      return start?.status === "captured" && start.endpoint && endpoint(start.endpoint) === endpoint(from) && matchesSource(edge, element);
    });
    if (matches.length !== 1) continue;
    const edge = matches[0];
    if (edge.navigationKind === "return" || edge.navigationKind === "tab-switch" || edge.execution?.status !== "unplanned") continue;
    const start = targets.get(edge.from);
    const target = targets.get(edge.to);
    if (!start || !target || target.kind === "component" || scheduled.has(target.id) ||
        results.get(target.id)?.status !== "unattempted" || plan.structure?.screens[target.id]?.preview ||
        plan.structure?.screens[target.id]?.duplicateOf || !authenticated && (start.requiresAuth || target.requiresAuth)) continue;
    const url = new URL(after.url);
    const path = url.pathname + url.search;
    if (target.kind === "route" ? target.path !== path : before.url !== after.url) continue;
    const expect = target.expect;
    const distinct = expect.visible.some((item) => /[#.\[]/.test(item) && !start.expect.visible.includes(item)) ||
      expect.text.some((item) => item.trim() && item !== before.heading && !start.expect.text.includes(item));
    if (!distinct) continue;

    // 하위 상태는 같은 출발점에서 실제로 재생된 선행 단계가 있어야 이어서 연다.
    const initial = new URL(traversal.initialUrl);
    const startUrl = initial.pathname + initial.search;
    if (initial.origin !== origin || initial.hash || url.hash) continue;
    const prefix = replays.find((replay) => replay.startUrl === startUrl && replay.steps.at(-1)?.targetId === start.id &&
      replay.steps.every(({ transitionId }, index) => transitionId && run.transitions.some((item) =>
        item.scenario === replay.id && item.transitionId === transitionId &&
        (index < replay.steps.length - 1 || endpoint(item.to) === endpoint(from)))));
    if (!prefix && (start.kind !== "route" || start.path !== startUrl || traversal.actions.length)) continue;
    const steps = prefix?.steps.map(({ targetId, label, selector, expect }) => ({ targetId, label, selector, expect })) ?? [];
    if (steps.length >= 12) continue;
    steps.push({ targetId: target.id, selector, label: edge.label, expect: { ...expect, url: path } });
    const id = "observed-" + fingerprint(JSON.stringify([startUrl, steps])).slice(0, 20);
    if (replays.some((item) => item.id === id)) continue;
    const requiresAuth = Boolean(start.requiresAuth || target.requiresAuth || prefix?.requiresAuth);
    candidates.set(target.id, candidates.has(target.id) ? null : { id, startUrl, requiresAuth, steps });
  }
  return [...candidates.values()].filter((item): item is PlannedScenario => Boolean(item));
}
