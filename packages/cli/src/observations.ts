import { routeLocation } from "@app-storyboard/core/router-location";
import type { ProjectPlan } from "@app-storyboard/core/plan";
import type { AnalysisRun, ObservedTransition, ScreenNetwork } from "@app-storyboard/core/result";
import { observedReadContract } from "@app-storyboard/core/data-contracts";
import { loopbackReadUrl } from "@app-storyboard/core/structure";
import { graphReplays } from "./transition-plan.js";
import type { ContractIndex } from "./analysis-contracts.js";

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
    return [{ endpoint, state, route: screen.pathname, targets: endpoints.get(endpointKey(endpoint)) ?? [], initial: instance.initialStateId === state.id }];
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
    const path = routeLocation(new URL(entry.path, origin)).pathname;
    const replayTargets = new Set(replays.filter(({ startUrl }) => startUrl === entry.path).flatMap(({ steps }) => steps.map(({ targetId }) => targetId)));
    const related = frames.filter((frame) => frame.targets.some((id) => rootOf(id) === entry.id || replayTargets.has(id)) ||
      routeLocation(new URL(frame.state.url)).pathname === path && (frame.initial || !frame.targets.length));
    const diagnostics = (run.diagnostics ?? []).filter(({ url, code, network }) => URL.canParse(url) && routeLocation(new URL(url)).pathname === path &&
      (network || ["scenario-step", "scenario-start-incomplete", "data-dependency"].includes(code ?? "")));
    if (related.length ? related.every(({ state }) => state.access) : !diagnostics.some(({ network }) => network)) return [];
    const reads = new Map<string, { operation: string; endpoint: string; outcome: string; entry: boolean; documentHash?: string; queryKeys?: string[] }>();
    function addReads(network: ScreenNetwork | undefined, entry: boolean) {
      const requests = [...(network?.blocked ?? []).map((item) => ({ ...item, outcome: "blocked" })),
        ...(network?.responses ?? []).map((item) => ({ ...item, outcome: item.collection === "empty" ? "empty" : item.outcome }))];
      for (const request of requests) {
        const url = new URL(request.url);
        const local = url.origin === origin;
        if ((!local && !(loopbackReadUrl(url.href) && (request.approvedRead || "source" in request && request.source === "test-api"))) ||
            !/^\/(?![\/\\])/.test(url.pathname)) continue;
        const operation = request.read === "graphql" ? request.operation : request.read === "http" ? request.operation ?? "GET " + url.pathname : undefined;
        if (!operation) continue;
        const endpoint = local ? url.pathname : url.href;
        const key = JSON.stringify([operation, endpoint, request.outcome, entry, request.documentHash]);
        reads.set(key, { operation, endpoint, outcome: request.outcome, entry,
          ...(request.documentHash ? { documentHash: request.documentHash } : {}) });
        if (request.queryKeys?.length) reads.get(key)!.queryKeys = request.queryKeys;
      }
    }
    for (const { state, initial } of related) addReads(state.network, initial && routeLocation(new URL(state.url)).pathname === path);
    for (const { code, network } of diagnostics) addReads(network, code !== "scenario-step" && code !== "data-action");
    const failures = [...new Set(diagnostics.map(({ message }) => message.replace(/\x1b\[[\d;]*m/g, "")
      .split(/\nCall log:/i, 1)[0].replace(/\(\d+\/\d+ frames\)/g, "").trim()))].sort().slice(0, 12);
    const plannedPaths = new Set(plan.targets.map(({ path: targetPath }) => targetPath));
    const routeHint = (candidate: string) => plannedPaths.has(candidate) || /[:*]/.test(candidate) ? candidate : entry.path!;
    const described = related.map(({ targets, state, route, initial }) => ({
      targets, initial, path: routeHint(route), heading: state.heading, label: state.label,
      readiness: state.readiness, access: state.access, controls: controls(state),
    }));
    // 같은 DOM 근거가 여러 프레임에 저장되어도 에이전트에는 한 번만 보내고 다른 분기의 자리를 유지한다.
    const unique = [...new Map(described.map((frame) => [JSON.stringify(frame), frame])).values()];
    const framesForAgent = [...unique.filter(({ initial }) => initial).slice(0, 2),
      ...unique.filter(({ initial }) => !initial).slice(-10)];
    const fromEndpoints = new Set(related.map(({ endpoint }) => endpointKey(endpoint)));
    const clicks = (run.transitions ?? []).flatMap((transition) => {
      const from = endpointKey(transition.from);
      if (transition.trigger === "direct-url" || !fromEndpoints.has(from)) return [];
      const start = byEndpoint.get(from);
      const destination = byEndpoint.get(endpointKey(transition.to));
      if (!start || !destination) return [];
      const element = start.state.elements?.find(({ id }) => id === transition.elementId);
      return [{ from: start.targets, to: destination.targets, label: transition.label, transitionId: transition.transitionId,
        path: routeHint(destination.route), heading: destination.state.heading, detail: transition.dataEvent === "detail",
        selector: element?.sourceSelector, source: element?.source, handler: element?.handler }];
    }).slice(-24);
    return [{ entry, frames: related, observations: { frames: framesForAgent, reads: [...reads.values()], failures, clicks } }];
  });
}

function controls(state: State) {
  return (state.elements ?? []).filter(({ source, handler, callGraph, sourceSelector, skip }) =>
    source && (handler || callGraph || sourceSelector && skip))
    .slice(0, 22).map(({ name, sourceSelector, source, handler, skip, callGraph }) => ({
      name, sourceSelector, source, handler, skip,
      calls: callGraph?.nodes.filter(({ source }) => source).slice(0, 6).map(({ name, kind, source }) => ({ name, kind, source })),
    }));
}

/** 같은 호출 근거를 여러 컨트롤이 참조할 때 한 번만 보내고 이름·선택자·차단 사유는 각각 남긴다. */
export function compactObservations(observations: ReturnType<typeof observeRun>[number]["observations"], contracts: ReturnType<ContractIndex>,
  files: { path: string; lines: { line: number; text: string }[] }[]) {
  const indexes = new Map<string, number>();
  const sourceLines = new Map(files.map(({ path, lines }) => [path, new Map(lines.map(({ line, text }) => [line, text]))]));
  const sourceTexts = sourceAddresses(files.flatMap(({ lines }) => lines.map(({ text }) => text)));
  function staticLabel(label: string | undefined, source?: NonNullable<State["elements"]>[number]["source"]) {
    if (!label || !source) return;
    const line = sourceLines.get(source.file)?.get(source.line) ?? "";
    if (source.snippet.includes(label) || line.includes(">" + label + "<") ||
        line.includes(JSON.stringify(label)) || line.includes("'" + label + "'")) return label;
  }
  const controlEvidence: Pick<ReturnType<typeof controls>[number], "source" | "handler" | "calls">[] = [];
  const frames = observations.frames.map(({ heading: _heading, label: _label, readiness, ...frame }) => ({
    ...frame, readiness: readiness && { status: readiness.status },
    controls: [...new Map(frame.controls.map((control) => [JSON.stringify([control.source, control.handler, control.sourceSelector, control.skip, control.calls]), control])).values()].map(({ source, handler, calls, name, ...control }) => {
      const evidence = { source, handler, calls };
      const key = JSON.stringify(evidence);
      let evidenceIndex = indexes.get(key);
      if (evidenceIndex === undefined) {
        evidenceIndex = controlEvidence.length;
        controlEvidence.push(evidence);
        indexes.set(key, evidenceIndex);
      }
      return { ...control, name: staticLabel(name, source), evidenceIndex };
    }),
  }));
  // 출처와 핸들러 모두 한 근거에 대응할 때만 클릭의 원문 복사본을 인덱스로 대체한다.
  const references = new Map<string, number | undefined>();
  controlEvidence.forEach(({ source, handler }, index) => {
    if (!source) return;
    const key = JSON.stringify([source, handler]);
    references.set(key, references.has(key) ? undefined : index);
  });
  const clicks = observations.clicks.map(({ heading: _heading, label, source, handler, ...click }) => {
    const evidenceIndex = references.get(JSON.stringify([source, handler]));
    const evidence = evidenceIndex === undefined ? { source, handler } : { evidenceIndex };
    return { ...click, ...evidence, label: staticLabel(label, source) };
  });
  const uniqueFrames = [...new Map(frames.map((frame) => [JSON.stringify(frame), frame])).values()];
  const uniqueClicks = [...new Map(clicks.map((click) => [JSON.stringify(click), click])).values()];
  const failures = [...new Set(observations.failures.map((message) => /selector|locator|control/i.test(message) ? "Control lookup or replay failed." :
    /required read|fixture|GraphQL/i.test(message) ? "A required read or fixture was unavailable." : "The prior screen or transition could not be confirmed."))];
  // 요청의 실제 값은 로컬 재생에만 사용하고, 모델에는 소스에 선언된 읽기 이름과 경로 패턴을 전달한다.
  const reads = observations.reads.flatMap(({ operation, queryKeys, entry, outcome, documentHash, endpoint }) => {
    const contract = observedReadContract(contracts, operation, queryKeys);
    if (!contract || contract.documentHash && contract.documentHash !== documentHash) return [];
    const pathname = URL.parse(endpoint)?.pathname ?? endpoint;
    const declared = sourceTexts.has(endpoint) ? endpoint : sourceTexts.has(pathname) ? pathname : undefined;
    return [{ operation: contract.operation, endpoint: contract.get ?? declared, entry, outcome }];
  });
  return { frames: uniqueFrames, clicks: uniqueClicks, reads: [...new Map(reads.map((read) => [JSON.stringify(read), read])).values()], failures, controlEvidence };
}

/** 코드의 URL 문자열 리터럴만 수집해 요청 경로에 포함된 런타임 식별자가 전달되지 않게 한다. */
function sourceAddresses(lines: string[]) {
  return new Set(lines.flatMap((line) =>
    [...line.matchAll(/(["'`])((?:https?:\/\/|\/)[^"'\x60$?#\\\s]*)\1/g)].map(([, , value]) => value)));
}
