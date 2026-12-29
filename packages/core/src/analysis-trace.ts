import { interactionEvidence } from "./exploration-stats.js";
import type { AnalysisRun, ObservedTransition, ScreenElement } from "./result.js";

type Point = ObservedTransition["from"];
const point = (p: Point) => JSON.stringify([p.screenId, p.instanceId, p.stateId]);
function location(source?: ScreenElement["source"]) {
  if (source) return { file: source.file, line: source.line, column: source.column };
}

/** 결과의 인덱스만 참조한다. 추론과 주소 방문은 클릭 증거가 아니며 원문과 세션 정보는 복제하지 않는다. */
export function analysisTrace(run: AnalysisRun) {
  const frames = new Map<string, Map<string, ScreenElement>>();
  for (const screen of run.screens) for (const instance of screen.instances) for (const state of instance.states) {
    frames.set(point({ screenId: screen.id, instanceId: instance.id, stateId: state.id }),
      new Map((state.elements ?? []).map(e => [e.id, e])));
  }
  const planned = new Map<string, number[]>();
  const clicks = new Map<string, number[]>();
  function add(index: Map<string, number[]>, key: string, i: number) {
    const list = index.get(key) ?? [];
    list.push(i);
    index.set(key, list);
  }
  const { rows, clicks: savedClicks } = interactionEvidence(run);
  const confirmed = new Set(savedClicks);
  run.transitions.forEach((transition, i) => {
    if (!confirmed.has(transition)) return;
    const { from, to, transitionId, elementId } = transition;
    if (!elementId || !frames.get(point(from))?.has(elementId) || !frames.has(point(to))) return;
    if (transitionId) add(planned, transitionId, i);
    add(clicks, JSON.stringify([point(from), elementId, point(to)]), i);
  });
  const events = rows.map(({ id, from, to, elementId, status, cause, failureStage, traversal, runtime, outcome, unconfirmed }) => {
    const element = frames.get(point(from))?.get(elementId);
    const evidence = to && clicks.get(JSON.stringify([point(from), elementId, point(to)]));
    const stage = evidence ? "observed" : outcome ? "observed-without-image" : status === "verified" || unconfirmed ? "storage" :
      status === "unchanged" ? "state" : cause === "analysis" ? "source" : "browser";
    return { id, from, elementId, status, cause, failureStage, stage, evidence, ...(runtime ? {runtime} : {}), probe: traversal?.action.probe,
      source: location(element?.source), handler: location(element?.handler), entry: element?.callGraph?.entryId };
  });
  const predictions = (run.discovery?.structure?.transitions ?? []).map(({ id, source, provenance, execution }) => {
    const evidence = planned.get(id);
    return { id, source: location(source), provenance, evidence, grounded: Boolean(source),
      stage: evidence ? "observed" : execution?.status === "verified" ? "storage" : source ? "browser" : "ai" };
  });
  // 소스 목표와 AI 추천은 독립 브라우저 증거가 있을 때만 관측 결과에 연결한다.
  const saved = new Set(events.filter(e=>e.evidence?.length).map(e=>e.id));
  const suggested = new Set(run.goalGraph?.suggestions.map(s=>s.goal));
  const verified = new Map<string, Set<string>>();
  for (const observation of run.goalGraph?.observations ?? []) {
    if (!saved.has(observation.event) || observation.outcome==="unverified") continue;
    const outcomes = verified.get(observation.goal) ?? new Set<string>();
    outcomes.add(observation.outcome);
    verified.set(observation.goal,outcomes);
  }
  const goals = run.goalGraph?.goals.map(({id,source})=>{
    const outcomes = verified.get(id);
    return {id,source,suggested:suggested.has(id),
      status:!outcomes?"unverified":outcomes.size===1?[...outcomes][0]:"mixed"};
  });
  return { version: 1, inventory: run.discovery?.inventory, events, predictions, ...(goals ? {goals} : {}),
    diagnostics: (run.diagnostics ?? []).map(({ code }, index) => ({ index, code })) };
}
