import { mkdir, mkdtemp, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { captureStoryboard } from "@app-storyboard/core/capture";
import type { DataCaptureProfile } from "@app-storyboard/core/capture";
import { indexDataContracts } from "@app-storyboard/core/data-contracts";
import { planSchema } from "@app-storyboard/core/plan";
import type { PlannedTarget, ProjectPlan } from "@app-storyboard/core/plan";
import { networkSettingsSchema, scenariosSchema } from "@app-storyboard/core/result";
import type { AnalysisRun, CaptureScenario } from "@app-storyboard/core/result";
import type { resolveCaptureOptions } from "./config.js";
import { repairScenarios } from "./discovery.js";
import { executableScenario, graphReplays, prepareTransitionGraph } from "./transition-plan.js";
import { compileDataProfiles } from "./data-profiles.js";
import { inventoryProject } from "./inventory.js";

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

/** 소스 그래프의 재생 절차를 실행기에 전달하고 같은 전환 ID에 검증 결과를 연결한다. */
export async function capturePlan(options: ReturnType<typeof resolveCaptureOptions>, plan: ProjectPlan, enableRepair = false, explore = true,
  probeRoutes = false) {
  if (await realpath(options.projectPath) !== plan.projectPath) throw new Error("The plan belongs to a different project.");
  plan = prepareTransitionGraph(plan);
  const structure = plan.structure!;
  const targetMap = new Map(plan.targets.map((target) => [target.id, target]));
  const routes = new Map(plan.targets.filter(({ kind, path }) => kind === "route" && path).map(({ id, path }) => [id, path!]));
  const edges = new Map(structure.transitions.map((edge) => [edge.id, edge]));
  const scenarioMap = new Map(graphReplays(plan).map((scenario) => [scenario.id, scenario]));
  if (targetMap.size !== plan.targets.length) throw new Error("The plan contains duplicate target IDs.");

  function toScenarios(list: ReturnType<typeof graphReplays>): CaptureScenario[] {
    return scenariosSchema.parse(list.map(({ id, startUrl, steps }) => ({ id, name: id, startUrl,
      steps: steps.map((step) => ({ ...step, requiredOperations: edges.get(step.transitionId ?? "")?.operations,
        expect: { ...step.expect, url: step.expect.url ?? undefined } })) })));
  }
  const discovery: NonNullable<AnalysisRun["discovery"]> = {
    diagnostics: [...plan.diagnostics], inventory: { analyzed: 0, unanalyzed: 0, excluded: 0 }, targets: [], structure,
  };
  for (const { status } of plan.inventory.files) discovery.inventory[status]++;
  const directTargets = new Map<string, { address: URL; expect: PlannedTarget["expect"] }>();
  const directPaths = new Set<string>();
  const previewPaths = new Set(plan.targets.filter(({ id, path }) => path && structure.screens[id]?.preview).map(({ path }) => path));
  const explicitPaths = new Set(options.defaultStart ? [] : options.startUrls.map(({ pathname }) => pathname));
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
    const address = target.path && URL.parse(target.path, options.server);
    if (address && structure.screens[target.id]?.preview && !explicitPaths.has(address.pathname)) {
      discovery.targets.push({ ...target, status: "unattempted", reason: "Test preview. Open it explicitly to capture it." });
      continue;
    }
    const hasExpectation = target.expect.visible.some((item) => item.trim()) || target.expect.text.some((item) => item.trim());
    const configured = address && options.readiness.screens.find((rule) => rule.path === address.pathname && rule.useConfiguredEntry &&
      (rule.content || rule.visible?.some((item) => item.trim()) || rule.text?.some((item) => item.trim())));
    const concrete = address && !/[:*]/.test(address.pathname);
    if (target.kind === "route" && address && address.origin === options.server.origin &&
        (hasExpectation || configured || probeRoutes && concrete) && !directPaths.has(address.href)) {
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
    const { sources } = await inventoryProject(plan.projectPath, options.outputDirectory);
    const current = indexDataContracts(sources.map(({ file, content }) => ({ path: file.path, content })));
    const profiles = plan.dataProfiles.filter((profile) => {
      const matches = profile.contracts.every((contract) => {
        const source = current.get(contract.operation);
        return source?.document === contract.document && source.get === contract.get &&
          source.responseFile === contract.responseFile && source.responseType === contract.responseType;
      });
      if (!matches) discovery.diagnostics.push(profile.targetId + " · " + profile.variant + ": source read contract changed. Regenerate the fixture.");
      return matches;
    });
    const { valid, diagnostics } = compileDataProfiles(plan.projectPath, profiles);
    discovery.diagnostics.push(...diagnostics);
    for (const { profile, mocks, getMocks } of valid) {
      const { targetId, variant, evidence, reason, expect, flow } = profile;
      const target = targetMap.get(targetId);
      const address = target?.path ? URL.parse(target.path, options.server) : undefined;
      const report: NonNullable<typeof discovery.dataProfiles>[number] = { targetId, variant, reason, evidence, flow,
        operations: [...new Set(profile.fixtures.map(({ operation }) => operation))], status: "unattempted" };
      discovery.dataProfiles.push(report);
      if (!address || target?.kind !== "route" || previewPaths.has(address.pathname) && !explicitPaths.has(address.pathname) ||
          target.requiresAuth && !options.storageStatePath) {
        report.failure = "A permitted local entry and any required test session must be available.";
        continue;
      }
      if (variant === "populated") {
        directTargets.set(targetId, { address, expect });
        const targetResult = discovery.targets.find(({ id }) => id === targetId);
        if (targetResult) targetResult.reason = "The populated screen has not been verified.";
      }
      const detailOperations = [...new Set([...(profile.deferredOperations ?? []),
        ...profile.links.filter(({ fromOperation, toOperation }) => fromOperation !== toOperation).map(({ toOperation }) => toOperation)])];
      const scenarioIds = new Map<string, { detailStep: number; detailOperations: string[] }>();
      if (variant === "populated") for (const replay of runnable) {
        if (replay.startUrl !== target.path || replay.dataTargetId && replay.dataTargetId !== targetId) continue;
        const operations = new Set(replay.steps.flatMap(({ transitionId }) => edges.get(transitionId ?? "")?.operations ?? []));
        const needed = detailOperations.filter((operation) => operations.has(operation));
        // 개별 단계는 그래프의 조회를 확인한다. 프로필의 전체 후속 조회는 마지막 단계에서 검증한다.
        if (needed.length || replay.dataTargetId) scenarioIds.set(replay.id, {
          detailStep: replay.steps.length, detailOperations: needed.length ? needed : detailOperations,
        });
      }
      captures.push({ address, report, expect, mocks, getMocks, scenarioIds,
        required: { variant, operations: report.operations.filter((name) => !detailOperations.includes(name)), detailOperations } });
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
  const selectedEdges = new Set(selected.flatMap(({ steps }) => steps.flatMap(({ transitionId }) => transitionId ?? [])));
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
  const result = await captureStoryboard({ ...options, discovery, directTargets, dataProfiles: captures, explore,
    network: { ...options.network, mocks: [...mocks.values()] },
    startUrls,
    scenarios: [...(explore ? options.scenarios : []), ...toScenarios(selected)],
    repair: enableRepair ? async (failures) => {
      const failed = failures.flatMap(({ id, reason }) => {
        const scenario = scenarioMap.get(id);
        return scenario && selected.includes(scenario) ? [{ scenario, reason }] : [];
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
