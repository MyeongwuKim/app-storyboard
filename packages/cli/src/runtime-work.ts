import { localEntryPath, routeLocation } from "@app-storyboard/core/router-location";
import type { DataProfile, PlannedScenario, PlannedTarget, ProjectPlan } from "@app-storyboard/core/plan";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { isRouteInstance } from "@app-storyboard/core/route-instance";
import { executableScenario, graphReplays } from "./transition-plan.js";

type Expectation = PlannedTarget["expect"] & { url?: string | null };

export function expectationKey({ url, visible, hidden, text }: Expectation) {
  return [url ?? null, ...[visible, hidden, text].map((items) => [...new Set(items)].sort())];
}

/** 이름이나 설명만 바뀐 재생은 같은 시도로 취급한다. */
export function scenarioExecutionKey({ startUrl, requiresAuth, steps }: PlannedScenario) {
  return JSON.stringify([startUrl, requiresAuth, steps.map(({ targetId, selector, expect }) => [targetId, selector, expectationKey(expect)])]);
}

export const dataProfileId = ({ targetId, variant }: Pick<DataProfile, "targetId" | "variant">) => JSON.stringify([targetId, variant]);

function jsonValue(text: string | null) {
  if (text === null) return null;
  try {
    return JSON.stringify(JSON.parse(text), (_key, value) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value);
  } catch { return text; }
}

/** 후속 화면에서만 소비하는 데이터는 진입 화면의 재검증 입력에서 제외한다. */
export function entryOperations(profile: DataProfile) {
  const deferred = new Set([...profile.deferredOperations ?? [], ...profile.links.filter(({ fromOperation, toOperation }) =>
    fromOperation !== toOperation).map(({ toOperation }) => toOperation)]);
  return new Set(profile.fixtures.map(({ operation }) => operation).filter((operation) => !deferred.has(operation)));
}

/** 실제 계약·응답·참조 값의 변경만 해당 조회의 실행 지문에 포함한다. */
export function operationKeys(profile: DataProfile) {
  return new Map(profile.contracts.map(({ operation, endpoint, document, get, documentHash }) => [operation, JSON.stringify([
    endpoint ?? profile.endpoint, document, get, documentHash,
    profile.fixtures.filter((fixture) => fixture.operation === operation).map(({ status, json, variables }) => [status, jsonValue(json), jsonValue(variables)]),
    profile.links.filter(({ fromOperation, toOperation }) => fromOperation === operation || toOperation === operation)
      .map(({ fromOperation, fromPointer, toOperation, toPointer, valueIn }) =>
        JSON.stringify([fromOperation, fromPointer, toOperation, toPointer, valueIn])).sort(),
  ])]));
}

/** 브라우저 입력에 영향을 주는 Mock 조건만 비교한다. 설명과 코드 근거는 별도로 보존한다. */
export function profileExecutionKey(profile: DataProfile, operations?: ReadonlySet<string>) {
  const keys = operationKeys(profile);
  return JSON.stringify([expectationKey(profile.expect), profile.endpoint,
    [...keys].filter(([operation]) => !operations || operations.has(operation)).sort(([a], [b]) => a.localeCompare(b)),
    [...profile.deferredOperations ?? []].filter((operation) => !operations || operations.has(operation)).sort()]);
}

type WorkKind = "entries" | "scenarios" | "profiles";
export type CaptureFocus = Record<WorkKind, ReadonlySet<string>>;

/** 실제 링크에서 확인한 한 주소로만 동적 라우트의 매개변수를 채운다. */
export function observedEntries(plan: ProjectPlan, run?: AnalysisRun) {
  const concrete = new Map<string, string>();
  if (!run) return concrete;
  const templates = new Set(plan.targets.flatMap(({ kind, path }) => kind === "route" && path ? [path] : []));
  const captured = new Set(run.discovery?.targets.filter(({ status }) => status === "captured").map(({ path }) => path));
  const origin = new URL(run.startUrl).origin;
  for (const screen of run.screens ?? []) {
    if (screen.routing?.status !== "matched" || !templates.has(screen.pathname) || captured.has(screen.pathname)) continue;
    const instance = screen.instances.find(({ states, initialStateId }) => states.some(({ id, access, readiness }) =>
      id === initialStateId && !access && readiness?.status === "ready"));
    const url = instance && new URL(instance.url);
    if (url?.origin === origin && isRouteInstance(screen.pathname, routeLocation(url).pathname) && !concrete.has(screen.pathname)) {
      concrete.set(screen.pathname, localEntryPath(url));
    }
  }
  for (const { url, links } of run.candidates ?? []) {
    const address = new URL(url);
    if (address.origin !== origin || !links.length || templates.has(routeLocation(address).pathname)) continue;
    const match = [...templates].filter((path) => isRouteInstance(path, routeLocation(address).pathname));
    if (match.length === 1 && !concrete.has(match[0]) && !captured.has(match[0])) {
      concrete.set(match[0], localEntryPath(address));
    }
  }
  return concrete;
}

/** 진입 URL, 재생 단계 또는 Mock 입력이 새로 생긴 작업만 다음 패스에 전달한다. */
export function runtimeWork(plan: ProjectPlan, authenticated: boolean, observed?: AnalysisRun) {
  const allowed = ({ requiresAuth }: { requiresAuth: boolean }) => authenticated || !requiresAuth;
  const targets = new Map(plan.targets.map((target) => [target.id, target]));
  const concrete = observedEntries(plan, observed);
  const entries = plan.targets.filter((target) => target.kind === "route" && target.path &&
    (!/[:*]/.test(target.path.split(/[?#]/, 1)[0]) || concrete.has(target.path)) &&
    !plan.structure?.screens[target.id]?.preview && allowed(target));
  const paths = new Set(entries.map(({ path }) => path));
  const blockedPaths = new Set(plan.targets.filter((target) => !allowed(target) || plan.structure?.screens[target.id]?.preview)
    .map(({ path }) => path));
  const profiles = (plan.dataProfiles ?? []).filter(({ targetId }) => paths.has(targets.get(targetId)?.path ?? null));
  const populated = new Map(profiles.filter(({ variant }) => variant === "populated").map((profile) =>
    [targets.get(profile.targetId)?.path, profile]));
  const operations = new Map(plan.structure?.transitions.map(({ id, operations }) => [id, operations]));
  const work: { kind: WorkKind; id: string; signature: string }[] = [];
  for (const { id, path, expect } of entries) work.push({ kind: "entries", id,
    signature: JSON.stringify(["entry", concrete.get(path!) ?? path, expectationKey(expect), populated.has(path) ? profileExecutionKey(populated.get(path)!, entryOperations(populated.get(path)!)) : undefined]) });
  for (const profile of profiles) {
    const id = dataProfileId(profile);
    work.push({ kind: "profiles", id, signature: JSON.stringify(["profile", id, profileExecutionKey(profile)]) });
  }
  for (const replay of graphReplays(plan)) {
    if (!allowed(replay) || blockedPaths.has(replay.startUrl) || !executableScenario(replay, targets) ||
        replay.steps.some(({ targetId }) => !allowed(targets.get(targetId)!))) continue;
    work.push({ kind: "scenarios", id: replay.id, signature: JSON.stringify(["scenario", scenarioExecutionKey(replay),
      replay.dataTargetId, (() => {
        const profile = populated.get(replay.startUrl);
        if (!profile) return;
        const needed = replay.steps.map(({ transitionId }) => operations.get(transitionId ?? ""));
        if (needed.some((names) => !names?.length)) return profileExecutionKey(profile);
        return profileExecutionKey(profile, new Set([...entryOperations(profile), ...needed.flatMap((names) => names ?? [])]));
      })(),
      replay.steps.map(({ transitionId }) => [...operations.get(transitionId ?? "") ?? []].sort())]) });
  }
  return work;
}

export function focusWork(work: ReturnType<typeof runtimeWork>, attempted: ReadonlySet<string>) {
  const next = { entries: new Set<string>(), scenarios: new Set<string>(), profiles: new Set<string>() };
  for (const { kind, id, signature } of work) if (!attempted.has(signature)) next[kind].add(id);
  return next.entries.size || next.scenarios.size || next.profiles.size ? next : undefined;
}
