import { routeLocation } from "@app-storyboard/core/router-location";
import { mkdir, mkdtemp, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { captureStoryboard } from "@app-storyboard/core/capture";
import type { DataCaptureProfile } from "@app-storyboard/core/capture";
import { planSchema } from "@app-storyboard/core/plan";
import type { PlannedTarget, ProjectPlan } from "@app-storyboard/core/plan";
import { networkSettingsSchema, scenariosSchema } from "@app-storyboard/core/result";
import type { AnalysisRun, CaptureScenario } from "@app-storyboard/core/result";
import type { ApplicationStructure } from "@app-storyboard/core/structure";
import type { resolveCaptureOptions } from "./config.js";
import { plannedReads } from "./planned-reads.js";
import { repairScenarios } from "./discovery.js";
import { executableScenario, graphReplays, prepareTransitionGraph } from "./transition-plan.js";
import { augmentPlanImages } from "./mock-images.js";
import { compileDataProfiles } from "./data-profiles.js";
import { inventoryProject, reviewInventory } from "./inventory.js";
import { pathname, rebaseCapture } from "./render-reuse.js";
import type { reuseRendering } from "./render-reuse.js";
import { dataProfileId, observedEntries } from "./runtime-work.js";
import type { CaptureFocus } from "./runtime-work.js";
import { analysisLog, hasAnalysisProgress, reportProgress, reportStage } from "./progress.js";
import { openContractIndex } from "./analysis-contracts.js";
import type { ContractIndex } from "./analysis-contracts.js";

export async function createPlanPath(output: string) {
  await mkdir(output, { recursive: true });
  const directory = await mkdtemp(join(output, "discovery-"));
  return join(directory, "plan.json");
}

/** 진행 중 중단되더라도 이전에 저장한 체크포인트를 다시 읽을 수 있게 교체한다. */
export async function writePlan(file: string, plan: ProjectPlan) {
  const pending = file + ".tmp";
  await writeFile(pending, JSON.stringify(planSchema.parse(plan), null, 2) + "\n");
  await rename(pending, file);
}

export async function readPlan(path: string) {
  return planSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

/** 같은 출발점과 도착점이 남은 관찰만 현재 전환 ID로 연결한다. */
function rebaseObservedTransitions(run: AnalysisRun, structure: ApplicationStructure) {
  const pair = ({ from, to }: ApplicationStructure["transitions"][number]) => JSON.stringify([from, to]);
  const current = new Set(structure.transitions.map(({ id }) => id));
  const replacement = new Map(structure.transitions.filter(({ role }) => role !== "hierarchy").map((edge) => [pair(edge), edge.id]));
  const previous = new Map(run.discovery?.structure?.transitions.map((edge) => [edge.id, pair(edge)]));
  run.transitions = run.transitions.flatMap((item) => {
    if (!item.transitionId || current.has(item.transitionId)) return [item];
    const endpoints = previous.get(item.transitionId);
    const transitionId = endpoints && replacement.get(endpoints);
    return transitionId ? [{ ...item, transitionId }] : [];
  });
  return run;
}

/** 소스 그래프의 재생 절차를 실행기에 전달하고 같은 전환 ID에 검증 결과를 연결한다. */
export async function capturePlan(options: ReturnType<typeof resolveCaptureOptions>, plan: ProjectPlan, enableRepair = false, explore = true,
  probeRoutes = false, reuse?: ReturnType<typeof reuseRendering>, focus?: CaptureFocus, contractIndex?: ContractIndex) {
  if (await realpath(options.projectPath) !== plan.projectPath) throw new Error("The plan belongs to a different project.");
  reportStage("data", "running", "Validate API contracts and prepare planned mock responses");
  const visualFixtures=await augmentPlanImages(plan);
  plan = prepareTransitionGraph(visualFixtures.plan);
  const structure = plan.structure!;
  const targetMap = new Map(plan.targets.map((target) => [target.id, target]));
  const routes = new Map(plan.targets.filter(({ kind, path }) => kind === "route" && path).map(({ id, path }) => [id, path!]));
  const edges = new Map(structure.transitions.map((edge) => [edge.id, edge]));
  const reads = plannedReads(plan, options.network);
  const requiredReads = new Map(structure.transitions.map(edge => [edge.id, reads(edge)]));
  const scenarioMap = new Map(graphReplays(plan).map((scenario) => [scenario.id, scenario]));
  if (targetMap.size !== plan.targets.length) throw new Error("The plan contains duplicate target IDs.");

  function toScenarios(list: ReturnType<typeof graphReplays>): CaptureScenario[] {
    return scenariosSchema.parse(list.map(({ id, startUrl, steps }) => ({ id, name: id, startUrl,
      steps: steps.map((step) => ({ ...step, requiredOperations: requiredReads.get(step.transitionId ?? ""),
        expect: { ...step.expect, url: step.expect.url ?? undefined } })) })));
  }
  const discovery: NonNullable<AnalysisRun["discovery"]> = {
    diagnostics: [...plan.diagnostics,...[...visualFixtures.missing].map(([id,count])=>id+": "+count+" source-backed mock images could not be supplemented without changing the contract.")], inventory: reviewInventory(plan.inventory), targets: [], structure,
  };
  const reused = reuse?.app.run.screens.length ?
    { ...reuse.app, run: rebaseObservedTransitions(rebaseCapture(reuse.app.run, options.server.origin), structure) } : undefined;
  const endpointKey = ({ screenId, instanceId, stateId }: AnalysisRun["transitions"][number]["from"]) => JSON.stringify([screenId, instanceId, stateId]);
  const retained = new Set(reused?.run.screens.flatMap(({ id: screenId, instances }) => instances.flatMap(({ id: instanceId, states }) =>
    states.map(({ id: stateId }) => endpointKey({ screenId, instanceId, stateId })))));
  const observed = observedEntries(plan, reuse?.app.run);
  const savedTargets = new Map(reuse?.app.run.discovery?.targets.map((target) => [target.id, target]));
  const directTargets = new Map<string, { address: URL; expect: PlannedTarget["expect"] }>();
  const directPaths = new Set<string>();
  const previewPaths = new Set(plan.targets.filter(({ id, path }) => path && structure.screens[id]?.preview).map(({ path }) => path));
  const explicitPaths = new Set(options.defaultStart ? [] : options.startUrls.map(url => routeLocation(url).pathname));
  const protectedPaths = new Set(plan.targets.filter(({ kind, requiresAuth }) => kind === "route" && requiresAuth).map(({ path }) => path));
  const blocked = new Map<string, string>();
  const runnable = [...scenarioMap.values()].filter((scenario) => {
    let reason: string | undefined;
    if (previewPaths.has(scenario.startUrl) && !explicitPaths.has(scenario.startUrl)) reason = "The replay starts on a test preview.";
    else if (!executableScenario(scenario, targetMap)) reason = "The replay is missing a verified destination condition.";
    else if (!options.storageStatePath && (scenario.requiresAuth || protectedPaths.has(scenario.startUrl) ||
      scenario.steps.some(({ targetId }) => targetMap.get(targetId)?.requiresAuth))) reason = "A test authentication session is required.";
    if (reason) for (const { transitionId } of scenario.steps) if (transitionId) blocked.set(transitionId, reason);
    return !reason;
  });
  const scenarioTargets = new Set(runnable.flatMap((scenario) => scenario.steps.map(({ targetId }) => targetId)));
  for (const target of plan.targets) {
    if (target.requiresAuth && !options.storageStatePath) {
      discovery.targets.push({ ...target, status: "blocked", reason: "A test authentication session is required." });
      continue;
    }
    const address = target.path && URL.parse(observed.get(target.path) ?? target.path, options.server);
    if (address && structure.screens[target.id]?.preview && !explicitPaths.has(routeLocation(address).pathname)) {
      discovery.targets.push({ ...target, status: "unattempted", reason: "Test preview. Open it explicitly to capture it." });
      continue;
    }
    const hasExpectation = target.expect.visible.some((item) => item.trim()) || target.expect.text.some((item) => item.trim());
    const configured = address && options.readiness.screens.find((rule) => rule.path === routeLocation(address).pathname && rule.useConfiguredEntry &&
      (rule.content || rule.visible?.some((item) => item.trim()) || rule.text?.some((item) => item.trim())));
    const concrete = address && !/[:*]/.test(routeLocation(address).pathname);
    if (target.kind === "route" && concrete && address.origin === options.server.origin &&
        (hasExpectation || configured || probeRoutes) && !directPaths.has(address.href) && (!focus || focus.entries.has(target.id))) {
      // A checked local entry can supersede an inferred predicate, while replay steps still assert their own destinations.
      directTargets.set(target.id, { address, expect: configured ? { visible: [], hidden: [], text: [] } : target.expect });
      directPaths.add(address.href);
    }
    discovery.targets.push({ ...target, status: "unattempted", reason: directTargets.has(target.id) || scenarioTargets.has(target.id)
      ? "The planned screen has not been verified." : "No executable entry with a verification condition was found." });
  }

  const captures: DataCaptureProfile[] = [];
  if (plan.dataProfiles?.length) {
    discovery.dataProfiles = [];
    const observedDocuments = new Set(plan.dataProfiles.flatMap(({ contracts }) => contracts.flatMap(({ documentHash }) => documentHash ?? [])));
    const index = contractIndex ?? await openContractIndex(plan.projectPath,
      (await inventoryProject(plan.projectPath, options.outputDirectory)).sources, options.outputDirectory);
    const current = index(observedDocuments);
    const profiles = plan.dataProfiles.filter((profile) => {
      const matches = profile.contracts.every((contract) => {
        const source = current.get(contract.operation);
        return source?.document === contract.document && source.get === contract.get &&
          source.responseFile === contract.responseFile && source.responseType === contract.responseType &&
          source.responseAnchor?.line === contract.responseAnchor?.line && source.responseAnchor?.column === contract.responseAnchor?.column &&
          source.documentHash === contract.documentHash;
      });
      if (!matches) discovery.diagnostics.push(profile.targetId + " · " + profile.variant + ": source read contract changed. Regenerate the fixture.");
      return matches;
    });
    const { valid, diagnostics } = compileDataProfiles(plan.projectPath, profiles);
    discovery.diagnostics.push(...diagnostics);
    for (const { profile, mocks, getMocks } of valid) {
      const { targetId, variant, evidence, reason, expect, flow } = profile;
      const target = targetMap.get(targetId);
      const address = target?.path ? URL.parse(observed.get(target.path) ?? target.path, options.server) : undefined;
      const report: NonNullable<typeof discovery.dataProfiles>[number] = { targetId, variant, reason, evidence, flow,
        operations: [...new Set(profile.fixtures.map(({ operation }) => operation))], status: "unattempted" };
      const saved = reused?.run.discovery?.dataProfiles?.find((item) => item.targetId === targetId && item.variant === variant &&
        item.status === "verified" && item.endpoint && retained.has(endpointKey(item.endpoint)));
      const selected = !focus || focus.profiles.has(dataProfileId(profile));
      if (saved && !reuse?.changedProfiles.has(dataProfileId(profile))) Object.assign(report, saved);
      else if (!selected) {
        const previous = reuse?.app.run.discovery?.dataProfiles?.find((item) => item.targetId === targetId && item.variant === variant);
        if (previous?.failure) Object.assign(report, { status: previous.status, failure: previous.failure,
          endpoint: previous.endpoint && retained.has(endpointKey(previous.endpoint)) ? previous.endpoint : undefined });
      }
      discovery.dataProfiles.push(report);
      if (!address || address.origin !== options.server.origin || /[:*]/.test(routeLocation(address).pathname) ||
          target?.kind !== "route" || previewPaths.has(routeLocation(address).pathname) && !explicitPaths.has(routeLocation(address).pathname) ||
          target.requiresAuth && !options.storageStatePath) {
        report.failure = "A permitted local entry and any required test session must be available.";
        continue;
      }
      if (variant === "populated" && (selected || focus?.entries.has(targetId))) {
        directTargets.set(targetId, { address, expect });
        const targetResult = discovery.targets.find(({ id }) => id === targetId);
        if (targetResult) targetResult.reason = "The populated screen has not been verified.";
      }
      const detailOperations = [...new Set([...(profile.deferredOperations ?? []),
        ...profile.links.filter(({ fromOperation, toOperation }) => fromOperation !== toOperation).map(({ toOperation }) => toOperation)])];
      const scenarioIds = new Map<string, { detailStep: number; detailOperations: string[] }>();
      if (variant === "populated") for (const replay of runnable) {
        if (replay.startUrl !== target.path || replay.dataTargetId && replay.dataTargetId !== targetId) continue;
        const operations = new Set(replay.steps.flatMap(({ transitionId }) => requiredReads.get(transitionId ?? "") ?? []));
        const needed = detailOperations.filter((operation) => operations.has(operation));
        // 개별 단계는 그래프의 조회를 확인한다. 프로필의 전체 후속 조회는 마지막 단계에서 검증한다.
        if (needed.length || replay.dataTargetId) scenarioIds.set(replay.id, {
          detailStep: replay.steps.length, detailOperations: needed.length ? needed : detailOperations,
        });
      }
      captures.push({ address, report, expect, mocks, getMocks, scenarioIds,
        required: { variant, operations: report.operations.filter((name) => !detailOperations.includes(name)), detailOperations, missingImages:visualFixtures.missing.get(targetId) } });
    }
  }
  const populated = new Set(captures.filter(({ report }) => report.variant === "populated").map(({ report }) => report.targetId));
  const usable = runnable.filter((replay) => {
    if (!replay.dataTargetId || populated.has(replay.dataTargetId) && routes.get(replay.dataTargetId) === replay.startUrl) return true;
    for (const { transitionId } of replay.steps) if (transitionId) blocked.set(transitionId, "The replay's validated data fixture is unavailable.");
    return false;
  });
  const preferred = new Set(usable.filter(({ dataTargetId }) => dataTargetId).flatMap(({ steps }) => steps.at(-1)?.transitionId ?? []));
  const selected = usable.filter(({ dataTargetId, steps }) => dataTargetId || !preferred.has(steps.at(-1)?.transitionId ?? ""));
  const savedScenarioTargets = new Set(reused?.run.discovery?.targets.filter(({ endpoint, status }) =>
    status === "captured" && endpoint && retained.has(endpointKey(endpoint))).map(({ id }) => id));
  const savedTransitions = new Set(reused?.run.transitions.filter(({ from, to }) => retained.has(endpointKey(from)) && retained.has(endpointKey(to)))
    .flatMap(({ transitionId }) => transitionId ?? []));
  const active = selected.filter(({ id, startUrl, steps }) => (!focus || focus.scenarios.has(id) ||
    steps.some(({ targetId, transitionId }) => reuse?.invalidatedTargets.has(targetId) ||
      transitionId && reuse?.invalidatedEdges.has(transitionId))) &&
    (!reuse?.retainedPaths.has(pathname(startUrl)) ||
      steps.some(({ targetId, transitionId }) => !savedScenarioTargets.has(targetId) || transitionId && !savedTransitions.has(transitionId))));
  const selectedEdges = new Set(selected.flatMap(({ steps }) => steps.flatMap(({ transitionId }) => transitionId ?? [])));
  if (focus) {
    const retryTargets = new Set([...directTargets.keys(), ...active.flatMap(({ steps }) => steps.map(({ targetId }) => targetId))]);
    for (const target of discovery.targets) {
      const saved = savedTargets.get(target.id);
      if (saved && (saved.reason || saved.endpoint) && !retryTargets.has(target.id) && !reuse?.dirty.has(target.id)) {
        Object.assign(target, { status: saved.status === "captured" ? "unattempted" : saved.status, reason: saved.reason,
          endpoint: saved.endpoint && retained.has(endpointKey(saved.endpoint)) ? saved.endpoint : undefined });
      }
    }
    const retryEdges = new Set(active.flatMap(({ steps }) => steps.flatMap(({ transitionId }) => transitionId ?? [])));
    for (const edge of reuse?.app.run.discovery?.structure?.transitions ?? []) {
      const current = edges.get(edge.id);
      if (current && !retryEdges.has(edge.id) && !reuse?.dirty.has(edge.from) && !reuse?.dirty.has(edge.to) &&
          (edge.execution?.status === "failed" || edge.execution?.status === "blocked")) current.execution = edge.execution;
    }
  }
  for (const [id, reason] of blocked) {
    const edge = edges.get(id);
    if (edge && !selectedEdges.has(id)) edge.execution = { status: "blocked", reason };
  }

  const mocks = new Map(options.network.mocks.map((rule) => [new URL(rule.url, options.server).href, rule]));
  const allowReads = new Set(options.network.allowReads.map((rule) => new URL(rule.url, options.server).href));
  for (const fixture of plan.fixtures) {
    if (!fixture.localGet || !fixture.syntheticJson || fixture.syntheticJson.length > 100_000 || !targetMap.has(fixture.targetId)) continue;
    const address = new URL(fixture.localGet, options.server).href;
    if (mocks.has(address) || allowReads.has(address)) continue;
    try {
      const result = networkSettingsSchema.shape.mocks.unwrap().element.safeParse({ url: fixture.localGet, json: JSON.parse(fixture.syntheticJson) });
      if (result.success) mocks.set(address, result.data);
    } catch {
      discovery.diagnostics.push(`Invalid synthetic GET fixture for ${fixture.targetId}.`);
    }
  }

  const firstEntry = directTargets.values().next().value;
  const tabs = structure.navigation?.filter(({ path }) => options.storageStatePath || !protectedPaths.has(path));
  const startUrls = options.defaultStart
    ? tabs?.length ? tabs.map(({ path }) => new URL(path, options.server)) : firstEntry ? [firstEntry.address] : options.startUrls
    : options.startUrls;
  const focusUrls = focus && [...directTargets.values()].map(({ address }) => address).concat(
    active.map(({ startUrl }) => new URL(startUrl, options.server)),
    captures.filter(({ report }) => focus.profiles.has(dataProfileId(report))).map(({ address }) => address));
  reportProgress({ type: "metrics", values: {
    reusedTransitions: reused?.run.transitions.filter(({ trigger, from, to }) =>
      trigger !== "direct-url" && retained.has(endpointKey(from)) && retained.has(endpointKey(to))).length ?? 0,
    reusedProfiles: captures.filter(({ report }) => report.status === "verified").length,
  } });
  reportStage("data", "done");
  reportStage("render", "running", "Capture original screens and replay user flows");
  let carriedFrames = 0;
  const result = await captureStoryboard({ ...options, discovery, directTargets, dataProfiles: captures, explore,
    onProgress: ({ reusedCaptures, captureMetrics, ...screens }) => {
      if (reusedCaptures && !carriedFrames && !hasAnalysisProgress()) analysisLog(`Reused ${reusedCaptures} app capture frame(s).`);
      carriedFrames = reusedCaptures;
      reportProgress({ type: "metrics", values: { screens, reusedCaptures, captureMetrics } });
    },
    configuredNetwork: options.network,
    network: { ...options.network, mocks: [...mocks.values()] },
    startUrls: focusUrls?.length ? focusUrls : startUrls,
    focused: focus && { roots: startUrls, profiles: focus.profiles },
    scenarios: [...(explore && !focus ? options.scenarios.filter(({ startUrl, steps }) => !reuse?.retainedPaths.has(pathname(startUrl)) ||
      steps.some(({ expect }) => expect.url && !reuse.retainedPaths.has(pathname(expect.url)))) : []), ...toScenarios(active)],
    reuse: reused,
    repair: enableRepair ? async (failures) => {
      const failed = failures.flatMap(({ id, reason }) => {
        const scenario = scenarioMap.get(id);
        return scenario && active.includes(scenario) ? [{ scenario, reason }] : [];
      });
      if (!failed.length) return [];
      const revisions = (await repairScenarios(plan, failed)).map((scenario) => {
        const old = scenarioMap.get(scenario.id)!;
        const replay = { ...scenario, dataTargetId: old.dataTargetId,
          steps: scenario.steps.map((step, index) => {
            const transitionId = old.steps[index].transitionId;
            const edge = edges.get(transitionId ?? "");
            if (edge) {
              const { visible, hidden, text } = step.expect;
              edge.condition = { visible, hidden, text };
            }
            return { ...step, transitionId };
          }) };
        scenarioMap.set(replay.id, replay);
        return replay;
      });
      for (const edge of structure.transitions) if (edge.replay) {
        edge.replay = edge.replay.map((replay) => scenarioMap.get(replay.id) ?? replay);
      }
      return toScenarios(revisions);
    } : undefined,
  });
  const scenarios = graphReplays(plan).map(({ id, startUrl, requiresAuth, steps }) => ({
    id, startUrl, requiresAuth, steps: steps.map(({ targetId, selector, label, expect }) => ({ targetId, selector, label, expect })),
  }));
  await writePlan(join(result.directory, "plan.json"), { ...plan, scenarios });
  return result;
}
