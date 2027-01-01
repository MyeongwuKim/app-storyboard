import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { appTargets, captureProgress, coverageReport, emptyDataScreens } from "@app-storyboard/core/exploration-stats";
import { captureExplorer, readExplorerCheckpoint } from "./explorer-checkpoint.js";
import { captureScope, loadCaptureStorage } from "@app-storyboard/core/capture-session";
import { serveStoryboard } from "@app-storyboard/viewer/server";
import { collectionProfiles, resolveCaptureOptions, resolveProjectSettings } from "./config.js";
import { compatibleFileReviews, discoverProject, discoveryInstructions, legacyDiscoverySkill } from "./discovery.js";
import { capturePlan, createPlanPath, readPlan, writePlan } from "./plan-execution.js";
import { analysisServerSettings, proxyTarget, startAnalysisServer, startProjectServer } from "./runtime.js";
import { dataTargetsFromGraph, dataTargetsFromRun, planDataFixtures } from "./data-discovery.js";
import { analysisRunSchema, viewportSettingsSchema } from "@app-storyboard/core/result";
import { analyzeProject } from "./analyze.js";
import { scopePlan, tabEntries } from "./tab-scope.js";
import { indexSourceRelations } from "@app-storyboard/core/source-relations";
import { analyzeHybrid } from "./hybrid-analysis.js";
import { writeWireframeRun } from "./wireframe-analysis.js";
import { fingerprint, inventoryProject, reviewInventory } from "./inventory.js";
import { analysisEngineIdentity, findSourceCheckpoint, openAnalysisCache, readRun } from "./analysis-cache.js";
import { reuseRendering } from "./render-reuse.js";
import { hasFailedTestReads, recoveredTestReads } from "./read-recovery.js";
import { refreshImagesCommand } from "./refresh-images-command.js";
import { approveImageOrigins, approvedImageOrigins, pendingImageOrigins } from "./image-approvals.js";
import { readVisualResult } from "./visual-cache.js";
import { refreshVisualRun, verifyCachedCapture, verifyCaptureContext } from "./visual-refresh.js";
import { runtimeWork } from "./runtime-work.js";
import { resolveFrontend, scopeFrontend } from "./frontend.js";
import type { ProjectPlan } from "@app-storyboard/core/plan";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { probeAuthentication } from "@app-storyboard/core/auth-browser";
import { AuthenticationPromptError, authOptions, interactiveAuth, prepareAuthentication, sessionStore, storageFrontendOrigin } from "./auth-session.js";
import { analysisLog, analysisOutput, measureAnalysis, reportProgress, reportStage } from "./progress.js";
import { chooseRoots, chooseViewport, parseViewport, preferencesFile, readPreferences, savePreferences, summarizeRun } from "./analysis-selection.js";
import type { AnalysisSummary, AnalysisWorkflow } from "./analysis-selection.js";

const help = [
  "App Storyboard Explorer",
  "",
  "app-storyboard analyze [--project <directory>] [--app <name|path>] [--plan <file> | --resume <plan.json> | --full] [--output <directory>] [--no-view]",
  "app-storyboard analyze --with-capture [--server-url <url>] [--preview-only | --app-only] [--tab <name|path>] [--max-passes <number>]",
  "app-storyboard analyze [--session <alias>] [--guest | --reauth | --forget-session] [--storage-state <test-session.json|->]",
  "app-storyboard analyze --verbose",
  "app-storyboard analyze --viewport <mobile|desktop|tablet|WIDTHxHEIGHT>",
  "app-storyboard benchmark --board <storyboard.json> --output <new-directory> [--truth <sample.json>] [--project <dir>] [--map <map.json>] [--usage <usage.ndjson>] [--cases <cases.json>] [--trusted-html] [--baseline <report.json>] [--version <label>] [--gate]",
  "app-storyboard benchmark --show <report.json>",
  "app-storyboard compare --project <dir> --from <branch|commit> --to <branch|commit> [--store <dir>] --output <new.html>",
  "app-storyboard compare --before <old.json> --after <new.json> --output <new.html>",
  "app-storyboard mcp --board <storyboard.json>",
  "app-storyboard direct --provider-status [--provider codex|claude]",
  "app-storyboard explore --board <storyboard.json> [--port <number>] [--ai]",
  "app-storyboard direct --project <directory> [--provider codex|claude] [--output <private directory>] [--watch | --prepare | --assemble | --status | --verify | --export <new.html>]",
  "direct uses authenticated Codex for source reconstruction and independent Playwright MCP QA. --prepare starts a session without calling AI.",
  "app-storyboard source [--project <directory>] [--app <name|path>] [--output <directory>] [--no-ai] [--no-preview] [--preview-limit <n>] [--capture <isolated run>] [--no-view]",
  "source uses Codex for component and flow interpretation. Isolated previews run by default. --no-preview skips rendering. view --result opens the saved board offline.",
  "app-storyboard wireframe [--project <directory>] [--plan <file>] [--no-view]",
  "app-storyboard discover [--project <directory>] [--output <directory>] [--resume <plan.json>] [--jobs <number>] [--max-batches <number>]",
  "app-storyboard capture [--plan <file> [--repair] [--plan-only] [--tab <name|path>]] [--server-url <url>] [--project <directory>] [--start-url <path> ...] [--output <directory>] [--config <file>] [--storage-state <test-session.json|->]",
  "app-storyboard data --plan <file> --data-for <route> ... --data-endpoint <local path>",
  "app-storyboard data --from-result <run directory> --data-endpoint <local path>",
  "app-storyboard refresh-images --result <directory> [--image-origin <approved origin>] [--live-root] [--no-view]",
  "app-storyboard report --result <directory>",
  "app-storyboard view --result <directory> [--result <directory> ...] [--server-url <local-url> --project <directory> --app <path> --config <file> --hybrid]",
  "",
  "analyze renders and explores the original UI. Use wireframe for source-only JSX or --with-capture to include component previews.",
  "analyze reuses compatible analysis automatically. Use --full to review and render everything again.",
  "discover prints a saved plan path. capture prints the saved run directory.",
  "capture without --plan uses the browser-driven explorer and configured scenarios.",
  "capture --hybrid enables isolated Vite runtime evidence. --no-e2e disables test hints. --recordings accepts a local JSON file.",
  "capture --goal-directed builds source-backed goals in isolation. --goal-ai requests one structural review.",
  "Isolated capture --exploration-mode fast|full selects adaptive breadth or exhaustive exploration.",
  "With isolatedExploration, capture --resume <run directory|checkpoint.json> continues on the same server with the same sources and test session.",
  "Use repeated --start-url flags or a startUrls array in app-storyboard.config.json.",
  "Use --storage-state - to read Playwright test session JSON from stdin without a session file.",
  "Use --verbose for detailed text logs. CI and redirected output use text logs automatically.",
].join("\n");

/** analyze는 선택한 프론트엔드를 실제로 탐색하며, wireframe은 원본 JSX만 읽는다. */
async function main(workflow?: AnalysisWorkflow): Promise<AnalysisSummary | void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || args.includes("--help")) {
    console.log(help);
    return;
  }

  const cwd = process.cwd();
  if (command === "benchmark") {
    const { benchmarkCommand } = await import("./benchmark.js");
    return benchmarkCommand(args, cwd);
  }
  if (command === "compare") {
    const { compareCommand } = await import("./direct-compare.js");
    return compareCommand(args,cwd);
  }
  if (command === "mcp") {
    const { mcpCommand } = await import("./direct-mcp.js");
    return mcpCommand(args, cwd);
  }
  if (command === "explore") {
    const { exploreCommand } = await import("./direct-explore.js");
    return exploreCommand(args,cwd);
  }
  if (command === "direct") {
    const { directCommand } = await import("./direct-command.js");
    return directCommand(args, cwd);
  }
  if (command === "source") {
    const { sourceCommand } = await import("./source-command.js");
    return sourceCommand(args, cwd);
  }
  if (command === "report") {
    const { values } = parseArgs({ args, options: { result: { type: "string" } } });
    if (!values.result) throw new Error("Set --result to a saved run directory.");
    const run = analysisRunSchema.parse(JSON.parse(await readFile(resolve(cwd, values.result, "result.json"), "utf8")));
    console.log(JSON.stringify(coverageReport(run), null, 2));
    return;
  }
  if (command === "view") {
    const { values } = parseArgs({ args, options: { result: { type: "string", multiple: true },
      "server-url": {type:"string"}, project:{type:"string"}, app:{type:"string"}, config:{type:"string"},
      hybrid:{type:"boolean"}, "storage-state":{type:"string"}, "baseline-source":{type:"string"}, output:{type:"string"} } });
    if (!values.result?.length) throw new Error("Set --result to the directory printed by capture or analyze.");
    const directories = values.result.map(directory => resolve(cwd,directory));
    if (values["server-url"]) {
      if (directories.length > 2 || !values.project) throw new Error("Additional analysis requires one --result, an optional matching guest result and an explicit --project.");
      const project = await resolveProjectSettings(values, cwd);
      project.settings.isolatedExploration = true;
      const app = values.app ? (await resolveFrontend(project.projectPath, values.app)).directory : project.projectPath;
      const options = resolveCaptureOptions(values, cwd, project, values["server-url"], app);
      const { additionalAnalysis } = await import("./additional-analysis.js");
      const service = await additionalAnalysis(directories[0], options, project.configPath, values["baseline-source"], directories[1]);
      console.log((await serveStoryboard(directories, undefined, service)).url);
    } else console.log((await serveStoryboard(directories)).url);
    return;
  }

  if (command === "refresh-images") {
    const result=await refreshImagesCommand(args);
    return showAnalysis(result.directory,args.includes("--no-view"),workflow,result.run);
  }
  if (command !== "analyze" && command !== "wireframe" && command !== "discover" && command !== "capture" && command !== "data") {
    throw new Error(`Unknown command: ${command}. Run app-storyboard --help.`);
  }
  const { values } = parseArgs({ args, options: {
    hybrid: { type: "boolean" }, "no-e2e": { type: "boolean" }, recordings: { type: "string" },
    "goal-directed": { type: "boolean" }, "goal-ai": { type: "boolean" }, "exploration-mode": { type: "string" }, config: { type: "string" }, project: { type: "string" }, app: { type: "string" }, "server-url": { type: "string" },
    "start-url": { type: "string", multiple: true }, output: { type: "string" }, "storage-state": { type: "string" },
    plan: { type: "string" }, resume: { type: "string" }, jobs: { type: "string" },
    "max-batches": { type: "string" }, "no-view": { type: "boolean" }, repair: { type: "boolean" }, "plan-only": { type: "boolean" },
    "max-passes": { type: "string" }, "with-capture": { type: "boolean" },
    full: { type: "boolean" }, verbose: { type: "boolean" },
    "preview-only": { type: "boolean" }, "app-only": { type: "boolean" },
    "preview-limit": { type: "string" }, "preview-attempts": { type: "string" },
    "preview-for": { type: "string", multiple: true },
    tab: { type: "string", multiple: true }, viewport: { type: "string" },
    "data-for": { type: "string", multiple: true }, "data-endpoint": { type: "string" }, "from-result": { type: "string" },
    session: { type: "string" }, guest: { type: "boolean" }, reauth: { type: "boolean" }, "forget-session": { type: "boolean" },
  } });
  if (workflow && workflow.action !== "initial") {
    values.full = false;
    values.reauth = false;
  }
  if (workflow?.action === "another-root") values.tab = undefined;
  else if (workflow?.selection.scopeChosen) values.tab = workflow.selection.tabs;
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
  if (values.resume !== undefined && !values.resume.trim()) throw new Error("--resume requires a checkpoint path.");
  const captureResume = command === "capture" && values.resume ? resolve(cwd, values.resume) : undefined;
  if (values.app && command !== "analyze" && command !== "capture") throw new Error("Use --app with analyze or capture.");
  const previousRun = values["from-result"] ? resolve(cwd, values["from-result"]) : undefined;
  reportStage("project", "running", "Read project configuration and locate the frontend");
  let plan = values.plan ? await readPlan(resolve(cwd, values.plan)) : previousRun ? await readPlan(resolve(previousRun, "plan.json")) : undefined;
  let resume = values.resume && !captureResume ? await readPlan(resolve(cwd, values.resume)) : undefined;
  const configured = await resolveProjectSettings({ ...values, project: values.project ?? plan?.projectPath ?? resume?.projectPath }, cwd);
  const project = { ...configured, projectPath: await realpath(configured.projectPath) };
  if (values["goal-ai"] && (command !== "capture" || values.plan)) throw new Error("--goal-ai needs direct capture.");
  const hybrid = values.hybrid || project.settings.hybrid === true;
  if (hybrid && project.settings.isolatedExploration === false) throw new Error("Hybrid capture requires isolation.");
  if (hybrid) project.settings.isolatedExploration = true;
  const isolated = project.settings.isolatedExploration === true;
  if (captureResume && !isolated) throw new Error("capture --resume requires isolatedExploration.");
  if (isolated && !values["forget-session"] && (values.session !== undefined || values.reauth))
    throw new Error("isolatedExploration requires a guest or an explicit test storage state. Managed sign-in is disabled.");
  reportProgress({ type: "project", project: project.projectPath });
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
    analysisLog("The supplied plan is a source checkpoint. Resuming unfinished discovery and relationships before capture.");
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
  reportProgress({ type: "project", project: project.projectPath, app: appDirectory, framework: app?.framework });
  const configuredPort = project.settings.serverPort ?? 0;
  if (typeof configuredPort !== "number" || !Number.isInteger(configuredPort) || configuredPort < 0 || configuredPort > 65535)
    throw new Error("serverPort must be an integer from 0 to 65535.");
  const store = command === "analyze" ? sessionStore(project.projectPath, appDirectory, values.session ?? "default") : undefined;
  if (values["forget-session"]) {
    await store?.forget();
    analysisLog("Removed the selected local test session.");
    return;
  }
  const auth = command === "analyze" && !isolated ? authOptions(project.settings.auth) : {};
  const explicitStorage = !values.guest && Boolean(values["storage-state"] ?? project.settings.storageState);
  if (values.guest && values["storage-state"] || explicitStorage && values.reauth)
    throw new Error("Choose an explicit storage state or a managed session mode.");
  const storedSession = store && !isolated && !explicitStorage && !values.guest ? await store.read() : undefined;
  const managed = values.reauth ? undefined : storedSession;
  const explorerCheckpoint = captureResume ?
    await readExplorerCheckpoint(captureResume, project.outputDirectory, project.projectPath, appDirectory) : undefined;
  const port: number = configuredPort || explorerCheckpoint?.port || 0;
  if (command === "analyze") analysisLog(`Frontend: ${appDirectory}${app?.framework ? " (" + app.framework + ")" : ""}.`);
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
  const prefsPath = workflow && preferencesFile(project.outputDirectory, project.projectPath, appDirectory);
  const preferences = prefsPath ? await readPreferences(prefsPath) : {};
  if (workflow || values.viewport) {
    const configured = values.viewport ? parseViewport(values.viewport) : preferences.viewport ?? viewportSettingsSchema.parse(project.settings.viewport);
    const current = workflow?.selection.viewport ?? configured;
    if (workflow) {
      const select = workflow.action === "viewport" || workflow.action === "initial" && !values.viewport;
      workflow.selection.viewport = select ? await chooseViewport(workflow.ask, current, workflow.action === "viewport") : current;
      if (select && prefsPath) await savePreferences(prefsPath, { ...preferences, viewport: workflow.selection.viewport });
    }
    project.settings.viewport = workflow?.selection.viewport ?? current;
  }
  let chooseScope = Boolean(workflow && (workflow.action === "another-root" ||
    !workflow.selection.scopeChosen && !values.tab?.length && !values["start-url"] && !project.settings.startUrls && !project.settings.startUrl));
  const automatic = (command === "analyze" || sourceOnly && !resume) && !plan;
  const inventory = automatic || chooseScope && !plan ? await inventoryProject(project.projectPath, project.outputDirectory) : undefined;
  // 라우터의 정적 진입점을 먼저 확인해 AI 관계 통합 전에 탐색 범위를 확정한다.
  const sourceIndex = chooseScope && !plan && inventory ? indexSourceRelations(project.projectPath,
    inventory.files.filter(({ status, hash }) => status !== "excluded" || hash).map(({ path }) => path), { appDirectory }) : undefined;
  if (chooseScope && workflow) {
    const declared = sourceIndex && [...sourceIndex.declaredRoutes.values()].filter(({ path }) => !/[:*]/.test(path));
    const fallback = declared?.find(({ path }) => path === "/") ?? declared?.[0];
    const roots = plan ? tabEntries(plan) : sourceIndex?.navigation.length ? sourceIndex.navigation :
      fallback ? [{ path: fallback.path, label: fallback.path }] : [];
    if (roots.length) {
      const choice = await chooseRoots(workflow.ask, roots, preferences, workflow.action === "another-root");
      values.tab = choice.tabs;
      if (choice.resume) workflow.action = "resume";
      workflow.selection.scopeChosen = true;
      workflow.selection.tabs = values.tab;
      chooseScope = false;
    }
  }
  const captureContext = command === "analyze" ?
    resolveCaptureOptions(values, cwd, project, project.serverValue ?? `http://127.0.0.1${port ? ":" + port : ""}`, appDirectory) : undefined;
  const storage = captureContext?.storageStatePath;
  if (storage && !project.serverValue && !port)
    throw new Error("Test storage is scoped to a server origin. Set serverUrl or serverPort to the address used to create the Playwright session.");
  const noView = values["no-view"] || command === "analyze" && settings?.noView === true;
  const wantPreviews = !values["app-only"] && (values["with-capture"] || values["preview-only"] ||
    values["preview-for"] || values["preview-limit"] || values["preview-attempts"]);
  reportStage("project", "done");
  reportStage("cache", "running", "Validate previous analysis against the project");
  const cache = automatic ? await openAnalysisCache(project.outputDirectory, await realpath(project.projectPath), {
    sourceOnly, appDirectory,
  }, Boolean(values.full), await analysisEngineIdentity("source")) : undefined;
  let runtimeEngine: Promise<string> | undefined;
  async function renderingCacheFor(options: typeof captureContext, expectedScope?: string) {
    if (!cache || !options) return cache;
    const state = options.storageStatePath;
    if (state && (state === "-" || !expectedScope)) return;
    return openAnalysisCache(project.outputDirectory, project.projectPath, { runtime: { ...options, network:{...options.network,imageOrigins:undefined}, storageStatePath: expectedScope,
      startUrls: options.startUrls.map((url) => url.pathname + url.search + url.hash),
      server: project.serverValue ?? (state || options.isolatedExploration ? options.server.origin : "managed"), appDirectory, maxPasses, attempts, limit, endpoint, dataPaths, tab: values.tab,
      previews: values["with-capture"] || values["preview-only"] || Boolean(values["preview-for"] || values["preview-limit"] || values["preview-attempts"]),
      previewFor: values["preview-for"], previewOnly: values["preview-only"], appOnly: values["app-only"], planOnly: values["plan-only"] } },
    Boolean(values.full), await (runtimeEngine ??= analysisEngineIdentity()));
  }
  let renderingCache = command !== "analyze" || !managed && !storage && !values.reauth
    ? await renderingCacheFor(captureContext) : undefined;
  const input = inventory?.fingerprint;
  const finalKey = `run-${input}`;
  const cached = await renderingCache?.result(finalKey);
  const saved = sourceOnly ? cached : await readVisualResult(cached);
  if (saved && captureContext && (isolated || saved.run.isolatedExploration)) await verifyCachedCapture(captureContext, saved);
  const validRun = saved && (sourceOnly || saved.run.session !== "storage-state") &&
    saved.plan.inventory.fingerprint === input && completeDiscovery(saved.plan, sourceOnly) &&
    (sourceOnly || hasRenderedScreen(saved.run) && feedbackComplete(saved.run)) &&
    (isolated || values.guest || !interactiveAuth() || !authenticationFailures(saved.run).length) &&
    !saved.run.discovery?.previews?.some(({ status }) => status === "failed") &&
    (sourceOnly || !pendingImageOrigins(saved.run).length && !saved.run.screens.some(s=>s.instances.some(i=>i.states.some(st=>st.visual?.retry||
      !st.visual&&st.network?.responses?.some(r=>r.source==="generated-mock")))));
  if (validRun && !chooseScope && workflow?.action !== "resume") {
    reportPlan(saved.plan, sourceOnly);
    reportCachedRun(saved.run);
    reportStage("cache", "reused");
    analysisLog("Reused complete analysis. No source batches or rendering were needed.");
    const summary = await showAnalysis(saved.directory, noView, workflow, saved.run);
    if (prefsPath && summary) await savePreferences(prefsPath, { viewport: summary.viewport, tabs: values.tab, incomplete: summary.partial });
    return summary;
  }
  const baseline = await cache?.plan("discovery-latest");
  const last = sourceOnly || wantPreviews ? saved ?? await renderingCache?.result("run-latest") : undefined;
  if (!saved && last && captureContext && (isolated || last.run.isolatedExploration)) await verifyCachedCapture(captureContext, last);
  let configuredReuse: Awaited<ReturnType<typeof readRun>> | undefined;
  if (command === "analyze" && !values.full && settings?.reuseResult !== undefined) {
    if (typeof settings.reuseResult !== "string") throw new Error("Config analysis.reuseResult requires a saved run directory.");
    const directory = resolve(project.configDirectory, settings.reuseResult);
    configuredReuse = await readRun(dirname(directory), basename(directory));
    if (!configuredReuse || configuredReuse.plan.projectPath !== project.projectPath ||
        Boolean(configuredReuse.run.isolatedExploration) !== isolated ||
        configuredReuse.run.exploration?.mode !== captureContext!.explorationMode ||
        JSON.stringify(configuredReuse.run.viewport) !== JSON.stringify(captureContext!.viewport))
      throw new Error("The saved capture is missing or belongs to a different project, viewport or session mode.");
  }
  const skill = command === "analyze" && !plan && !values.full ? await discoveryInstructions() : undefined;
  const recovered = skill && !resume && !baseline ?
    await findSourceCheckpoint(project.projectPath, [project.outputDirectory, join(project.projectPath, ".app-storyboard")],
      new Map((inventory ?? await inventoryProject(project.projectPath, project.outputDirectory)).sources.map(({ file }) => [file.path, file.hash])),
      (candidate) => compatibleFileReviews(candidate, skill)) : undefined;
  if (recovered) analysisLog("Reusing verified source reviews from " + recovered.path);
  const sourceSeed = resume ?? recovered?.plan;
  if (values.resume && resume) reportProgress({ type: "checkpoint", path: resolve(cwd, values.resume) });
  if (recovered) reportProgress({ type: "checkpoint", path: recovered.path });
  reportStage("cache", "done");
  const legacy = sourceSeed && !sourceSeed.inventory.engine && skill &&
    sourceSeed.inventory.skillHash === fingerprint(legacyDiscoverySkill(skill)) ? sourceSeed : undefined;
  async function stableInput() {
    return (await inventoryProject(project.projectPath, project.outputDirectory)).fingerprint === input;
  }
  async function automaticDiscovery() {
    if (!cache || !input || !inventory) throw new Error("Analysis cache is unavailable.");
    const complete = await cache.plan(`discovery-${input}`);
    if (complete && completeDiscovery(values.tab?.length ? scopePlan(complete, values.tab) : complete, sourceOnly)) {
      reportPlan(values.tab?.length ? scopePlan(complete, values.tab) : complete, sourceOnly);
      reportProgress({ type: "checkpoint", path: cache.path(`discovery-${input}`) });
      return complete;
    }
    const checkpointKey = `checkpoint-${input}`;
    const checkpoint = await cache.plan(checkpointKey);
    const path = cache.path(checkpointKey);
    if (checkpoint) reportProgress({ type: "checkpoint", path });
    analysisLog(`Discovery checkpoint: ${cache.path(checkpointKey)}`);
    const result = await discoverProject(project.projectPath, project.outputDirectory, {
      jobs, maxBatches, sourceOnly, runtimeFeedback: !sourceOnly, focus: [...values.tab ?? [], ...dataPaths], inventory,
      scope: values.tab, sourceIndex,
      cached: baseline, resume: checkpoint ?? sourceSeed, legacy, appDirectory, cache,
      checkpoint: async (snapshot) => {
        await cache.writePlan(checkpointKey, snapshot);
        reportProgress({ type: "checkpoint", path });
      },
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
      } else analysisLog("The project changed during analysis. This run was saved without updating the reusable result.", true);
    }
    const summary = await showAnalysis(directory, noView, workflow);
    if (prefsPath && summary) await savePreferences(prefsPath, { viewport: summary.viewport, tabs: values.tab, incomplete: summary.partial });
    return summary;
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
      analysisLog("Discovery checkpoint: " + checkpoint);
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
    for (const message of augmented.diagnostics.slice(plan!.diagnostics.length)) analysisLog(message);
    analysisLog(`${augmented.dataProfiles?.length ?? 0} validated data profiles.`);
    console.log(path);
    return;
  }
  if (cache) {
    plan = await automaticDiscovery();
  } else if (command !== "capture" && !plan) {
    const path = await createPlanPath(project.outputDirectory);
    analysisLog("Discovery checkpoint: " + path);
    plan = await discoverProject(project.projectPath, project.outputDirectory,
      { resume: sourceSeed, legacy, appDirectory, maxBatches, jobs, focus: [...(values.tab ?? []), ...dataPaths], scope: values.tab,
        sourceIndex, runtimeFeedback: command === "analyze",
        checkpoint: async (snapshot) => {
          await writePlan(path, snapshot);
          reportProgress({ type: "checkpoint", path });
        } });
    const dataScope = values.tab?.length ? scopePlan(plan, values.tab) : plan;
    const graphDataPaths = endpoint ? dataPaths.length ? dataPaths : dataTargetsFromGraph(dataScope) : [];
    if (graphDataPaths.length) {
      plan = await planDataFixtures(plan, project.outputDirectory, graphDataPaths, endpoint!);
      await writePlan(path, plan);
    }
    const pending = plan.inventory.files.filter(({ status }) => status === "unanalyzed").length;
    analysisLog(pending ? `Partial source analysis, ${pending} file(s) still unverified.` : "Source inventory review finished.");
    if (command === "discover") {
      console.log(path);
      return;
    }
    analysisLog("Discovery plan: " + path);
  } else if (plan && command === "analyze") reportPlan(plan);

  if (chooseScope && workflow && plan) {
    const roots = tabEntries(plan);
    if (roots.length) {
      const choice = await chooseRoots(workflow.ask, roots, preferences, workflow.action === "another-root");
      values.tab = choice.tabs;
      if (choice.resume) workflow.action = "resume";
    }
    workflow.selection.scopeChosen = true;
    workflow.selection.tabs = values.tab;
    if (!managed && !storage && !values.reauth) renderingCache = await renderingCacheFor(captureContext);
  } else if (workflow && values.tab?.length) {
    workflow.selection.scopeChosen = true;
    workflow.selection.tabs = values.tab;
  }
  if (workflow?.selection.scopeChosen && prefsPath) {
    await savePreferences(prefsPath, { viewport: workflow.selection.viewport, tabs: values.tab, incomplete: true });
  }
  if (values.tab?.length) {
    if (!plan) throw new Error("Use --tab with a source discovery plan.");
    plan = scopePlan(plan, values.tab);
  }

  if (command === "analyze" && plan?.inventory.fingerprint && !completeDiscovery(plan)) {
    analysisLog("Source discovery is still partial. Available screens will be saved, and the next analyze will resume the missing reviews.", true);
  }
  const previewReuse = last && plan ? reuseRendering(plan, last) : undefined;
  if (endpoint && plan && (cache || values.plan) &&
      (dataPaths.length || !captureContext?.network.allowReads.length && !captureContext?.network.allowGraphqlReads.length)) {
    const paths = dataPaths.length ? dataPaths : dataTargetsFromGraph(plan);
    if (paths.length) {
      reportStage("data", "running", "Prepare fixtures for the planned screens");
      plan = await planDataFixtures(plan, project.outputDirectory, paths, endpoint, undefined, { sources: inventory?.sources, jobs, cache });
      reportStage("data", "done");
    }
  }

  let reusedApp = false;
  async function runApp() {
    reportStage("render", "running", "Connect to the frontend development server");
    const appKey = `app-${input}`;
    let vite: Awaited<ReturnType<typeof analysisServerSettings>> | undefined;
    async function frontendServer() {
      if (command !== "analyze") return project.serverValue ? undefined : startProjectServer(appDirectory, [], project.projectPath, port, isolated, hybrid);
      if (!app?.framework || app.framework === "vite") {
        vite = await analysisServerSettings(appDirectory, app?.script).catch((error) => {
          if (!project.serverValue) throw error;
          return undefined;
        });
      }
      if (project.serverValue) return;
      const savedOrigin = managed && new URL(managed.origin);
      const origin = storage && port ? await storageFrontendOrigin(storage, port) :
        savedOrigin && (!port || Number(savedOrigin.port || (savedOrigin.protocol === "https:" ? 443 : 80)) === port) ? savedOrigin.origin : undefined;
      return startAnalysisServer(vite!, project.projectPath, { port, origin, isolatedExploration: isolated, hybrid });
    }
    const runtime = await frontendServer().catch((error: unknown) => {
      throw new Error(`Frontend startup failed in ${appDirectory}. Check the local dev server or set --server-url. ${error instanceof Error ? error.message : String(error)}`);
    });
    try {
      const options: ReturnType<typeof resolveCaptureOptions> & { scopePaths?: string[] } =
        resolveCaptureOptions(values, cwd, project, project.serverValue ?? runtime!.url, appDirectory);
      if (runtime && "reused" in runtime && runtime.reused) analysisLog(`Reused the project's development server at ${options.server.origin}.`, true);
      if (values.tab?.length && plan) {
        const roots = tabEntries(plan, values.tab);
        options.startUrls = roots.map(({ path }) => new URL(path, options.server));
        options.defaultStart = false;
        options.scopePaths = [...roots.map(({ path }) => path), ...plan.targets.flatMap(({ path }) => path ?? [])];
      }
      if (values["plan-only"] && !plan) throw new Error("A source plan is required for --plan-only.");
      if (command !== "analyze") return plan ? await capturePlan(options, plan, values.repair, !values["plan-only"]) : await captureExplorer({
        ...options, explore: project.settings.explore !== false, dataProfiles: collectionProfiles(project.settings.collectionVariants, options),
      }, project.configPath, !project.serverValue, explorerCheckpoint);
      reportStage("render", "pending");
      reportStage("auth", "running", "Check whether screens need a test session");
      let sources = inventory?.sources;
      const authEnvironment = { connection: { proxy: (url: URL) => proxyTarget(vite?.config.server.proxy, url) }, env: vite?.config.env ?? {},
        sources: async () => sources ??= (await inventoryProject(project.projectPath, project.outputDirectory)).sources };
      let session = !isolated && !options.storageStatePath && !values.guest
        ? await prepareAuthentication(options, plan!, auth, store!, authEnvironment, managed, values.reauth ? storedSession?.paths : undefined) : undefined;
      async function runPass() {
        const active = session?.path || options.storageStatePath;
        const visualOrigins=isolated ? [] : await approvedImageOrigins(project.outputDirectory,project.projectPath);
        const baseNetwork=session?.network??options.network;
        // 캐시 조회 이후 세션 파일이 교체돼도 새 계정의 캡처가 원래 계정의 결과에 섞이지 않게 한다.
        const expectedScope = active ? captureScope({ ...options, network: baseNetwork },
          await loadCaptureStorage(active, options.server, session?.apiOrigins)) : undefined;
        const runtimeOptions = { ...options, storageStatePath: active, expectedScope,
          network: {...baseNetwork,imageOrigins:[...new Set([...baseNetwork.imageOrigins,...visualOrigins])]},
          ...(session?.apiOrigins?.length ? { apiOrigins: session.apiOrigins } : {}) };
        renderingCache = await renderingCacheFor(runtimeOptions, expectedScope);
        const savedApp = await readVisualResult(await renderingCache?.result(appKey));
        const snapshot = savedApp ?? await readVisualResult(await renderingCache?.result("run-latest"));
        if (snapshot) await verifyCachedCapture(runtimeOptions, snapshot);
        let canReuse = isolated || !snapshot || !active || Boolean(session?.path);
        if (!canReuse && snapshot && active) {
          const protectedPaths = snapshot.run.discovery?.targets.flatMap(({ kind, path, requiresAuth, status }) =>
            requiresAuth && status === "captured" && kind === "route" && path && !/[:*]/.test(path) ? [path] : []).slice(0, 3) ?? [];
          const checks = protectedPaths.length ? await probeAuthentication(runtimeOptions, protectedPaths, active).catch(() => []) : [];
          canReuse = !protectedPaths.length || checks.some(({ ready }) => ready) && !checks.some(({ gated, authError }) => gated || authError);
          if (!canReuse) analysisLog("The configured test session could not be verified. Recheck or replace the storage state.", true);
        }
        const recovered = !isolated && snapshot ? await recoveredTestReads(snapshot.run, runtimeOptions, authEnvironment.connection) : undefined;
        if (workflow?.action !== "resume" && canReuse && !recovered?.size && savedApp && hasRenderedScreen(savedApp.run) && completeDiscovery(savedApp.plan) && feedbackComplete(savedApp.run) &&
            (isolated || active || values.guest || !interactiveAuth() || !authenticationFailures(savedApp.run).length)) {
          reportStage("auth", active ? "reused" : "done");
          const origins=isolated ? [] : await approveImageOrigins(project.outputDirectory,project.projectPath,pendingImageOrigins(savedApp.run));
          runtimeOptions.network.imageOrigins=[...new Set([...runtimeOptions.network.imageOrigins,...origins])];
          const checked=await refreshVisualRun(runtimeOptions,savedApp,runtimeOptions.network);
          if(checked.directory!==savedApp.directory&&renderingCache)await renderingCache.writeResult(appKey,checked.directory);
          reportCachedRun(checked.run, false);
          reusedApp = true;
          analysisLog(checked.directory===savedApp.directory?"Reused complete analysis. No source batches or rendering were needed.":"Reused source and transition analysis; refreshed only visual assets.");
          return { directory: checked.directory, failures: [] };
        }
        const recent = canReuse ? snapshot : undefined;
        const imported = !recent && canReuse && configuredReuse ? configuredReuse : undefined;
        if (imported) await verifyCaptureContext(runtimeOptions, imported);
        const prior = recent ?? imported;
        const paths = new Set(session?.protectedPaths);
        const current = paths.size ? { ...plan!, targets: plan!.targets.map((target) => target.path && paths.has(target.path)
          ? { ...target, requiresAuth: true } : target) } : plan!;
        const reuse = prior && reuseRendering(current, prior, false, recovered);
        // 관계 작업이 완료되거나 새로운 소스 대상이 추가되면 오래된 런타임 계획으로 덮어쓰지 않는다.
        const runtimeInput = fingerprint(JSON.stringify([runtimeWork(current, Boolean(active)),
          current.structure?.relationshipAnalysis, current.targets.map(({ id, parentId, path, evidence }) => [id, parentId, path, evidence]),
          current.structure?.transitions.map(({ id, from, to, flow, operations }) => [id, from, to, flow, operations])]));
        reportStage("auth", values.guest ? "skipped" : "done");
        const result = await analyzeProject(runtimeOptions, reuse?.plan ?? current, { jobs, maxPasses, endpoint, explore: !values["plan-only"], reuse,
          sources: inventory?.sources, resumePending: workflow?.action === "resume", connection: authEnvironment.connection,
          cache: canReuse && renderingCache ? { store: renderingCache, key: appKey, input: runtimeInput } : undefined });
        const savedVisual=await readRun(dirname(result.directory),basename(result.directory));
        let directory=result.directory;
        if(savedVisual){
          await verifyCachedCapture(runtimeOptions, savedVisual);
          const origins=isolated ? [] : await approveImageOrigins(project.outputDirectory,project.projectPath,pendingImageOrigins(savedVisual.run));
          runtimeOptions.network.imageOrigins=[...new Set([...runtimeOptions.network.imageOrigins,...origins])];
          directory=(await refreshVisualRun(runtimeOptions,savedVisual,runtimeOptions.network)).directory;
        }
        if (renderingCache && await stableInput()) await renderingCache.writeResult(appKey, directory);
        return {...result,directory};
      }
      let result = await runPass();
      if (!isolated && !options.storageStatePath && !session && !values.guest && interactiveAuth()) {
        const run = analysisRunSchema.parse(JSON.parse(await readFile(join(result.directory, "result.json"), "utf8")));
        const paths = authenticationFailures(run);
        if (paths.length) {
          reportStage("auth", "running", "Check protected screens observed during capture");
          session = await prepareAuthentication(options, plan!, auth, store!, authEnvironment, managed, paths);
          if (session?.path) result = await runPass();
          else reportStage("auth", "done");
        }
      }
      return result;
    } finally {
      await runtime?.close();
    }
  }
  const previewOptions = wantPreviews ? captureContext : undefined;
  if (values["preview-only"]) {
    reportStage("auth", "skipped");
    reportStage("data", "skipped");
    reportStage("review", "skipped");
    reportStage("render", "running", "Render the component previews");
  }
  let replay = values["preview-only"] ? undefined : runApp;
  if (!isolated && previewOptions && replay && interactiveAuth() && !storage && !values.guest) {
    // 첫 캡처에서 뒤늦게 로그인 화면이 발견될 수 있어 앱 재생이 끝날 때까지 프리뷰 예산을 사용하지 않는다.
    const [app] = await Promise.allSettled([replay()]);
    if (app.status === "rejected" && app.reason instanceof AuthenticationPromptError) throw app.reason;
    replay = async () => {
      if (app.status === "rejected") throw app.reason;
      return app.value;
    };
  }
  const result = previewOptions ? await analyzeHybrid(previewOptions, plan!, {
    jobs, attempts, limit: limit ?? previewOptions.limits.maxNodes, focus: values["preview-for"],
  }, replay, previewReuse, cache && { store: cache, key: `preview-${isolated ? "isolated-" : ""}${input}` }) : await runApp();
  for (const failure of result.failures) analysisLog(failure.message, true);
  if (command === "analyze") {
    reportStage("render", "running", "Validate the saved storyboard");
    const manifest = analysisRunSchema.parse(JSON.parse(await readFile(join(result.directory, "result.json"), "utf8")));
    reportRendered(manifest);
    diagnoseRendering(manifest, result.directory);
    reportStage("render", reusedApp && !previewOptions ? "reused" : "done");
    return publish(result.directory);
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
  if (hasFailedTestReads(run)) return false;
  if (run.exploration?.events?.some(({ status }) => status === "deferred")) return false;
  const feedback = run.discovery?.feedback;
  if (!feedback || feedback.stop === "stable") return true;
  if (feedback.stop === "analysis-failed") return false;
  const discovery = run.discovery!;
  return !run.candidates?.length && !appTargets(discovery).some(({ status }) => status !== "captured") &&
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
      access === "login-required" || access !== "role-required" && network?.responses?.some(({ outcome }) => outcome === "auth-error"))));
  const roleGate = diagnostics.some(({ code }) => code === "role-required");
  if (roleGate) analysisLog("A role gate was displayed. Use a separate authorized test session for this role.", true);
  if (auth || authGate) analysisLog("Protected screens need a test session for this origin. Set config storageState or --storage-state and configure read-only test data.", true);
  const emptyOnly = emptyDataScreens(run);
  if (emptyOnly) analysisLog(`Populated data was not verified for ${emptyOnly} screen(s) with empty data. See the saved read diagnostics.`, true);
  if (hasRenderedScreen(run)) return;
  const startup = discovery?.diagnostics.find((line) => line.startsWith("App replay unavailable:") || line.startsWith("Component preview unavailable:"));
  const routeCount = discovery?.targets.filter(({ kind, path }) => kind === "route" && path).length ?? 0;
  const reason = startup ?? (auth || authGate ? "The app reached an authentication gate before a verified screen rendered." :
    roleGate ? "The app displayed a role restriction before a verified screen rendered." :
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
  return plan.inventory.files.every(({ status, path }) => status !== "unanalyzed" || Boolean(plan.inventory.scopedFiles && !plan.inventory.scopedFiles.includes(path))) &&
    mode === (sourceOnly ? "source" : "runtime") &&
    plan.structure?.relationshipAnalysis?.status === "complete" && plan.structure.relationshipAnalysis.pending.length === 0;
}

/** 완료된 계획도 검증된 파일, 진입점과 화면 수를 같은 이벤트 형식으로 전달한다. */
function reportPlan(plan: ProjectPlan, sourceOnly = false) {
  const { analyzed: done, unanalyzed } = reviewInventory(plan.inventory);
  const relationships = plan.structure?.relationshipAnalysis;
  reportProgress({ type: "metrics", values: {
    files: { done, total: done + unanalyzed, reused: done, requested: 0 },
    relationships: relationships && { done: relationships.reviewed.length,
      total: relationships.reviewed.length + relationships.pending.length, reused: relationships.reviewed.length },
    screens: { discovered: plan.targets.filter(({ kind }) => kind !== "component").length },
  } });
  reportStage("source", unanalyzed ? "partial" : "reused");
  reportStage("relationships", completeDiscovery(plan, sourceOnly) ? "reused" : relationships ? "partial" : "skipped");
}

function reportRendered(run: AnalysisRun, reusedCaptures?: number) {
  reportProgress({ type: "metrics", values: {
    screens: captureProgress(run.screens, run.discovery, run.routeInventory, run.candidates),
    ...(reusedCaptures !== undefined ? { reusedCaptures } : {}),
  } });
}

function reportCachedRun(run: AnalysisRun, skipAuth = true) {
  const frames = run.screens.flatMap(({ instances }) => instances.flatMap(({ states }) => states)).length +
    (run.discovery?.previews?.filter(({ frame }) => frame).length ?? 0);
  reportRendered(run, frames);
  reportProgress({ type: "metrics", values: { reusedTransitions: run.transitions.filter(({ trigger }) => trigger !== "direct-url").length,
    reusedProfiles: run.discovery?.dataProfiles?.filter(({ status }) => status === "verified").length ?? 0 } });
  if (skipAuth) reportStage("auth", "skipped");
  for (const stage of ["data", "render"] as const) reportStage(stage, "reused");
  reportStage("review", coverageReport(run).partial ? "partial" : "reused");
}

async function showAnalysis(directory: string, noView?: boolean, workflow?: AnalysisWorkflow, manifest?: AnalysisRun) {
  analysisOutput(directory);
  const summary = workflow ? summarizeRun(manifest ?? analysisRunSchema.parse(
    JSON.parse(await readFile(join(directory, "result.json"), "utf8"))), directory) : undefined;
  if (noView) {
    reportStage("code", "skipped");
    reportStage("viewer", "skipped");
    return summary;
  }
  reportStage("code", "running", "Load the storyboard and connect source references");
  const viewer = await serveStoryboard(directory, () => {
    reportStage("code", "done");
    reportStage("viewer", "running", "Start the local viewer server");
  });
  reportStage("viewer", "done");
  analysisOutput("Viewer: " + viewer.url);
  if (summary) summary.viewer = { url: viewer.url,
    close: () => new Promise<void>((done) => viewer.server.close(() => done())) };
  return summary;
}

// 상주 서버는 요청별로 집계한다. 시작할 때 측정을 끝내면 실행 중 호출 수가 0으로 남는다.
const run = !["mcp","explore"].includes(process.argv[2]) && (process.argv.includes("--goal-ai") || process.env.APP_STORYBOARD_MAX_AI_CALLS !== undefined ||
  ["source", "analyze", "wireframe", "refresh-images"].includes(process.argv[2])) && !process.argv.includes("--help") ? () => measureAnalysis(main) : main;
async function runCommand() {
  const interactive = ["analyze","refresh-images"].includes(process.argv[2]) && process.stdin.isTTY && process.stderr.isTTY && process.stdout.isTTY &&
    !process.env.CI && process.env.TERM !== "dumb" &&
    !process.argv.some((value) => value === "--verbose" || value === "--help" || value === "--forget-session");
  if (!interactive) return run();
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  const { runTerminalProgress } = await import("./terminal-progress.js");
  return runTerminalProgress(version, (workflow) => measureAnalysis(() => main(workflow)),process.argv[2]==="refresh-images");
}
await runCommand().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = error instanceof AuthenticationPromptError ? error.exitCode : 1;
});
