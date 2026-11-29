import type { ProjectPlan } from "@app-storyboard/core/plan";
import type { AnalysisRun, ObservedTransition, ScreenNetwork } from "@app-storyboard/core/result";
import { graphReplays } from "./transition-plan.js";

type Endpoint = ObservedTransition["from"];
type State = AnalysisRun["screens"][number]["instances"][number]["states"][number];
const endpointKey = ({ screenId, instanceId, stateId }: Endpoint) => JSON.stringify([screenId, instanceId, stateId]);

/** 스크린샷의 실제 위치와 계획의 화면 ID를 연결해 진입점별 후속 분석 입력을 만든다. */
export function observeRun(plan: ProjectPlan, run: AnalysisRun) {
  const origin = new URL(run.startUrl).origin;
  const targets = new Map(plan.targets.map((target) => [target.id, target]));
  const endpoints = new Map<string, string[]>();
  const replays = graphReplays(plan);
  for (const target of run.discovery?.targets ?? []) {
    if (!target.endpoint) continue;
    const key = endpointKey(target.endpoint);
    endpoints.set(key, [...(endpoints.get(key) ?? []), target.id]);
  }
  const frames = run.screens.flatMap((screen) => screen.instances.flatMap((instance) => instance.states.flatMap((state) => {
    if (state.dataVariant && state.dataVariant !== "populated") return [];
    const endpoint = { screenId: screen.id, instanceId: instance.id, stateId: state.id };
    return [{ endpoint, state, targets: endpoints.get(endpointKey(endpoint)) ?? [], initial: instance.initialStateId === state.id }];
  })));
  const byEndpoint = new Map(frames.map((frame) => [endpointKey(frame.endpoint), frame]));
  function rootOf(id: string) {
    const visited = new Set<string>();
    for (let target = targets.get(id); target && !visited.has(target.id); target = targets.get(target.parentId ?? "")) {
      if (target.kind === "route") return target.id;
      visited.add(target.id);
    }
  }
  return plan.targets.flatMap((entry) => {
    if (entry.kind !== "route" || !entry.path || /[:*]/.test(entry.path) || plan.structure?.screens[entry.id]?.preview) return [];
    const path = new URL(entry.path, origin).pathname;
    const replayTargets = new Set(replays.filter(({ startUrl }) => startUrl === entry.path).flatMap(({ steps }) => steps.map(({ targetId }) => targetId)));
    const related = frames.filter((frame) => frame.targets.some((id) => rootOf(id) === entry.id || replayTargets.has(id)) ||
      new URL(frame.state.url).pathname === path && (frame.initial || !frame.targets.length));
    const diagnostics = (run.diagnostics ?? []).filter(({ url, code, network }) => URL.parse(url)?.pathname === path &&
      (network || ["scenario-step", "scenario-start-incomplete", "data-dependency"].includes(code ?? "")));
    if (related.length ? related.every(({ state }) => state.access) : !diagnostics.some(({ network }) => network)) return [];
    const reads = new Map<string, { operation: string; endpoint: string; outcome: string; entry: boolean; documentHash?: string; queryKeys?: string[] }>();
    function addReads(network: ScreenNetwork | undefined, entry: boolean) {
      const requests = [...(network?.blocked ?? []).map((item) => ({ ...item, outcome: "blocked" })),
        ...(network?.responses ?? []).map((item) => ({ ...item, outcome: item.collection === "empty" ? "empty" : item.outcome }))];
      for (const request of requests) {
        const url = new URL(request.url);
        if (url.origin !== origin || !/^\/(?![\/\\])/.test(url.pathname)) continue;
        const operation = request.read === "graphql" ? request.operation : request.read === "http" ? request.operation ?? "GET " + url.pathname : undefined;
        if (!operation) continue;
        const key = JSON.stringify([operation, url.pathname, request.outcome, entry, request.documentHash]);
        reads.set(key, { operation, endpoint: url.pathname, outcome: request.outcome, entry,
          ...(request.documentHash ? { documentHash: request.documentHash } : {}) });
        if (request.queryKeys?.length) reads.get(key)!.queryKeys = request.queryKeys;
      }
    }
    for (const { state, initial } of related) addReads(state.network, initial && new URL(state.url).pathname === path);
    for (const { code, network } of diagnostics) addReads(network, code !== "scenario-step" && code !== "data-action");
    const failures = [...new Set(diagnostics.map(({ message }) => message.replace(/\x1b\[[\d;]*m/g, "")
      .split(/\nCall log:/i, 1)[0].replace(/\(\d+\/\d+ frames\)/g, "").trim()))].sort().slice(0, 12);
    const recent = [...related.filter(({ initial }) => initial).slice(0, 2),
      ...related.filter(({ initial }) => !initial).slice(-10)];
    const framesForAgent = recent.map(({ targets, state, initial }) => ({
      targets, initial, path: new URL(state.url).pathname, heading: state.heading, label: state.label,
      readiness: state.readiness, access: state.access, controls: controls(state),
    }));
    const fromEndpoints = new Set(related.map(({ endpoint }) => endpointKey(endpoint)));
    const clicks = (run.transitions ?? []).flatMap((transition) => {
      const from = endpointKey(transition.from);
      if (transition.trigger === "direct-url" || !fromEndpoints.has(from)) return [];
      const start = byEndpoint.get(from);
      const destination = byEndpoint.get(endpointKey(transition.to));
      if (!start || !destination) return [];
      const element = start.state.elements?.find(({ id }) => id === transition.elementId);
      return [{ from: start.targets, to: destination.targets, label: transition.label, transitionId: transition.transitionId,
        path: new URL(destination.state.url).pathname, heading: destination.state.heading, detail: transition.dataEvent === "detail",
        selector: element?.sourceSelector, source: element?.source, handler: element?.handler }];
    }).slice(-24);
    return [{ entry, frames: related, observations: { frames: framesForAgent, reads: [...reads.values()], failures, clicks } }];
  });
}

function controls(state: State) {
  return (state.elements ?? []).filter(({ source, handler, callGraph }) => source && (handler || callGraph))
    .slice(0, 22).map(({ name, sourceSelector, source, handler, skip, callGraph }) => ({
      name, sourceSelector, source, handler, skip,
      calls: callGraph?.nodes.filter(({ source }) => source).slice(0, 6).map(({ name, kind, source }) => ({ name, kind, source })),
    }));
}
