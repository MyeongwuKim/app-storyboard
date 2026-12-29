import { analysisLog, reportProgress, reportStage } from "./progress.js";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { captureScope } from "@app-storyboard/core/capture-session";
import { observedReadContract } from "@app-storyboard/core/data-contracts";
import { integrationDraftSchema, planSchema } from "@app-storyboard/core/plan";
import type { PlannedTarget, ProjectPlan } from "@app-storyboard/core/plan";
import { coverageReport } from "@app-storyboard/core/exploration-stats";
import { analysisRunSchema } from "@app-storyboard/core/result";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { acceptIntegration, askCodex, discoveryInstructions, integrationSources } from "./discovery.js";
import { dataTargetsFromRun, planDataFixtures } from "./data-discovery.js";
import { inventoryProject, fingerprint } from "./inventory.js";
import { compactObservations, observeRun } from "./observations.js";
import { mergeRecoveredClicks, recoverEntries } from "./entry-recovery.js";
import { capturePlan, readPlan } from "./plan-execution.js";
import { splitSource } from "./source-batches.js";
import { graphReplays, prepareTransitionGraph, targetBranch } from "./transition-plan.js";
import type { resolveCaptureOptions } from "./config.js";
import { openAnalysisCache, writeAnalysisResult, type AnalysisCache, type SavedRun } from "./analysis-cache.js";
import { reuseRendering } from "./render-reuse.js";
import { verifyCachedCapture } from "./visual-refresh.js";
import { recoveredTestReads } from "./read-recovery.js";
import type { AuthConnection } from "@app-storyboard/core/auth-browser";
import { focusWork, runtimeWork, scenarioExecutionKey } from "./runtime-work.js";
import type { CaptureFocus } from "./runtime-work.js";
import { openContractIndex } from "./analysis-contracts.js";
import type { ContractIndex } from "./analysis-contracts.js";
import type { InventorySource } from "./inventory.js";

type Scope = ReturnType<typeof observeRun>[number];
type Feedback = NonNullable<NonNullable<AnalysisRun["discovery"]>["feedback"]>;
const hasDeferredEvents = (run?: AnalysisRun) => run?.exploration?.events?.some(({ status }) => status === "deferred") ?? false;
const pair = (from: string, to: string) => JSON.stringify([from, to]);

/** 게스트 피드백은 실행 예산 대신 캡처 조건·소스와 실제 요청으로 재사용한다. 로그인 실행은 원래 세션 캐시에 한정한다. */
export async function feedbackCache(options: ReturnType<typeof resolveCaptureOptions>, source: string, store?: AnalysisCache) {
  if (!store || !source || options.storageStatePath) return store;
  return openAnalysisCache(options.outputDirectory, options.projectPath, {
    phase: "runtime-feedback", source, scope: captureScope(options), imageOrigins: options.network.imageOrigins,
    mode: options.explorationMode, starts: options.startUrls.map(url => url.href),
  }, store.full, store.engine);
}

/** 저장된 실행 기록의 제어 요소와 검증된 선행 단계를 바탕으로 다음 경로를 계획한다. */
async function refine(plan: ProjectPlan, run: AnalysisRun, scopes: Scope[], sources: Awaited<ReturnType<typeof inventoryProject>>["sources"],
  jobs: number, contracts: ReturnType<ContractIndex>, cache?: AnalysisCache) {
  const parts = new Map(sources.map((source) => [source.file.path, splitSource(source)]));
  const dependencies = new Map(Object.entries(plan.structure?.files ?? {}));
  // 런타임 검토에는 소스 전용 출력 지침을 섞지 않는다. 인증·개인정보 보호 지침은 유지한다.
  const skill = (await discoveryInstructions()).replace(/^## Source wireframes\n[\s\S]*?(?=^## CLI execution$)/m, "");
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
      const unresolved = pending.slice(0, 16);
      const listed = new Set(unresolved.map(({ id }) => id));
      const prefix = new Map<string, (typeof replays)[number]["steps"]>();
      for (const replay of replays.filter(({ startUrl }) => startUrl === entry.path)) {
        for (const [stepIndex, step] of replay.steps.entries()) {
          if (!step.transitionId || !verified.has(step.transitionId) ||
              !replay.steps.slice(0, stepIndex).every(({ transitionId }) => transitionId && verified.has(transitionId))) break;
          const existing = prefix.get(step.targetId);
          if (!existing || existing.length > stepIndex + 1) prefix.set(step.targetId, replay.steps.slice(0, stepIndex + 1));
        }
      }
      const instructions = skill + `

Runtime feedback pass. Use the observed controls, clicks and read failures to confirm destinations or propose the next safe action. A control or click's evidenceIndex refers to observations.controlEvidence (zero-based source, handler and calls). Keep direct entries distinct from click paths. Prioritize unverified states. Preserve IDs and verified steps. Prefer the observed sourceSelector and use >> nth=0 for a representative repeated control. When verifiedPrefix is supplied, return only the new click. Give each click a distinctive positive destination assertion. Name missing documented reads and unresolved conditions. Skip login, writes, submissions and external services.`;
      const input = {
        entry, observations: compactObservations(observations, contracts, files),
        knownTargets: plan.targets.filter(({ id }) => branch.has(id) || children.has(id) || destinations.has(id))
          .map(({ id, title, path, kind, parentId, expect }) => ({ id, title, path, kind, parentId, expect })),
        knownRoutes: plan.targets.filter(({ id, kind, path }) => kind === "route" && (
          branch.has(id) || children.has(id) || destinations.has(id) || path && files.some(({ lines }) =>
            lines.some(({ text }) => text.includes(JSON.stringify(path)) || text.includes("'" + path + "'") || text.includes("`" + path + "`"))))).map(({ id, path, title }) => ({ id, path, title })),
        verifiedPrefixes: Object.fromEntries(prefix),
        unresolved: unresolved.map(({ id, from, to, label, operations, execution }) =>
          ({ id, from, to, label, operations, observed: observedEdges.get(id)?.status, reason: execution?.reason?.slice(0, 320) })),
        transitions: plan.structure?.transitions.filter(({ id, from, role }) =>
          role !== "hierarchy" && !verified.has(id) && !listed.has(id) && scope.some(({ id }) => id === from))
          .map(({ id, from, to, label, operations, execution }) => ({ id, from, to, label, operations, execution })),
        files: files.map(({ path, lines }) => ({ path, content: lines.map(({ line, text }) => `${line}\t${text}`).join("\n") })),
      };
      const ask = async () => integrationDraftSchema.parse(await askCodex("integrate", instructions, input));
      const response = await (cache?.remembered(JSON.stringify(["runtime-feedback", instructions, input]), integrationDraftSchema.parse,
        ask, (answer) => {
          const accepted = acceptIntegration(answer, files, scope, new Map(known));
          return accepted.reviewed.includes(entry.id) || accepted.transitions.length > 0;
        }) ?? ask());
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
    sources?: InventorySource[]; resumePending?: boolean; connection?: AuthConnection; cache?: { store: AnalysisCache; key: string; input?: string } }) {
  reportStage("data", "running", "Index source-backed API contracts");
  const sources = settings.sources ?? (await inventoryProject(initial.projectPath, options.outputDirectory)).sources;
  const contractIndex = await openContractIndex(initial.projectPath, sources, options.outputDirectory, settings.cache?.store.full);
  reportStage("data", "done");
  const reviewed = new Set<string>();
  const dataReviewed = new Set<string>();
  // 일시적인 AI 실패는 같은 실행의 동일 근거로 재시도하지 않는다. 새 analyze에서는 다시 확인한다.
  const failedReviews = new Set<string>();
  const failedData = new Set<string>();
  const attempted = new Set<string>();
  const passes: Feedback["passes"] = [];
  let plan = initial;
  let stop: Feedback["stop"] = "budget";
  let best: { capture: Awaited<ReturnType<typeof capturePlan>>; run: AnalysisRun; score: number } | undefined;
  const cache = settings.cache;
  const key = cache && cache.key + "-checkpoint";
  let reviewCache: AnalysisCache | undefined;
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
      const lastName = saved.passes.at(-1)?.capture;
      const lastRun = cache.store.capture(lastName);
      const [winner, last] = await Promise.all([saved.best === lastName ? lastRun : cache.store.capture(saved.best), lastRun]);
      for (const entry of new Set([winner, last])) {
        if (entry && (options.isolatedExploration || entry.run.isolatedExploration)) await verifyCachedCapture(options, entry);
      }
      const recovered = !options.isolatedExploration && last ? await recoveredTestReads(last.run, options, settings.connection) : undefined;
      if (last && recovered?.size) {
        // 실패한 연결은 완료된 패스로 소비하지 않고 유효한 프레임만 다음 렌더에 전달한다.
        settings.reuse = reuseRendering(initial, last, false, recovered);
        plan = settings.reuse.plan;
        analysisLog("The test API connection recovered. Rechecking affected capture branches.");
      } else if (winner && last && pending.success && pending.data.projectPath === initial.projectPath) {
        plan = pending.data;
        passes.push(...saved.passes);
        const { targets, verified } = score(winner.run);
        best = { capture: { directory: winner.directory, failures: [] }, run: winner.run, score: verified * 4 + targets };
        if (!saved.prepared) restored = last;
        previous = last;
        if (saved.stop === "stable") {
          if (settings.resumePending && last.run.exploration?.completion === "partial") restored = last;
          else stop = saved.stop;
        }
        for (const signature of saved.reviewed) reviewed.add(signature);
        for (const signature of saved.dataReviewed) dataReviewed.add(signature);
        for (const signature of saved.attempted ?? runtimeWork(last.plan, authenticated).map(({ signature }) => signature)) attempted.add(signature);
        if (!restored) focus = focusWork(runtimeWork(plan, authenticated, last.run), attempted);
        reportProgress({ type: "checkpoint", path: cache.store.path(key) });
        reportStage("render", "reused", `${passes.length} saved rendering passes`);
        analysisLog(`Resumed after ${passes.length} completed rendering pass(es).`);
      }
    }
  }
  async function checkpoint(prepared = false, done = false) {
    if (!cache || !key || !best) return;
    await cache.store.writeState(key, { input, plan, prepared, stop: done ? stop : undefined,
      best: basename(best.capture.directory), passes, attempted: [...attempted], reviewed: [...reviewed], dataReviewed: [...dataReviewed] });
    reportProgress({ type: "checkpoint", path: cache.store.path(key) });
  }
  while (stop !== "stable") {
    let run: AnalysisRun;
    let trace: Feedback["passes"][number];
    if (restored) {
      run = restored.run;
      trace = passes.at(-1)!;
      restored = undefined;
    } else {
      if (previous && !focus && !hasDeferredEvents(previous.run)) { stop = "stable"; break; }
      passCount++;
      reportStage("data", "running", "Prepare the rendering pass");
      reportProgress({ type: "metrics", values: {
        rendering: { pass: passCount, budget: settings.maxPasses, retries: passes.length },
      } });
      analysisLog(`Rendering analysis pass ${passCount}/${settings.maxPasses}.`);
      if (focus) analysisLog(`Verifying revised work: ${focus.entries.size} entries, ${focus.scenarios.size} scenarios, ${focus.profiles.size} data profiles.`);
      const carried = previous ? reuseRendering(plan, previous, true) : settings.reuse;
      const retained = carried?.app.run.screens.reduce((total, screen) => total +
        screen.instances.reduce((count, instance) => count + instance.states.length, 0), 0) ?? 0;
      const observed = previous?.run ?? settings.reuse?.app.run;
      const work = runtimeWork(plan, authenticated, observed);
      const capture = await capturePlan({ ...options, limits: { ...options.limits, maxNodes: options.limits.maxNodes + retained } },
        plan, !focus, settings.explore, true, carried, focus, contractIndex);
      const manifest = join(capture.directory, "result.json");
      run = analysisRunSchema.parse(JSON.parse(await readFile(manifest, "utf8")));
      run.transitions = mergeRecoveredClicks(run.transitions);
      plan = await readPlan(join(capture.directory, "plan.json"));
      for (const { signature } of [...work, ...runtimeWork(plan, authenticated, observed)]) attempted.add(signature);
      previous = { directory: capture.directory, plan, run };
      const { verified, targets } = score(run);
      const value = verified * 4 + targets;
      if (!best || value >= best.score) best = { capture, run, score: value };
      trace = { capture: basename(capture.directory), targets, verified, reviewed: [], fixtures: [], captureMetrics: run.captureMetrics };
      if (run.captureMetrics) analysisLog("Browser metrics: " + JSON.stringify(run.captureMetrics));
      passes.push(trace);
      await checkpoint();
      reportStage("render", "done");
    }
    if (passCount === settings.maxPasses) break;

    reportStage("review", "running", "Inspect rendered screens and follow-up paths");
    const scopes = observeRun(plan, run);
    const documents = new Set(scopes.flatMap(({ observations }) => observations.reads.flatMap(({ documentHash }) => documentHash ?? [])));
    const contracts = contractIndex(documents);
    const dataTargets = new Set(dataTargetsFromRun(run));
    const followKeys = new Map<string, string>();
    const dataKeys = new Map<string, string>();
    let waitingForRetry = false;
    const follow = scopes.filter(({ entry, observations }) => {
      const controls = observations.frames.flatMap(({ controls }) => controls);
      if (!controls.length && (!observations.failures.length || observations.reads.some(({ outcome }) => outcome === "blocked"))) return false;
      const branch = targetBranch(plan.targets, entry.id);
      const replay = plan.structure?.transitions.filter(({ role, from }) => role !== "hierarchy" && branch.has(from))
        .map(({ from, to, operations, replay }) => [from, to, operations, replay?.map(scenarioExecutionKey)]);
      const signature = fingerprint(JSON.stringify([entry.id, observations, replay]));
      if (failedReviews.has(signature)) { waitingForRetry = true; return false; }
      if (reviewed.has(signature)) return false;
      followKeys.set(entry.id, signature);
      return true;
    });
    const data = scopes.filter(({ entry, observations }) => {
      const reads = observations.reads.filter(({ operation, outcome, documentHash, queryKeys }) =>
        outcome !== "auth-error" && (documentHash || observedReadContract(contracts, operation, queryKeys)));
      if (!dataTargets.has(entry.id) && !reads.some(({ outcome }) => outcome !== "ok") &&
          !observations.frames.some(({ readiness }) => readiness?.status === "condition-unmet" && reads.length)) return false;
      const outcomes = run.discovery?.dataProfiles?.filter(({ targetId }) => targetId === entry.id)
        .map(({ variant, status }) => [variant, status]);
      const signature = fingerprint(JSON.stringify([entry.id, reads, observations.frames.map(({ readiness }) => readiness?.status), outcomes]));
      if (failedData.has(signature)) { waitingForRetry = true; return false; }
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
    if (follow.length || data.length) analysisLog(`Reviewing ${follow.length} rendered entries and planning data for ${data.length} entries.`);
    if (follow.length || data.length) reportStage("review", "running", `Review ${follow.length} entries and ${data.length} data dependencies`);
    const startDiagnostics = plan.diagnostics.length;
    if (waitingForRetry) stop = "analysis-failed";
    try {
      if (follow.length) {
        reviewCache ??= await feedbackCache(options, initial.inventory.fingerprint, cache?.store);
        const result = await refine(plan, run, follow, sources, settings.jobs, contracts, reviewCache);
        plan = result.plan;
        for (const [id, signature] of followKeys) {
          if (result.failed.has(id)) failedReviews.add(signature);
          else { trace.reviewed.push(id); reviewed.add(signature); }
        }
        if (result.failed.size) stop = "analysis-failed";
      }
      if (data.length) {
        reportStage("data", "running", "Fill missing data from observed reads");
        const diagnosticStart = plan.diagnostics.length;
        const selected = data.map(({ entry }) => entry.id);
        plan = await planDataFixtures(plan, options.outputDirectory, selected, settings.endpoint, run,
          { sources, contractIndex, jobs: settings.jobs, cache: settings.cache?.store });
        const errors = plan.diagnostics.slice(diagnosticStart);
        const finished = selected.filter((id) => !errors.some((message) => message.startsWith(id + ": Codex ")));
        trace.fixtures = [...new Set([...trace.fixtures, ...finished])];
        for (const [id, signature] of dataKeys) {
          if (finished.includes(id)) dataReviewed.add(signature);
          else failedData.add(signature);
        }
        if (finished.length !== selected.length) stop = "analysis-failed";
        reportStage("data", finished.length === selected.length ? "done" : "partial");
        reportStage("review", "running", "Check whether the corrections can be verified");
      }
    } catch (error) {
      plan.diagnostics.push("Runtime feedback stopped: " + (error instanceof Error ? error.message : String(error)));
      stop = "analysis-failed";
    }
    const recovered = settings.explore ? recoverEntries(plan, run, authenticated) : [];
    if (recovered.length) {
      plan = prepareTransitionGraph(plan, { recovered });
      analysisLog(`Rechecking ${recovered.length} missing entries using source-backed observed clicks.`);
    }
    const messages = plan.diagnostics.slice(startDiagnostics);
    for (const message of messages) if (!best?.run.discovery?.diagnostics.includes(message)) best?.run.discovery?.diagnostics.push(message);
    focus = focusWork(runtimeWork(plan, authenticated, run), attempted);
    if (!focus && !hasDeferredEvents(run) && stop === "analysis-failed") {
      // 성공한 검토는 저장하고 같은 캡처를 바탕으로 실패한 항목을 다음 실행에서 이어간다.
      trace.reviewed = [...new Set(trace.reviewed)];
      await checkpoint();
      break;
    }
    if (!focus && !hasDeferredEvents(run)) {
      stop = "stable";
      if (follow.length || data.length) best?.run.discovery?.diagnostics.push("Runtime feedback found no new executable entry, replay or data change.");
      break;
    }
    stop = "budget";
    await checkpoint(true);
  }
  if (stop === "budget" && (failedReviews.size || failedData.size)) stop = "analysis-failed";
  if (stop !== "analysis-failed") await checkpoint(stop === "stable", true);
  if (!best) throw new Error("No analysis pass was captured.");
  if (best.run.discovery) {
    best.run.discovery.feedback = { passes, stop };
    await writeAnalysisResult(best.capture.directory, best.run);
  }
  analysisLog(`Runtime feedback stopped after ${passes.length} pass(es): ${stop}.`);
  reportStage("review", coverageReport(best.run).partial ? "partial" : passCount ? "done" : "reused");
  return best.capture;
}
