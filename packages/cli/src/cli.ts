import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { captureStoryboard } from "@app-storyboard/core/capture";
import { serveStoryboard } from "@app-storyboard/viewer/server";
import { resolveCaptureOptions, resolveProjectSettings } from "./config.js";
import { compatibleFileReviews, discoverProject, discoveryInstructions, legacyDiscoverySkill } from "./discovery.js";
import { capturePlan, createPlanPath, readPlan, writePlan } from "./plan-execution.js";
import { startProjectServer } from "./runtime.js";
import { dataTargetsFromGraph, dataTargetsFromRun, planDataFixtures } from "./data-discovery.js";
import { analysisRunSchema } from "@app-storyboard/core/result";
import { analyzeProject } from "./analyze.js";
import { scopePlan, tabEntries } from "./tab-scope.js";
import { analyzeHybrid } from "./hybrid-analysis.js";
import { writeWireframeRun } from "./wireframe-analysis.js";
import { fingerprint, inventoryProject } from "./inventory.js";
import { findSourceCheckpoint, measureAnalysis, openAnalysisCache, readRun } from "./analysis-cache.js";
import { reuseRendering } from "./render-reuse.js";
import { runtimeWork } from "./runtime-work.js";
import { resolveFrontend, scopeFrontend } from "./frontend.js";
import type { ProjectPlan } from "@app-storyboard/core/plan";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { probeAuthentication } from "@app-storyboard/core/auth-browser";
import { authOptions, interactiveAuth, prepareAuthentication, sessionStore } from "./auth-session.js";

const help = [
  "App Storyboard Explorer",
  "",
  "app-storyboard analyze [--project <directory>] [--app <name|path>] [--plan <file> | --resume <plan.json> | --full] [--output <directory>] [--no-view]",
  "app-storyboard analyze --with-capture [--server-url <url>] [--preview-only | --app-only] [--tab <name|path>] [--max-passes <number>]",
  "app-storyboard analyze [--session <alias>] [--guest | --reauth | --forget-session] [--storage-state <test-session.json|->]",
  "app-storyboard wireframe [--project <directory>] [--plan <file>] [--no-view]",
  "app-storyboard discover [--project <directory>] [--output <directory>] [--resume <plan.json>] [--jobs <number>] [--max-batches <number>]",
  "app-storyboard capture [--plan <file> [--repair] [--plan-only] [--tab <name|path>]] [--server-url <url>] [--project <directory>] [--start-url <path> ...] [--output <directory>] [--config <file>] [--storage-state <test-session.json|->]",
  "app-storyboard data --plan <file> --data-for <route> ... --data-endpoint <local path>",
  "app-storyboard data --from-result <run directory> --data-endpoint <local path>",
  "app-storyboard view --result <directory> [--result <directory> ...]",
  "",
  "analyze renders and explores the original UI. Use wireframe for source-only JSX or --with-capture to include component previews.",
  "analyze reuses compatible analysis automatically. Use --full to review and render everything again.",
  "discover prints a saved plan path. capture prints the saved run directory.",
  "capture without --plan uses the browser-driven explorer and configured scenarios.",
  "Use repeated --start-url flags or a startUrls array in app-storyboard.config.json.",
  "Use --storage-state - to read Playwright test session JSON from stdin without a session file.",
].join("\n");

/** analyze는 선택한 프론트엔드를 실제로 탐색하며, wireframe은 원본 JSX만 읽는다. */
async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || args.includes("--help")) {
    console.log(help);
    return;
  }

  const cwd = process.cwd();
  if (command === "view") {
    const { values } = parseArgs({ args, options: { result: { type: "string", multiple: true } } });
    if (!values.result?.length) throw new Error("Set --result to the directory printed by capture or analyze.");
    console.log((await serveStoryboard(values.result.map((directory) => resolve(cwd, directory)))).url);
    return;
  }

  if (command !== "analyze" && command !== "wireframe" && command !== "discover" && command !== "capture" && command !== "data") {
    throw new Error(`Unknown command: ${command}. Run app-storyboard --help.`);
  }
  const { values } = parseArgs({ args, options: {
    config: { type: "string" }, project: { type: "string" }, app: { type: "string" }, "server-url": { type: "string" },
    "start-url": { type: "string", multiple: true }, output: { type: "string" }, "storage-state": { type: "string" },
    plan: { type: "string" }, resume: { type: "string" }, jobs: { type: "string" },
    "max-batches": { type: "string" }, "no-view": { type: "boolean" }, repair: { type: "boolean" }, "plan-only": { type: "boolean" },
    "max-passes": { type: "string" }, "with-capture": { type: "boolean" },
    full: { type: "boolean" },
    "preview-only": { type: "boolean" }, "app-only": { type: "boolean" },
    "preview-limit": { type: "string" }, "preview-attempts": { type: "string" },
    "preview-for": { type: "string", multiple: true },
    tab: { type: "string", multiple: true },
    "data-for": { type: "string", multiple: true }, "data-endpoint": { type: "string" }, "from-result": { type: "string" },
    session: { type: "string" }, guest: { type: "boolean" }, reauth: { type: "boolean" }, "forget-session": { type: "boolean" },
  } });
  const authFlags = [values.guest, values.reauth, values["forget-session"]].filter(Boolean).length;
  if (authFlags > 1 || command !== "analyze" && (authFlags || values.session)) throw new Error("Use one authentication mode with analyze.");
  const captureRequested = Boolean(values["with-capture"] || values["app-only"] || values["preview-only"] || values["server-url"] ||
    values["start-url"] || values["storage-state"] || values["plan-only"] || values["max-passes"] || values["preview-for"] || values["preview-limit"] ||
    values["preview-attempts"] || values["data-for"] || values["data-endpoint"]);
  if (command === "wireframe" && captureRequested) throw new Error("Use analyze to request runtime evidence.");
  if (values["with-capture"] && command !== "analyze") throw new Error("Use --with-capture with analyze.");
  const sourceOnly = command === "wireframe";
  if (values.plan && command === "discover") throw new Error("Use --resume to continue discovery.");
  if (values.tab?.length && (sourceOnly || command === "discover" || command === "data")) {
    throw new Error("Use --tab with capture --plan or analyze --with-capture.");
  }
  if (values.plan && values.resume) throw new Error("Choose --plan or --resume.");
  if (values.full && (command !== "analyze" && !sourceOnly || values.plan || values.resume)) throw new Error("Use --full without --plan or --resume.");
  if (values.repair && (command !== "capture" || !values.plan)) throw new Error("Use --repair with capture --plan.");
  if (values.resume && command === "capture") throw new Error("Use --resume with discover or analyze.");
  if (values.app && command !== "analyze" && command !== "capture") throw new Error("Use --app with analyze or capture.");
  const previousRun = values["from-result"] ? resolve(cwd, values["from-result"]) : undefined;
  let plan = values.plan ? await readPlan(resolve(cwd, values.plan)) : previousRun ? await readPlan(resolve(previousRun, "plan.json")) : undefined;
  let resume = values.resume ? await readPlan(resolve(cwd, values.resume)) : undefined;
  const configured = await resolveProjectSettings({ ...values, project: values.project ?? plan?.projectPath ?? resume?.projectPath }, cwd);
  const project = { ...configured, projectPath: await realpath(configured.projectPath) };
  const settings = project.settings.analysis as { jobs?: number; maxPasses?: number; maxBatches?: number; noView?: boolean;
    plan?: string; checkpoint?: string; reuseResult?: string } | undefined;
  if (command === "analyze" && settings?.plan) {
    if (values.plan || values.resume || values.full || typeof settings.plan !== "string")
      throw new Error("Config analysis.plan requires a plan path and cannot be combined with --plan, --resume or --full.");
    const savedPlan = resolve(project.configDirectory, settings.plan);
    plan = await readPlan(savedPlan);
    values.plan = savedPlan;
  }
  if (command === "analyze" && settings?.checkpoint !== undefined && !values.full) {
    if (plan || resume || typeof settings.checkpoint !== "string")
      throw new Error("Config analysis.checkpoint requires a checkpoint path and cannot be combined with --plan or --resume.");
    resume = await readPlan(resolve(project.configDirectory, settings.checkpoint));
  }
  if (command === "analyze" && plan && plan.inventory.fingerprint &&
      (!completeDiscovery(plan) || plan.inventory.fingerprint !== (await inventoryProject(project.projectPath, project.outputDirectory)).fingerprint)) {
    console.error("The supplied plan is a source checkpoint. Resuming unfinished discovery and relationships before capture.");
    resume = plan;
    plan = undefined;
    delete values.plan;
  }
  if (resume && resume.projectPath !== project.projectPath) throw new Error("The discovery checkpoint belongs to a different project.");
  const maxBatchesValue = values["max-batches"] ?? (command === "analyze" ? settings?.maxBatches : undefined);
  const maxBatches = maxBatchesValue === undefined ? undefined : Number(maxBatchesValue);
  if (maxBatches !== undefined && (!Number.isSafeInteger(maxBatches) || maxBatches < 1)) throw new Error("--max-batches must be a positive integer.");
  const jobs = Number(values.jobs ?? (command === "analyze" ? settings?.jobs : undefined) ?? 4);
  if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error("--jobs must be a positive integer.");
  const maxPasses = Number(values["max-passes"] ?? (command === "analyze" ? settings?.maxPasses : undefined) ?? 5);
  if (!Number.isSafeInteger(maxPasses) || maxPasses < 1) throw new Error("--max-passes must be a positive integer.");
  if (values["max-passes"] && command !== "analyze") throw new Error("Use --max-passes with analyze.");
  if (values["from-result"] && command !== "data") throw new Error("Use --from-result with data.");
  if ((values["preview-only"] || values["app-only"] || values["preview-limit"] || values["preview-attempts"] || values["preview-for"]) && command !== "analyze")
    throw new Error("Preview options require analyze.");
  if (values["preview-only"] && values["app-only"]) throw new Error("Choose either --preview-only or --app-only.");
  const attempts = Number(values["preview-attempts"] ?? 3);
  const limit = values["preview-limit"] === undefined ? undefined : Number(values["preview-limit"]);
  if (!Number.isSafeInteger(attempts) || attempts < 1 || limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
    throw new Error("Preview budgets must be positive integers.");
  const appChoice = values.app ?? (command === "analyze" ? project.settings.app : undefined);
  if (appChoice !== undefined && typeof appChoice !== "string") throw new Error("Config app must be a package name or directory.");
  const app = command === "analyze" || values.app ? await resolveFrontend(project.projectPath, appChoice) : undefined;
  const appDirectory = app?.directory ?? project.projectPath;
  const configuredPort = project.settings.serverPort ?? 0;
  if (typeof configuredPort !== "number" || !Number.isInteger(configuredPort) || configuredPort < 0 || configuredPort > 65535)
    throw new Error("serverPort must be an integer from 0 to 65535.");
  const store = command === "analyze" ? sessionStore(project.projectPath, appDirectory, values.session ?? "default") : undefined;
  if (values["forget-session"]) {
    await store?.forget();
    console.error("Removed the selected local test session.");
    return;
  }
  const auth = command === "analyze" ? authOptions(project.settings.auth) : {};
  const explicitStorage = !values.guest && Boolean(values["storage-state"] ?? project.settings.storageState);
  if (values.guest && values["storage-state"] || explicitStorage && values.reauth)
    throw new Error("Choose an explicit storage state or a managed session mode.");
  const storedSession = store && !explicitStorage && !values.guest ? await store.read() : undefined;
  const managed = values.reauth ? undefined : storedSession;
  const storedPort = storedSession && new URL(storedSession.origin).hostname === "127.0.0.1" ? Number(new URL(storedSession.origin).port) : 0;
  const port: number = configuredPort || storedPort;
  if (command === "analyze") console.error(`Frontend: ${appDirectory}${app?.framework ? " (" + app.framework + ")" : ""}.`);
  if (command === "analyze" && !project.serverValue && app?.framework && app.framework !== "vite") {
    throw new Error(`Start the ${app.framework} test server in ${appDirectory} and set --server-url or config serverUrl.`);
  }
  if (plan && app && plan.projectPath === project.projectPath) plan = scopeFrontend(plan, appDirectory);
  const endpointValue = values["data-endpoint"] ?? (command === "analyze" ? project.settings.dataEndpoint : undefined);
  if (endpointValue !== undefined && typeof endpointValue !== "string") throw new Error("dataEndpoint must be a local URL path.");
  const endpoint = endpointValue;
  const dataPaths = values["data-for"] ?? [];
  if (command === "analyze" && (dataPaths.length || endpoint) && (!endpoint || !/^\/(?![\/\\])[^?#\\\s]*$/.test(endpoint))) {
    throw new Error("Set --data-endpoint to the app's local read endpoint.");
  }
  const captureContext = command === "analyze" ?
    resolveCaptureOptions(values, cwd, project, project.serverValue ?? `http://127.0.0.1${port ? ":" + port : ""}`, appDirectory) : undefined;
  const storage = captureContext?.storageStatePath;
  if (storage && !project.serverValue && !port)
    throw new Error("Test storage is scoped to a server origin. Set serverUrl or serverPort to the address used to create the Playwright session.");
  const noView = values["no-view"] || command === "analyze" && settings?.noView === true;
  const automatic = (command === "analyze" || sourceOnly && !resume) && !plan;
  const cache = automatic ? await openAnalysisCache(project.outputDirectory, await realpath(project.projectPath), {
    sourceOnly, appDirectory, dataPaths, tab: values.tab,
  }, Boolean(values.full)) : undefined;
  async function renderingCacheFor(options: typeof captureContext, identity?: string) {
    if (!cache || !options) return cache;
    const state = options.storageStatePath;
    if (state === "-") return;
    const session = state && (identity ?? fingerprint(await readFile(state)));
    return openAnalysisCache(project.outputDirectory, project.projectPath, { runtime: { ...options, storageStatePath: session,
      startUrls: options.startUrls.map((url) => url.pathname + url.search + url.hash),
      server: project.serverValue ?? (state ? options.server.origin : "managed"), appDirectory, maxPasses, attempts, limit, endpoint, dataPaths, tab: values.tab,
      previews: values["with-capture"] || values["preview-only"] || Boolean(values["preview-for"] || values["preview-limit"] || values["preview-attempts"]),
      previewFor: values["preview-for"], previewOnly: values["preview-only"], appOnly: values["app-only"], planOnly: values["plan-only"] } },
    Boolean(values.full), cache.engine);
  }
  let renderingCache = command !== "analyze" || !managed && !storage && !values.reauth
    ? await renderingCacheFor(captureContext) : undefined;
  const inventory = cache && await inventoryProject(project.projectPath, project.outputDirectory);
  const input = inventory?.fingerprint;
  const finalKey = `run-${input}`;
  const saved = await renderingCache?.result(finalKey);
  const validRun = saved && saved.plan.inventory.fingerprint === input && completeDiscovery(saved.plan, sourceOnly) &&
    (sourceOnly || hasRenderedScreen(saved.run) && feedbackComplete(saved.run)) &&
    (values.guest || !interactiveAuth() || !authenticationFailures(saved.run).length) &&
    !saved.run.discovery?.previews?.some(({ status }) => status === "failed");
  if (validRun) {
    console.error("Reused complete analysis. No source batches or rendering were needed.");
    await showAnalysis(saved.directory, noView);
    return;
  }
  const baseline = await cache?.plan("discovery-latest");
  const last = await renderingCache?.result("run-latest");
  let configuredReuse: Awaited<ReturnType<typeof readRun>> | undefined;
  if (command === "analyze" && !values.full && settings?.reuseResult !== undefined) {
    if (typeof settings.reuseResult !== "string") throw new Error("Config analysis.reuseResult requires a saved run directory.");
    const directory = resolve(project.configDirectory, settings.reuseResult);
    configuredReuse = await readRun(dirname(directory), basename(directory));
    if (!configuredReuse || configuredReuse.plan.projectPath !== project.projectPath ||
        JSON.stringify(configuredReuse.run.viewport) !== JSON.stringify(captureContext!.viewport))
      throw new Error("The saved capture is missing or belongs to a different project, viewport or session mode.");
  }
  const skill = command === "analyze" && !plan && !values.full ? await discoveryInstructions() : undefined;
  const recovered = skill && !resume && !baseline ?
    await findSourceCheckpoint(project.projectPath, [project.outputDirectory, join(project.projectPath, ".app-storyboard")],
      new Map((inventory ?? await inventoryProject(project.projectPath, project.outputDirectory)).sources.map(({ file }) => [file.path, file.hash])),
      (candidate) => compatibleFileReviews(candidate, skill)) : undefined;
  if (recovered) console.error("Reusing verified source reviews from " + recovered.path);
  const sourceSeed = resume ?? recovered?.plan;
  const legacy = sourceSeed && !sourceSeed.inventory.engine && skill &&
    sourceSeed.inventory.skillHash === fingerprint(legacyDiscoverySkill(skill)) ? sourceSeed : undefined;
  async function stableInput() {
    return (await inventoryProject(project.projectPath, project.outputDirectory)).fingerprint === input;
  }
  async function automaticDiscovery() {
    if (!cache || !input || !inventory) throw new Error("Analysis cache is unavailable.");
    const complete = await cache.plan(`discovery-${input}`);
    if (complete && completeDiscovery(complete, sourceOnly)) return complete;
    const checkpointKey = `checkpoint-${input}`;
    const checkpoint = await cache.plan(checkpointKey);
    console.error(`Discovery checkpoint: ${cache.path(checkpointKey)}`);
    const result = await discoverProject(project.projectPath, project.outputDirectory, {
      jobs, maxBatches, sourceOnly, runtimeFeedback: !sourceOnly, focus: [...values.tab ?? [], ...dataPaths], inventory,
      cached: baseline, resume: checkpoint ?? sourceSeed, legacy, appDirectory, cache,
      checkpoint: (snapshot) => cache.writePlan(checkpointKey, snapshot),
    });
    if (await stableInput()) {
      await cache.writePlan(`discovery-${input}`, result);
      await cache.writePlan("discovery-latest", result);
    }
    return result;
  }
  async function publish(directory: string) {
    if (renderingCache) {
      if (await stableInput()) {
        await renderingCache.writeResult(finalKey, directory);
        await renderingCache.writeResult("run-latest", directory);
      } else console.error("The project changed during analysis. This run was saved without updating the reusable result.");
    }
    await showAnalysis(directory, noView);
  }
  if (sourceOnly) {
    if (plan && await realpath(project.projectPath) !== plan.projectPath) {
      throw new Error("The source plan belongs to a different project.");
    }
    if (plan) {
      const current = await inventoryProject(project.projectPath, project.outputDirectory);
      const approved = new Map(current.sources.map(({ file }) => [file.path, file.hash]));
      if (plan.inventory.files.some(({ path, hash, status }) => status !== "excluded" && hash && approved.get(path) !== hash)) {
        throw new Error("The source changed after the plan was created. Recheck it with wireframe --resume.");
      }
      plan = { ...plan, inventory: { ...plan.inventory, files: plan.inventory.files.filter(({ path, status }) => status === "excluded" || approved.has(path)) } };
    }
    if (cache) plan = await automaticDiscovery();
    if (!plan) {
      const checkpoint = await createPlanPath(project.outputDirectory);
      console.error("Discovery checkpoint: " + checkpoint);
      plan = await discoverProject(project.projectPath, project.outputDirectory, {
        jobs, maxBatches, resume, sourceOnly: true, checkpoint: (snapshot) => writePlan(checkpoint, snapshot),
      });
    }
    const directory = await writeWireframeRun(plan, project.outputDirectory, project.settings.viewport, last, Boolean(cache));
    await publish(directory);
    return;
  }
  const prior = previousRun && analysisRunSchema.parse(JSON.parse(await readFile(resolve(previousRun, "result.json"), "utf8")));
  if (prior && plan?.projectPath !== prior.projectPath) throw new Error("The result belongs to a different project.");
  const requestedData = values["data-for"] ?? (prior ? dataTargetsFromRun(prior) : []);
  if (command === "data" && (!plan || !requestedData.length)) {
    throw new Error(prior ? "No observed empty collection or missing follow-up read. Use --data-for to select source-backed routes." : "Set --plan and at least one --data-for.");
  }
  if ((requestedData.length || endpoint) && (!endpoint || !/^\/(?![\/\\])[^?#\\\s]*$/.test(endpoint))) {
    throw new Error("Set --data-endpoint to the app's local read endpoint.");
  }
  if (command === "capture" && (requestedData.length || endpoint)) throw new Error("Use data or analyze to generate fixtures.");
  if (command === "data") {
    const path = await createPlanPath(project.outputDirectory);
    const augmented = await planDataFixtures(plan!, project.outputDirectory, requestedData, endpoint!, prior || undefined);
    await writePlan(path, augmented);
    for (const message of augmented.diagnostics.slice(plan!.diagnostics.length)) console.error(message);
    console.error(`${augmented.dataProfiles?.length ?? 0} validated data profiles.`);
    console.log(path);
    return;
  }
  if (cache) {
    plan = await automaticDiscovery();
  } else if (command !== "capture" && !plan) {
    const path = await createPlanPath(project.outputDirectory);
    console.error("Discovery checkpoint: " + path);
    plan = await discoverProject(project.projectPath, project.outputDirectory,
      { resume: sourceSeed, legacy, appDirectory, maxBatches, jobs, focus: [...(values.tab ?? []), ...dataPaths], runtimeFeedback: command === "analyze",
        checkpoint: (snapshot) => writePlan(path, snapshot) });
    const graphDataPaths = endpoint ? dataPaths.length ? dataPaths : dataTargetsFromGraph(plan) : [];
    if (graphDataPaths.length) {
      plan = await planDataFixtures(plan, project.outputDirectory, graphDataPaths, endpoint!);
      await writePlan(path, plan);
    }
    const pending = plan.inventory.files.filter(({ status }) => status === "unanalyzed").length;
    console.error(pending ? `Partial source analysis, ${pending} file(s) still unverified.` : "Source inventory review finished.");
    if (command === "discover") {
      console.log(path);
      return;
    }
    console.error("Discovery plan: " + path);
  }

  if (values.tab?.length) {
    if (!plan) throw new Error("Use --tab with a source discovery plan.");
    plan = scopePlan(plan, values.tab);
  }

  if (command === "analyze" && plan?.inventory.fingerprint && !completeDiscovery(plan)) {
    console.error("Source discovery is still partial. Available screens will be saved, and the next analyze will resume the missing reviews.");
  }
  const previewReuse = last && plan ? reuseRendering(plan, last) : undefined;
  if (endpoint && plan && (cache || values.plan) &&
      (dataPaths.length || !captureContext?.network.allowReads.length && !captureContext?.network.allowGraphqlReads.length)) {
    const paths = dataPaths.length ? dataPaths : dataTargetsFromGraph(plan);
    if (paths.length) {
      const key = "data-" + fingerprint(JSON.stringify(plan));
      const savedData = await cache?.plan(key);
      plan = savedData ?? await planDataFixtures(plan, project.outputDirectory, paths, endpoint);
      if (!savedData) await cache?.writePlan(key, plan);
    }
  }

  async function runApp() {
    const appKey = `app-${input}`;
    const runtime = project.serverValue ? undefined : await startProjectServer(appDirectory, [], project.projectPath, port).catch((error: unknown) => {
      throw new Error(`Frontend startup failed in ${appDirectory}. Check the local dev server or set --server-url. ${error instanceof Error ? error.message : String(error)}`);
    });
    try {
      const options: ReturnType<typeof resolveCaptureOptions> & { scopePaths?: string[] } =
        resolveCaptureOptions(values, cwd, project, project.serverValue ?? runtime!.url, appDirectory);
      if (values.tab?.length && plan) {
        const roots = tabEntries(plan, values.tab);
        options.startUrls = roots.map(({ path }) => new URL(path, options.server));
        options.defaultStart = false;
        options.scopePaths = [...roots.map(({ path }) => path), ...plan.targets.flatMap(({ path }) => path ?? [])];
      }
      if (values["plan-only"] && !plan) throw new Error("A source plan is required for --plan-only.");
      if (command !== "analyze") return plan ? await capturePlan(options, plan, values.repair, !values["plan-only"]) : await captureStoryboard(options);
      let session = !options.storageStatePath && !values.guest
        ? await prepareAuthentication(options, plan!, auth, store!, managed, values.reauth ? storedSession?.paths : undefined) : undefined;
      async function runPass() {
        const active = session?.path || options.storageStatePath;
        const runtimeOptions = { ...options, storageStatePath: active };
        renderingCache = await renderingCacheFor(runtimeOptions, session?.identity);
        const savedApp = await renderingCache?.result(appKey);
        const latest = await renderingCache?.result("run-latest");
        const snapshot = savedApp ?? latest;
        let canReuse = !snapshot || !active || Boolean(session?.path);
        if (!canReuse && snapshot && active) {
          const protectedPaths = snapshot.run.discovery?.targets.flatMap(({ kind, path, requiresAuth, status }) =>
            requiresAuth && status === "captured" && kind === "route" && path && !/[:*]/.test(path) ? [path] : []).slice(0, 3) ?? [];
          const checks = protectedPaths.length ? await probeAuthentication(runtimeOptions, protectedPaths, active).catch(() => []) : [];
          canReuse = !protectedPaths.length || checks.some(({ ready }) => ready) && !checks.some(({ gated, authError }) => gated || authError);
          if (!canReuse) console.error("The configured test session could not be verified. Recheck or replace the storage state.");
        }
        if (canReuse && savedApp && hasRenderedScreen(savedApp.run) && completeDiscovery(savedApp.plan) && feedbackComplete(savedApp.run) &&
            (active || values.guest || !interactiveAuth() || !authenticationFailures(savedApp.run).length)) {
          console.error("Reused complete analysis. No source batches or rendering were needed.");
          return { directory: savedApp.directory, failures: [] };
        }
        const recent = canReuse ? latest : undefined;
        const imported = !session?.path && configuredReuse?.run.session === (active ? "storage-state" : "guest") ? configuredReuse : undefined;
        const prior = recent ?? (canReuse ? imported : undefined);
        const paths = new Set(session?.protectedPaths);
        const current = paths.size ? { ...plan!, targets: plan!.targets.map((target) => target.path && paths.has(target.path)
          ? { ...target, requiresAuth: true } : target) } : plan!;
        const reuse = prior && reuseRendering(current, prior);
        const runtimeInput = fingerprint(JSON.stringify(runtimeWork(current, Boolean(active))));
        const result = await analyzeProject(runtimeOptions, reuse?.plan ?? current, { jobs, maxPasses, endpoint, explore: !values["plan-only"], reuse,
          cache: canReuse && renderingCache ? { store: renderingCache, key: appKey, input: runtimeInput } : undefined });
        if (renderingCache && await stableInput()) await renderingCache.writeResult(appKey, result.directory);
        return result;
      }
      let result = await runPass();
      if (!options.storageStatePath && !session && !values.guest && interactiveAuth()) {
        const run = analysisRunSchema.parse(JSON.parse(await readFile(join(result.directory, "result.json"), "utf8")));
        const paths = authenticationFailures(run);
        if (paths.length) {
          session = await prepareAuthentication(options, plan!, auth, store!, managed, paths);
          if (session?.path) result = await runPass();
        }
      }
      return result;
    } finally {
      await runtime?.close();
    }
  }
  const wantPreviews = values["with-capture"] || values["preview-only"] || values["preview-for"] || values["preview-limit"] || values["preview-attempts"];
  const previewOptions = !values["app-only"] && wantPreviews ? captureContext : undefined;
  const result = previewOptions ? await analyzeHybrid(previewOptions, plan!, {
    jobs, attempts, limit: limit ?? previewOptions.limits.maxNodes, focus: values["preview-for"],
  }, values["preview-only"] ? undefined : runApp, previewReuse, cache && { store: cache, key: `preview-${input}` }) : await runApp();
  for (const failure of result.failures) console.error(failure.message);
  if (command === "analyze") {
    const manifest = analysisRunSchema.parse(JSON.parse(await readFile(join(result.directory, "result.json"), "utf8")));
    diagnoseRendering(manifest, result.directory);
    await publish(result.directory);
  }
  else console.log(result.directory);
}

function authenticationFailures(run: AnalysisRun) {
  const paths = [...(run.discovery?.targets.flatMap(({ kind, path, requiresAuth, status }) =>
    kind === "route" && path && requiresAuth && status === "blocked" && !/[:*]/.test(path) ? [path] : []) ?? []),
    ...(run.diagnostics?.flatMap(({ url, code }) => code === "auth-required" ? URL.parse(url)?.pathname ?? [] : []) ?? [])];
  return [...new Set(paths)];
}

function hasRenderedScreen(run: AnalysisRun) {
  return run.screens.some(({ instances }) => instances.some(({ states }) => states.some(({ readiness, access }) =>
    !access && (!readiness || readiness.status === "ready")))) ||
    run.discovery?.previews?.some(({ status }) => status === "rendered") === true;
}

/** 예산에서 멈춘 실행은 마지막 캡처를 시작점으로 다음 명령에서 검토를 이어간다. */
function feedbackComplete(run: AnalysisRun) {
  const feedback = run.discovery?.feedback;
  if (!feedback || feedback.stop === "stable") return true;
  if (feedback.stop === "analysis-failed") return false;
  const discovery = run.discovery!;
  return !run.candidates?.length && !discovery.targets.some(({ kind, status }) => kind !== "component" && status !== "captured") &&
    !discovery.dataProfiles?.some(({ status }) => status !== "verified") &&
    !discovery.structure?.transitions.some(({ replay, execution }) => replay?.length && execution?.status !== "verified");
}

/** 빈 실행에는 원인에 맞는 조치와 저장된 실행 경로를 남기고 뷰어 실행을 중단한다. */
function diagnoseRendering(run: AnalysisRun, directory: string) {
  const discovery = run.discovery;
  const diagnostics = run.diagnostics ?? [];
  const auth = !run.session || run.session === "guest" ? discovery?.targets.filter(({ requiresAuth, status }) =>
    requiresAuth && status === "blocked").length ?? 0 : 0;
  const authGate = diagnostics.some(({ code }) => code === "auth-required") ||
    run.screens.some(({ instances }) => instances.some(({ states }) => states.some(({ access, network }) =>
      access || network?.responses?.some(({ outcome }) => outcome === "auth-error"))));
  if (auth || authGate) console.error("Protected screens need a test session for this origin. Set config storageState or --storage-state and configure read-only test data.");
  const emptyOnly = run.screens.filter(({ instances }) => {
    const frames = instances.flatMap(({ states }) => states);
    return frames.some(({ network }) => network?.responses?.some(({ collection }) => collection === "empty")) &&
      !frames.some(({ dataVariant, network }) => dataVariant === "populated" || network?.responses?.some(({ collection }) => collection === "populated"));
  }).length;
  if (emptyOnly) console.error(`Populated data was not verified for ${emptyOnly} screen(s) with empty data. See the saved read diagnostics.`);
  if (hasRenderedScreen(run)) return;
  const startup = discovery?.diagnostics.find((line) => line.startsWith("App replay unavailable:") || line.startsWith("Component preview unavailable:"));
  const routeCount = discovery?.targets.filter(({ kind, path }) => kind === "route" && path).length ?? 0;
  const reason = startup ?? (auth || authGate ? "The app reached an authentication gate before a verified screen rendered." :
    !routeCount ? "No source-backed route was found. Set startUrls or --start-url to a known local page." :
      !run.screens.length && diagnostics.some(({ code }) => ["navigation-failed", "connection-refused", "http-error"].includes(code ?? ""))
        ? "The browser could not load the app. Check --server-url and the frontend startup logs." :
        "Routes were found, but the app did not meet its screen conditions. Check readiness, test data and the saved replay diagnostics.");
  const detail = diagnostics.find(({ code }) => code === "render-failed" || code === "navigation-failed" || code === "connection-refused");
  throw new Error("No verified UI screens were rendered. " + reason +
    (detail ? "\nBrowser: " + detail.message.slice(0, 400) : "") + "\nSaved diagnostics: " + directory);
}

function completeDiscovery(plan: ProjectPlan, sourceOnly = false) {
  const mode = plan.inventory.analysisMode ?? (plan.structure?.relationshipAnalysis?.evidence ? "source" : "runtime");
  return plan.inventory.files.every(({ status }) => status !== "unanalyzed") &&
    mode === (sourceOnly ? "source" : "runtime") &&
    plan.structure?.relationshipAnalysis?.status === "complete" && plan.structure.relationshipAnalysis.pending.length === 0;
}

async function showAnalysis(directory: string, noView?: boolean) {
  console.log(directory);
  if (!noView) console.log("Viewer: " + (await serveStoryboard(directory)).url);
}

const run = ["analyze", "wireframe"].includes(process.argv[2]) && !process.argv.includes("--help") ? () => measureAnalysis(main) : main;
await run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
