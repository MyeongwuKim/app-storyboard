import { readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { indexDataContracts, observedReadContract } from "@app-storyboard/core/data-contracts";
import { integrationDraftSchema, planSchema } from "@app-storyboard/core/plan";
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
import type { AnalysisCache, SavedRun } from "./analysis-cache.js";
import { reuseRendering } from "./render-reuse.js";
import { focusWork, runtimeWork } from "./runtime-work.js";
import type { CaptureFocus } from "./runtime-work.js";

type Scope = ReturnType<typeof observeRun>[number];
type Feedback = NonNullable<NonNullable<AnalysisRun["discovery"]>["feedback"]>;
const pair = (from: string, to: string) => JSON.stringify([from, to]);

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
  const observedEdges = new Map(run.discovery?.structure?.transitions.map((edge) => [edge.id, edge.execution]));
  const integrated = [];
  const diagnostics: string[] = [];
  const failed = new Set<string>();
  for (let index = 0; index < scopes.length; index += jobs) {
    const batch = scopes.slice(index, index + jobs);
    const answers = await Promise.allSettled(batch.map(async ({ entry, observations, frames }) => {
      const children = new Set(frames.flatMap(({ targets }) => targets));
      const branch = targetBranch(plan.targets, entry.id);
      const pending = plan.structure?.transitions.filter(({ id, from, role }) =>
        role !== "hierarchy" && (branch.has(from) || children.has(from)) && !verified.has(id)) ?? [];
      const scope = [entry, ...plan.targets.filter((target) => target.id !== entry.id && children.has(target.id)).slice(0, 8)];
      const related = observations.frames.flatMap(({ controls }) => controls.flatMap(({ source, handler, calls }) =>
        [source?.file, handler?.file, ...(calls ?? []).map(({ source }) => source?.file)]))
        .filter((file): file is string => Boolean(file));
      const destinations = new Set(pending.map(({ to }) => to));
      const missing = plan.targets.filter(({ id }) => destinations.has(id) && !children.has(id)).slice(0, 8);
      const files = integrationSources([...scope, ...missing], parts, dependencies, [...new Set(related)].slice(0, 24), 85_000);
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

Runtime feedback pass. Study the observed DOM, source-backed controls, clicks, read outcomes and replay failures below. Use observed clicks to connect the actual sources and destinations. Treat direct routes and corresponding click paths separately. Prioritize newly rendered workflow states. Propose safe next actions on their actual controls, or correct the locator or assertion of a failed replay. Prefer the observed sourceSelector of the control whose handler opens the destination. Append >> nth=0 when the same source element appears multiple times and a representative suffices. Preserve existing IDs and verified steps. When a source state has a verifiedPrefix, supply only the new final click in scenario.steps; the runtime prepends the verified steps. Give a distinctive positive destination assertion different from the current view. If a data read is missing, identify the exact documented read at its source. Preserve unresolved relationships explicitly. Skip login writes, submissions, destructive operations, external services and already verified transitions.`, {
        entry, observations, knownTargets: plan.targets.filter(({ id }) => branch.has(id) || children.has(id) || destinations.has(id))
          .map(({ id, title, path, kind, parentId, expect }) => ({ id, title, path, kind, parentId, expect })),
        knownRoutes: plan.targets.filter(({ kind }) => kind === "route").map(({ id, path, title }) => ({ id, path, title })),
        verifiedPrefixes: Object.fromEntries(prefix),
        unresolved: pending.slice(0, 16).map(({ id, from, to, operations, execution }) =>
          ({ from, to, operations, reason: (observedEdges.get(id)?.reason ?? execution?.reason)?.slice(0, 320) })),
        transitions: plan.structure?.transitions.filter(({ from, role }) => role !== "hierarchy" && scope.some(({ id }) => id === from))
          .map(({ id, from, to, label, operations, execution }) => ({ id, from, to, label, operations, execution })),
        files: files.map(({ path, lines }) => ({ path, content: lines.map(({ line, text }) => `${line}\t${text}`).join("\n") })),
      }));
      return { entry, files, scope, response, prefix };
    }));
    for (const [offset, answer] of answers.entries()) {
      if (answer.status === "rejected") {
        failed.add(batch[offset].entry.id);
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
  return { plan: prepareTransitionGraph({ ...plan, targets, diagnostics: [...plan.diagnostics, ...diagnostics] }, { integrated }), failed };
}

/** 분석과 실제 렌더링을 반복하고 종료 사유와 각 단계의 결과 위치를 함께 저장한다. */
export async function analyzeProject(options: ReturnType<typeof resolveCaptureOptions>, initial: ProjectPlan,
  settings: { jobs: number; maxPasses: number; endpoint?: string; explore: boolean; reuse?: ReturnType<typeof reuseRendering>;
    cache?: { store: AnalysisCache; key: string; input?: string } }) {
  const { sources } = await inventoryProject(initial.projectPath, options.outputDirectory);
  const contracts = indexDataContracts(sources.map(({ file, content }) => ({ path: file.path, content })), initial.projectPath);
  const reviewed = new Set<string>();
  const dataReviewed = new Set<string>();
  const attempted = new Set<string>();
  const passes: Feedback["passes"] = [];
  let plan = initial;
  let stop: Feedback["stop"] = "budget";
  let best: { capture: Awaited<ReturnType<typeof capturePlan>>; run: AnalysisRun; score: number } | undefined;
  const cache = settings.cache;
  const key = cache && cache.key + "-checkpoint";
  const score = (run: AnalysisRun) => ({
    verified: new Set(run.transitions.flatMap(({ transitionId }) => transitionId ?? [])).size,
    targets: run.discovery?.targets.filter(({ status }) => status === "captured").length ?? 0,
  });
  let restored: SavedRun | undefined;
  let previous: SavedRun | undefined;
  let focus: CaptureFocus | undefined;
  let passCount = 0;
  const authenticated = Boolean(options.storageStatePath);
  const input = cache?.input ?? fingerprint(JSON.stringify(planSchema.parse(initial)));
  if (cache && key) {
    const saved = await cache.store.resumeState(key) as { input?: string; plan?: unknown; best?: string; passes?: Feedback["passes"];
      reviewed?: string[]; dataReviewed?: string[]; attempted?: string[]; prepared?: boolean; stop?: Feedback["stop"] } | undefined;
    if (saved?.input === input && Array.isArray(saved.passes) &&
        Array.isArray(saved.reviewed) && Array.isArray(saved.dataReviewed)) {
      const pending = planSchema.safeParse(saved.plan);
      const [winner, last] = await Promise.all([cache.store.capture(saved.best), cache.store.capture(saved.passes.at(-1)?.capture)]);
      if (winner && last && pending.success && pending.data.projectPath === initial.projectPath) {
        plan = pending.data;
        passes.push(...saved.passes);
        const { targets, verified } = score(winner.run);
        best = { capture: { directory: winner.directory, failures: [] }, run: winner.run, score: verified * 4 + targets };
        if (!saved.prepared) restored = last;
        previous = last;
        if (saved.stop === "stable") stop = saved.stop;
        for (const signature of saved.reviewed) reviewed.add(signature);
        for (const signature of saved.dataReviewed) dataReviewed.add(signature);
        for (const signature of saved.attempted ?? runtimeWork(last.plan, authenticated).map(({ signature }) => signature)) attempted.add(signature);
        if (!restored) focus = focusWork(runtimeWork(plan, authenticated, last.run), attempted);
        console.error(`Resumed after ${passes.length} completed rendering pass(es).`);
      }
    }
  }
  async function checkpoint(prepared = false, done = false) {
    if (cache && key && best) await cache.store.writeState(key, { input, plan, prepared, stop: done ? stop : undefined,
      best: basename(best.capture.directory), passes, attempted: [...attempted], reviewed: [...reviewed], dataReviewed: [...dataReviewed] });
  }
  while (stop !== "stable") {
    let run: AnalysisRun;
    let trace: Feedback["passes"][number];
    if (restored) {
      run = restored.run;
      trace = passes.at(-1)!;
      restored = undefined;
    } else {
      if (previous && !focus) { stop = "stable"; break; }
      passCount++;
      console.error(`Rendering analysis pass ${passCount}/${settings.maxPasses}.`);
      if (focus) console.error(`Verifying revised work: ${focus.entries.size} entries, ${focus.scenarios.size} scenarios, ${focus.profiles.size} data profiles.`);
      const carried = previous ? reuseRendering(plan, previous, true) : settings.reuse;
      const retained = previous ? carried?.app.run.screens.reduce((total, screen) => total +
        screen.instances.reduce((count, instance) => count + instance.states.length, 0), 0) ?? 0 : 0;
      const observed = previous?.run ?? settings.reuse?.app.run;
      const work = runtimeWork(plan, authenticated, observed);
      const capture = await capturePlan({ ...options, limits: { ...options.limits, maxNodes: options.limits.maxNodes + retained } },
        plan, !focus, settings.explore, true, carried, focus);
      const manifest = join(capture.directory, "result.json");
      run = analysisRunSchema.parse(JSON.parse(await readFile(manifest, "utf8")));
      plan = await readPlan(join(capture.directory, "plan.json"));
      for (const { signature } of [...work, ...runtimeWork(plan, authenticated, observed)]) attempted.add(signature);
      previous = { directory: capture.directory, plan, run };
      const { verified, targets } = score(run);
      const value = verified * 4 + targets;
      if (!best || value >= best.score) best = { capture, run, score: value };
      trace = { capture: basename(capture.directory), targets, verified, reviewed: [], fixtures: [] };
      passes.push(trace);
      await checkpoint();
    }
    if (passCount === settings.maxPasses) break;

    const scopes = observeRun(plan, run);
    const followKeys = new Map<string, string>();
    const dataKeys = new Map<string, string>();
    const follow = scopes.filter(({ entry, observations }) => {
      const controls = observations.frames.flatMap(({ controls }) => controls);
      if (!controls.length && (!observations.failures.length || observations.reads.some(({ outcome }) => outcome === "blocked"))) return false;
      const signature = fingerprint(JSON.stringify([entry.id, observations.frames.map(({ targets, controls, readiness }) =>
        [targets, controls.map(({ source }) => [source?.file, source?.line]), readiness?.status]), observations.failures,
        observations.clicks]));
      if (reviewed.has(signature)) return false;
      followKeys.set(entry.id, signature);
      return true;
    });
    const data = scopes.filter(({ entry, observations }) => {
      const reads = observations.reads.filter(({ operation, outcome, documentHash, queryKeys }) =>
        outcome !== "auth-error" && (documentHash || observedReadContract(contracts, operation, queryKeys)));
      if (!reads.some(({ outcome }) => outcome !== "ok") &&
          !observations.frames.some(({ readiness }) => readiness?.status === "condition-unmet" && reads.length)) return false;
      const outcomes = run.discovery?.dataProfiles?.filter(({ targetId }) => targetId === entry.id)
        .map(({ variant, status }) => [variant, status]);
      const signature = fingerprint(JSON.stringify([entry.id, reads, observations.frames.map(({ readiness }) => readiness?.status), outcomes]));
      if (dataReviewed.has(signature)) return false;
      dataKeys.set(entry.id, signature);
      return true;
    });
    for (const { entry, observations } of scopes) {
      if (!observations.reads.some(({ outcome, operation, documentHash, queryKeys }) =>
        outcome === "blocked" && !documentHash && !observedReadContract(contracts, operation, queryKeys))) continue;
      const message = entry.id + ": A blocked read has no verified response contract. Register a local test read or a fixture for it.";
      const messages = best?.run.discovery?.diagnostics;
      if (messages && !messages.includes(message)) messages.push(message);
    }
    if (follow.length || data.length) console.error(`Reviewing ${follow.length} rendered entries and planning data for ${data.length} entries.`);
    const startDiagnostics = plan.diagnostics.length;
    try {
      if (follow.length) {
        const result = await refine(plan, run, follow, sources, settings.jobs);
        plan = result.plan;
        for (const [id, signature] of followKeys) if (!result.failed.has(id)) {
          trace.reviewed.push(id);
          reviewed.add(signature);
        }
        if (result.failed.size) stop = "analysis-failed";
      }
      if (data.length) {
        const diagnosticStart = plan.diagnostics.length;
        const selected = data.map(({ entry }) => entry.id);
        plan = await planDataFixtures(plan, options.outputDirectory, selected, settings.endpoint, run);
        const errors = plan.diagnostics.slice(diagnosticStart);
        const finished = selected.filter((id) => !errors.some((message) => message.startsWith(id + ": Codex ")));
        trace.fixtures = [...new Set([...trace.fixtures, ...finished])];
        for (const id of finished) dataReviewed.add(dataKeys.get(id)!);
        if (finished.length !== selected.length) stop = "analysis-failed";
      }
    } catch (error) {
      plan.diagnostics.push("Runtime feedback stopped: " + (error instanceof Error ? error.message : String(error)));
      stop = "analysis-failed";
    }
    const messages = plan.diagnostics.slice(startDiagnostics);
    for (const message of messages) if (!best?.run.discovery?.diagnostics.includes(message)) best?.run.discovery?.diagnostics.push(message);
    focus = focusWork(runtimeWork(plan, authenticated, run), attempted);
    if (!focus && stop === "analysis-failed") {
      // 성공한 검토는 저장하고 같은 캡처를 바탕으로 실패한 항목을 다음 실행에서 이어간다.
      trace.reviewed = [...new Set(trace.reviewed)];
      await checkpoint();
      break;
    }
    if (!focus) {
      stop = "stable";
      if (follow.length || data.length) best?.run.discovery?.diagnostics.push("Runtime feedback found no new executable entry, replay or data change.");
      break;
    }
    stop = "budget";
    await checkpoint(true);
  }
  if (stop !== "analysis-failed") await checkpoint(stop === "stable", true);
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
