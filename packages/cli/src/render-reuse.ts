import { routeLocation } from "@app-storyboard/core/router-location";
import { indexSourceRelations } from "@app-storyboard/core/source-relations";
import type { ProjectPlan } from "@app-storyboard/core/plan";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { compileStructure } from "./application-structure.js";
import type { SavedRun } from "./analysis-cache.js";
import { affectedTargets, sourceImpact } from "./source-impact.js";
import { dataProfileId, entryOperations, expectationKey, operationKeys, profileExecutionKey } from "./runtime-work.js";
import { legacyImageOrigins } from "./image-approvals.js";
import { failedTestReads } from "./read-recovery.js";

type Endpoint = AnalysisRun["transitions"][number]["from"];
const endpointKey = ({ screenId, instanceId, stateId }: Endpoint) => JSON.stringify([screenId, instanceId, stateId]);
export const pathname = (value: string) => routeLocation(new URL(value, "http://localhost")).pathname.replace(/\/+$/, "") || "/";

/** 코드 위치, 데이터 계약 및 프리뷰 입력이 실제로 변경된 파일을 참조하는지 검사한다. */
function refersToChange(value: unknown, paths: ReadonlySet<string>): boolean {
  if (typeof value === "string") return paths.has(value);
  return !!value && typeof value === "object" && Object.values(value).some((item) => refersToChange(item, paths));
}

/** 같은 화면의 정의와 참조 파일이 유효한 경우에만 이전 렌더의 화면과 재생 계획을 보존한다. */
export function reuseRendering(plan: ProjectPlan, prior: SavedRun, sameRun = false, recoveredReads: ReadonlySet<string> = new Set()) {
  const index = indexSourceRelations(plan.projectPath,
    plan.inventory.files.filter(({ status, hash }) => status !== "excluded" || hash).map(({ path }) => path));
  const impact = sourceImpact(prior.plan.inventory.files, plan.inventory.files, prior.plan.structure?.files,
    Object.fromEntries(index.dependencies));
  const dirty = affectedTargets(prior.plan.targets, prior.plan.structure, impact, index.routeSources);
  for (const id of affectedTargets(plan.targets, plan.structure, impact, index.routeSources)) dirty.add(id);
  for (const profile of prior.plan.dataProfiles ?? []) if (refersToChange(profile, impact.changed)) dirty.add(profile.targetId);
  const oldTargets = new Map(prior.plan.targets.map((target) => [target.id, target]));
  const targets = new Map(plan.targets.map((target) => [target.id, target]));
  const entryKey = ({ path, kind, requiresAuth, expect }: ProjectPlan["targets"][number]) =>
    JSON.stringify([path, kind, requiresAuth, expectationKey(expect)]);
  for (const target of targets.values()) {
    const old = oldTargets.get(target.id);
    if (!sameRun && (!old || entryKey(old) !== entryKey(target))) dirty.add(target.id);
  }
  const priorProfiles = new Map(prior.plan.dataProfiles?.map((profile) => [dataProfileId(profile), profile]));
  const changedProfiles = new Set<string>();
  const affectedOperations = new Set<string>();
  const affectedAddresses = new Set<string>();
  for (const profile of plan.dataProfiles ?? []) {
    const id = dataProfileId(profile);
    const old = priorProfiles.get(id);
    if (old && profileExecutionKey(old) === profileExecutionKey(profile)) continue;
    // 진입 데이터와 검증 조건이 그대로라면 후속 조회에 의존하는 프레임만 폐기한다.
    if (profile.variant === "populated" && old &&
        profileExecutionKey(old, entryOperations(old)) === profileExecutionKey(profile, entryOperations(profile))) {
      const before = operationKeys(old);
      const after = operationKeys(profile);
      for (const operation of new Set([...before.keys(), ...after.keys()])) {
        if (before.get(operation) === after.get(operation)) continue;
        affectedOperations.add(operation);
        for (const contract of [...old.contracts, ...profile.contracts]) if (contract.operation === operation) {
          affectedAddresses.add(contract.get ?? contract.endpoint ?? profile.endpoint);
        }
      }
      continue;
    }
    changedProfiles.add(id);
    if (profile.variant === "populated") dirty.add(profile.targetId);
  }
  const replacedStates = new Set(prior.run.discovery?.dataProfiles?.flatMap((report) =>
    report.variant !== "populated" && report.endpoint && changedProfiles.has(dataProfileId(report))
      ? [endpointKey(report.endpoint)] : []));
  // 런타임에서 발견된 상태는 원래 진입점이 여전히 존재하고 변경되지 않은 경우에 이어 붙인다.
  for (let pending = prior.plan.targets.filter(({ id, parentId }) => parentId && !targets.has(id) && !dirty.has(id)); pending.length;) {
    const rest = pending.filter((target) => {
      if (!targets.has(target.parentId!) || dirty.has(target.parentId!)) return true;
      targets.set(target.id, target);
      return false;
    });
    if (rest.length === pending.length) break;
    pending = rest;
  }
  const keep = (id: string) => targets.has(id) && !dirty.has(id);
  const paths = new Set([...targets.values()].filter(({ kind, path }) => kind === "route" && path).map(({ path }) => pathname(path!)));
  const dirtyPaths = new Set([...oldTargets.values(), ...targets.values()].filter(({ id, path }) => path && !keep(id)).map(({ path }) => pathname(path!)));
  const oldEdges = prior.plan.structure?.transitions ?? [];
  const safeEdges = new Map(oldEdges.filter((edge) => keep(edge.from) && keep(edge.to) &&
    !refersToChange([edge.source, edge.evidence, edge.flow], impact.changed)).map((edge) => [edge.id, edge]));
  const safeReplays = (edge: (typeof oldEdges)[number]) => edge.replay?.filter(({ startUrl, steps, dataTargetId }) =>
    !dirtyPaths.has(pathname(startUrl)) && (!dataTargetId || keep(dataTargetId)) &&
    steps.every(({ targetId, transitionId }) => keep(targetId) && (!transitionId || safeEdges.has(transitionId))));
  const currentEdges = plan.structure?.transitions ?? [];
  const existing = new Set(currentEdges.map(({ id }) => id));
  const transitions = [...currentEdges.map((edge) => {
    const saved = safeEdges.get(edge.id);
    const replay = saved && safeReplays(saved);
    return !edge.replay?.length && replay?.length ? { ...edge, replay } : edge;
  }), ...[...safeEdges.values()].filter(({ id, role }) => !existing.has(id) && role !== "hierarchy")
    .map((edge) => ({ ...edge, replay: safeReplays(edge) }))];
  const currentProfiles = new Set(plan.dataProfiles?.map(dataProfileId));
  const dataProfiles = [...plan.dataProfiles ?? [], ...prior.plan.dataProfiles?.filter((profile) =>
    keep(profile.targetId) && !currentProfiles.has(dataProfileId(profile)) &&
    !refersToChange(profile, impact.changed)) ?? []];
  const current = { ...plan, targets: [...targets.values()], dataProfiles };
  const structure = compileStructure(current, index, prior.plan.structure, dirty);
  current.structure = { ...plan.structure, ...structure, overview: plan.structure?.overview,
    relationshipAnalysis: plan.structure?.relationshipAnalysis, transitionGraph: plan.structure?.transitionGraph,
    transitions: [...structure.transitions.filter(({ role }) => role === "hierarchy"), ...transitions.filter(({ role }) => role !== "hierarchy")] };

  const knownEndpoints = new Map<string, string[]>();
  for (const { id, endpoint } of prior.run.discovery?.targets ?? []) if (endpoint) {
    const key = endpointKey(endpoint);
    knownEndpoints.set(key, [...knownEndpoints.get(key) ?? [], id]);
  }
  const invalid = new Set<string>();
  // 응답 기록이 없거나 조회명이 불명확하면 기존 프레임을 안전하다고 가정하지 않는다.
  const affected = (state: AnalysisRun["screens"][number]["instances"][number]["states"][number]) => {
    if (failedTestReads(state.network).some(({ url }) => recoveredReads.has(url))) return true;
    if (!affectedOperations.size) return false;
    if (!state.network || !state.network.responses) return true;
    const addressMatches = (url: string) => [...affectedAddresses].some((address) => {
      const path = pathname(address);
      return /[:*]/.test(path) || pathname(url) === path;
    });
    return [...state.network.responses, ...state.network.blocked].some(({ operation, url }) =>
      operation ? affectedOperations.has(operation) : addressMatches(url)) ||
      state.network.missingRequired.some(addressMatches);
  };
  for (const screen of prior.run.screens) for (const instance of screen.instances) for (const state of instance.states) {
    if (affected(state)) invalid.add(endpointKey({ screenId: screen.id, instanceId: instance.id, stateId: state.id }));
  }
  // 변경된 선행 상태에서 파생된 후속 프레임도 검증 근거가 사라지므로 함께 무효화한다.
  for (let size = -1; size !== invalid.size;) {
    size = invalid.size;
    for (const screen of prior.run.screens) for (const instance of screen.instances) {
      if (invalid.has(endpointKey({ screenId: screen.id, instanceId: instance.id, stateId: instance.initialStateId }))) {
        for (const state of instance.states) invalid.add(endpointKey({ screenId: screen.id, instanceId: instance.id, stateId: state.id }));
      }
    }
    for (const { trigger, from, to } of prior.run.transitions) if (trigger !== "direct-url" && invalid.has(endpointKey(from))) {
      invalid.add(endpointKey(to));
    }
  }
  const screens = prior.run.screens.flatMap((screen) => {
    const instances = screen.instances.flatMap((instance) => {
      const path = pathname(instance.url);
      const owners = instance.states.flatMap(({ id }) => knownEndpoints.get(endpointKey({
        screenId: screen.id, instanceId: instance.id, stateId: id,
      })) ?? []);
      const reusable = !impact.global && !dirtyPaths.has(path) && !dirtyPaths.has(screen.pathname) && owners.every(keep) &&
        !instance.states.some(({ elements }) => refersToChange(elements, impact.changed)) &&
        (!sameRun || instance.states.some(({ access, readiness }) => !access && (!readiness || readiness.status === "ready"))) &&
        (paths.has(path) || paths.has(screen.pathname) || owners.length > 0);
      if (!reusable) return [];
      const states = instance.states.filter(({ id }) => {
        const endpoint = endpointKey({ screenId: screen.id, instanceId: instance.id, stateId: id });
        return !invalid.has(endpoint) && (id === instance.initialStateId || !replacedStates.has(endpoint));
      });
      return states.some(({ id }) => id === instance.initialStateId) ? [{ ...instance, states }] : [];
    });
    return instances.length ? [{ ...screen, instances }] : [];
  });
  const invalidatedTargets = new Set([...invalid].flatMap((key) => knownEndpoints.get(key) ?? []));
  const invalidatedEdges = new Set(prior.run.transitions.flatMap(({ transitionId, from, to }) =>
    transitionId && (invalid.has(endpointKey(from)) || invalid.has(endpointKey(to))) ? [transitionId] : []));
  const retainedPaths = new Set(screens.flatMap(({ instances }) => instances.map(({ url }) => pathname(url))));
  const previews = new Map(prior.plan.previews?.filter((item) => keep(item.targetId) && !refersToChange(item, impact.changed))
    .map((item) => [item.targetId, item]));
  const reports = (prior.run.discovery?.previews ?? []).filter(({ targetId, status, frame }) =>
    status === "rendered" && previews.has(targetId) && !refersToChange(frame?.elements, impact.changed));
  const run = { ...prior.run, screens,
    exploration: prior.run.exploration && { ...prior.run.exploration, events: prior.run.exploration.events?.map((row) =>
      row.to && invalid.has(endpointKey(row.to)) && row.traversal && !invalid.has(endpointKey(row.from)) ?
        { ...row, to: undefined, status: "deferred" as const, cause: "data" as const, reason: "A dependent fixture changed." } : row) },
    diagnostics: prior.run.diagnostics?.filter(({ url }) => URL.canParse(url) && retainedPaths.has(pathname(url))),
    navigation: prior.run.navigation && { ...prior.run.navigation,
      roots: prior.run.navigation.roots.filter(({ url }) => paths.has(pathname(url)) || retainedPaths.has(pathname(url))) },
  };
  return { plan: current, app: { directory: prior.directory, run }, reports, previews, dirty, retainedPaths, changedProfiles, invalidatedTargets, invalidatedEdges };
}

/** 관리형 개발 서버가 새 포트를 받으면 저장된 URL을 현재 실행의 같은 경로에 연결한다. */
export function rebaseCapture(run: AnalysisRun, origin: string): AnalysisRun {
  const previous = new URL(run.startUrl).origin;
  const copy = structuredClone(run);
  if (previous === origin) return copy;
  function visit(value: unknown): unknown {
    if (typeof value === "string" && value.startsWith(previous + "/")) return origin + value.slice(previous.length);
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
    return value;
  }
  return visit(copy) as AnalysisRun;
}

/** 시각적 재검증만 선택하고 클릭·소스 관계의 캐시 무효화와 분리한다. */
export function needsVisualRefresh(state:AnalysisRun["screens"][number]["instances"][number]["states"][number],approved:ReadonlySet<string>,
  fixtureRevision?:string,retryFailed=false){
  if(state.access||state.readiness?.status&&state.readiness.status!=="ready"||state.dataVariant&&state.dataVariant!=="populated")return false;
  if(fixtureRevision&&state.visual?.fixtureRevision!==fixtureRevision)return true;
  if(!state.visual)return legacyImageOrigins(state,new URL(state.url).origin).some(x=>approved.has(x));
  return state.visual.retry&&state.visual.resources.some(r=>r.visible&&r.status!=="loaded"&&
    (r.status==="blocked"&&r.reason==="Image origin approval required."?approved.has(r.origin):retryFailed));
}
