import { readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { indexDataContracts } from "@app-storyboard/core/data-contracts";
import { integrationDraftSchema } from "@app-storyboard/core/plan";
import type { PlannedTarget, ProjectPlan } from "@app-storyboard/core/plan";
import { analysisRunSchema } from "@app-storyboard/core/result";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { acceptIntegration, askCodex, discoveryInstructions, integrationSources } from "./discovery.js";
import { planDataFixtures } from "./data-discovery.js";
import { inventoryProject, fingerprint } from "./inventory.js";
import { observeRun } from "./observations.js";
import { capturePlan, readPlan } from "./plan-execution.js";
import { splitSource } from "./source-batches.js";
import { graphReplays, prepareTransitionGraph, targetBranch } from "./transition-plan.js";
import type { resolveCaptureOptions } from "./config.js";

type Scope = ReturnType<typeof observeRun>[number];
type Feedback = NonNullable<NonNullable<AnalysisRun["discovery"]>["feedback"]>;
const pair = (from: string, to: string) => JSON.stringify([from, to]);

function planIdentity(plan: ProjectPlan) {
  return fingerprint(JSON.stringify({
    targets: plan.targets.map(({ id, path, expect }) => [id, path, expect]),
    transitions: plan.structure?.transitions.map(({ id, surface, operations, replay }) => [id, surface, operations, replay]),
    profiles: plan.dataProfiles?.map(({ targetId, variant, expect, fixtures, endpoint, contracts, links, deferredOperations }) =>
      [targetId, variant, expect, fixtures, endpoint, contracts, links, deferredOperations]),
  }));
}

/** 저장된 실행 기록의 제어 요소와 검증된 선행 단계를 바탕으로 다음 경로를 계획한다. */
async function refine(plan: ProjectPlan, run: AnalysisRun, scopes: Scope[], sources: Awaited<ReturnType<typeof inventoryProject>>["sources"],
  jobs: number) {
  const parts = new Map(sources.map((source) => [source.file.path, splitSource(source)]));
  const dependencies = new Map(Object.entries(plan.structure?.files ?? {}));
  const skill = await discoveryInstructions();
  const known = new Map(plan.targets.map((target) => [target.id, target]));
  const verified = new Set(run.transitions.flatMap(({ transitionId }) => transitionId ?? []));
  const confirmed = new Set(plan.structure?.transitions.filter(({ id }) => verified.has(id)).map(({ from, to }) => pair(from, to)));
  const replays = graphReplays(plan);
  const integrated = [];
  const diagnostics: string[] = [];
  for (let index = 0; index < scopes.length; index += jobs) {
    const batch = scopes.slice(index, index + jobs);
    const answers = await Promise.allSettled(batch.map(async ({ entry, observations, frames }) => {
      const children = new Set(frames.flatMap(({ targets }) => targets));
      const branch = targetBranch(plan.targets, entry.id);
      const scope = [entry, ...plan.targets.filter((target) => target.id !== entry.id && children.has(target.id)).slice(0, 8)];
      const related = observations.frames.flatMap(({ controls }) => controls.flatMap(({ source, handler, calls }) =>
        [source?.file, handler?.file, ...(calls ?? []).map(({ source }) => source?.file)]))
        .filter((file): file is string => Boolean(file));
      const files = integrationSources(scope, parts, dependencies, [...new Set(related)].slice(0, 24), 85_000);
      const prefix = new Map<string, (typeof replays)[number]["steps"]>();
      for (const replay of replays.filter(({ startUrl }) => startUrl === entry.path)) {
        for (const [stepIndex, step] of replay.steps.entries()) {
          if (!step.transitionId || !verified.has(step.transitionId) ||
              !replay.steps.slice(0, stepIndex).every(({ transitionId }) => transitionId && verified.has(transitionId))) break;
          const existing = prefix.get(step.targetId);
          if (!existing || existing.length > stepIndex + 1) prefix.set(step.targetId, replay.steps.slice(0, stepIndex + 1));
        }
      }
      const response = integrationDraftSchema.parse(await askCodex("integrate", skill + `

Runtime feedback pass. Study the observed DOM, source-backed controls, read outcomes and replay failures below. Prioritize newly rendered workflow states. Propose safe next actions on their actual controls, or correct the locator or assertion of a failed replay. Prefer the observed sourceSelector of the control whose handler opens the destination. Append >> nth=0 when the same source element appears multiple times and a representative suffices. Preserve existing IDs and verified steps. When a source state has a verifiedPrefix, supply only the new final click in scenario.steps; the runtime prepends the verified steps. Give a distinctive positive destination assertion different from the current view. If a data read is missing, identify the exact documented read at its source. Preserve unresolved relationships explicitly. Skip login writes, submissions, destructive operations, external services and already verified transitions.`, {
        entry, observations, knownTargets: plan.targets.filter(({ id }) => branch.has(id) || children.has(id))
          .map(({ id, title, path, kind, parentId, expect }) => ({ id, title, path, kind, parentId, expect })),
        knownRoutes: plan.targets.filter(({ kind }) => kind === "route").map(({ id, path, title }) => ({ id, path, title })),
        verifiedPrefixes: Object.fromEntries(prefix),
        transitions: plan.structure?.transitions.filter(({ from, role }) => role !== "hierarchy" && scope.some(({ id }) => id === from))
          .map(({ id, from, to, label, operations, execution }) => ({ id, from, to, label, operations, execution })),
        files: files.map(({ path, lines }) => ({ path, content: lines.map(({ line, text }) => `${line}\t${text}`).join("\n") })),
      }));
      return { entry, files, scope, response, prefix };
    }));
    for (const [offset, answer] of answers.entries()) {
      if (answer.status === "rejected") {
        diagnostics.push(batch[offset].entry.id + ": runtime feedback could not be analyzed. " +
          (answer.reason instanceof Error ? answer.reason.message.slice(0, 250) : ""));
        continue;
      }
      const { entry, files, scope, response, prefix } = answer.value;
      const result = acceptIntegration(response, files, scope, known);
      for (const transition of result.transitions) {
        if (confirmed.has(pair(transition.from, transition.to))) continue;
        const scenario = transition.scenario;
        const previous = prefix.get(transition.from);
        if (scenario?.steps.length === 1 && previous && entry.path) {
          scenario.startUrl = entry.path;
          const steps = previous.map(({ targetId, selector, label, expect }) => ({ targetId, selector, label, expect }));
          scenario.steps = [...steps, ...scenario.steps];
          scenario.requiresAuth ||= entry.requiresAuth;
        }
        integrated.push(transition);
      }
    }
  }
  const used = new Set(integrated.flatMap(({ from, to }) => [from, to]));
  // 새 대상은 검증된 연결이나 그 상위 계층에 실제로 쓰일 때만 계획에 남긴다.
  for (const id of used) {
    const parent = known.get(id)?.parentId;
    if (parent) used.add(parent);
  }
  const targets: PlannedTarget[] = [
    ...plan.targets, ...[...known.values()].filter(({ id }) => used.has(id) && !plan.structure?.screens[id] && !plan.targets.some((item) => item.id === id)),
  ];
  return prepareTransitionGraph({ ...plan, targets, diagnostics: [...plan.diagnostics, ...diagnostics] }, { integrated });
}

/** 분석과 실제 렌더링을 반복하고 종료 사유와 각 단계의 결과 위치를 함께 저장한다. */
export async function analyzeProject(options: ReturnType<typeof resolveCaptureOptions>, initial: ProjectPlan,
  settings: { jobs: number; maxPasses: number; endpoint?: string; explore: boolean }) {
  const { sources } = await inventoryProject(initial.projectPath, options.outputDirectory);
  const contracts = indexDataContracts(sources.map(({ file, content }) => ({ path: file.path, content })));
  const reviewed = new Set<string>();
  const dataReviewed = new Set<string>();
  const passes: Feedback["passes"] = [];
  let plan = initial;
  let stop: Feedback["stop"] = "budget";
  let best: { capture: Awaited<ReturnType<typeof capturePlan>>; run: AnalysisRun; score: number } | undefined;
  for (let pass = 1; pass <= settings.maxPasses; pass++) {
    console.error(`Rendering analysis pass ${pass}/${settings.maxPasses}.`);
    const capture = await capturePlan(options, plan, true, settings.explore, true);
    const manifest = join(capture.directory, "result.json");
    const run = analysisRunSchema.parse(JSON.parse(await readFile(manifest, "utf8")));
    plan = await readPlan(join(capture.directory, "plan.json"));
    const verified = new Set(run.transitions.flatMap(({ transitionId }) => transitionId ?? [])).size;
    const targets = run.discovery?.targets.filter(({ status }) => status === "captured").length ?? 0;
    const score = verified * 4 + targets;
    if (!best || score >= best.score) best = { capture, run, score };
    const trace = { capture: basename(capture.directory), targets, verified, reviewed: [] as string[], fixtures: [] as string[] };
    passes.push(trace);
    if (pass === settings.maxPasses) break;

    const scopes = observeRun(plan, run);
    const follow = scopes.filter(({ entry, observations }) => {
      const controls = observations.frames.flatMap(({ controls }) => controls);
      if (!controls.length && (!observations.failures.length || observations.reads.some(({ outcome }) => outcome === "blocked"))) return false;
      const signature = fingerprint(JSON.stringify([entry.id, observations.frames.map(({ targets, controls, readiness }) =>
        [targets, controls.map(({ source }) => [source?.file, source?.line]), readiness?.status]), observations.failures]));
      if (reviewed.has(signature)) return false;
      reviewed.add(signature);
      return true;
    });
    const data = scopes.filter(({ entry, observations }) => {
      const reads = observations.reads.filter(({ operation, outcome }) => contracts.has(operation) && outcome !== "auth-error");
      if (!reads.some(({ outcome }) => outcome !== "ok") &&
          !observations.frames.some(({ readiness }) => readiness?.status === "condition-unmet" && reads.length)) return false;
      const signature = fingerprint(JSON.stringify([entry.id, reads, observations.frames.map(({ readiness }) => readiness?.reasons),
        plan.dataProfiles?.filter(({ targetId }) => targetId === entry.id).map(({ variant, fixtures }) => [variant, fixtures])]));
      if (dataReviewed.has(signature)) return false;
      dataReviewed.add(signature);
      return true;
    });
    trace.reviewed = follow.map(({ entry }) => entry.id);
    trace.fixtures = data.map(({ entry }) => entry.id);
    if (!follow.length && !data.length) { stop = "stable"; break; }
    console.error(`Reviewing ${follow.length} rendered entries and planning data for ${data.length} entries.`);
    const before = planIdentity(plan);
    const startDiagnostics = plan.diagnostics.length;
    try {
      if (follow.length) plan = await refine(plan, run, follow, sources, settings.jobs);
      if (data.length) plan = await planDataFixtures(plan, options.outputDirectory, trace.fixtures, settings.endpoint, run);
    } catch (error) {
      plan.diagnostics.push("Runtime feedback stopped: " + (error instanceof Error ? error.message : String(error)));
      stop = "analysis-failed";
    }
    const messages = plan.diagnostics.slice(startDiagnostics);
    for (const message of messages) if (!best.run.discovery?.diagnostics.includes(message)) best.run.discovery?.diagnostics.push(message);
    if (stop === "analysis-failed") break;
    if (planIdentity(plan) === before) { stop = "stable"; break; }
  }
  if (!best) throw new Error("No analysis pass was captured.");
  if (best.run.discovery) {
    best.run.discovery.feedback = { passes, stop };
    const manifest = join(best.capture.directory, "result.json");
    await writeFile(manifest + ".tmp", JSON.stringify(analysisRunSchema.parse(best.run), null, 2) + "\n");
    await rename(manifest + ".tmp", manifest);
  }
  console.error(`Runtime feedback stopped after ${passes.length} pass(es): ${stop}.`);
  return best.capture;
}
