import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { captureStoryboard } from "@app-storyboard/core/capture";
import { serveStoryboard } from "@app-storyboard/viewer/server";
import { resolveCaptureOptions, resolveProjectSettings } from "./config.js";
import { discoverProject } from "./discovery.js";
import { capturePlan, createPlanPath, readPlan, writePlan } from "./plan-execution.js";
import { startProjectServer } from "./runtime.js";
import { dataTargetsFromGraph, dataTargetsFromRun, planDataFixtures } from "./data-discovery.js";
import { analysisRunSchema } from "@app-storyboard/core/result";
import { analyzeProject } from "./analyze.js";
import { scopePlan, tabEntries } from "./tab-scope.js";
import { analyzeHybrid } from "./hybrid-analysis.js";
import { writeWireframeRun } from "./wireframe-analysis.js";
import { inventoryProject } from "./inventory.js";

const help = [
  "App Storyboard Explorer",
  "",
  "app-storyboard analyze [--project <directory>] [--plan <file> | --resume <plan.json>] [--output <directory>] [--no-view]",
  "app-storyboard analyze --with-capture [--server-url <url>] [--preview-only | --app-only] [--tab <name|path>] [--max-passes <number>]",
  "app-storyboard wireframe [--project <directory>] [--plan <file>] [--no-view]",
  "app-storyboard discover [--project <directory>] [--output <directory>] [--resume <plan.json>] [--jobs <number>] [--max-batches <number>]",
  "app-storyboard capture [--plan <file> [--repair] [--plan-only] [--tab <name|path>]] [--server-url <url>] [--project <directory>] [--start-url <path> ...] [--output <directory>] [--config <file>] [--storage-state <test-session.json|->]",
  "app-storyboard data --plan <file> --data-for <route> ... --data-endpoint <local path>",
  "app-storyboard data --from-result <run directory> --data-endpoint <local path>",
  "app-storyboard view --result <directory> [--result <directory> ...]",
  "",
  "analyze and wireframe draw source-based screens and code flows. Use capture or analyze --with-capture for browser-based evidence.",
  "discover prints a saved plan path. capture prints the saved run directory.",
  "capture without --plan uses the browser-driven explorer and configured scenarios.",
  "Use repeated --start-url flags or a startUrls array in app-storyboard.config.json.",
  "Use --storage-state - to read Playwright test session JSON from stdin without a session file.",
].join("\n");

/** analyze 기본 경로는 소스 분석만 수행한다. 캡처를 요청한 경우 앱 서버를 실행하고 닫는다. */
async function main() {
  const [requested, ...args] = process.argv.slice(2);
  const command = requested === "wireframe" ? "analyze" : requested;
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

  if (command !== "analyze" && command !== "discover" && command !== "capture" && command !== "data") {
    throw new Error(`Unknown command: ${command}. Run app-storyboard --help.`);
  }
  const { values } = parseArgs({ args, options: {
    config: { type: "string" }, project: { type: "string" }, "server-url": { type: "string" },
    "start-url": { type: "string", multiple: true }, output: { type: "string" }, "storage-state": { type: "string" },
    plan: { type: "string" }, resume: { type: "string" }, jobs: { type: "string" },
    "max-batches": { type: "string" }, "no-view": { type: "boolean" }, repair: { type: "boolean" }, "plan-only": { type: "boolean" },
    "max-passes": { type: "string" }, "with-capture": { type: "boolean" },
    "preview-only": { type: "boolean" }, "app-only": { type: "boolean" },
    "preview-limit": { type: "string" }, "preview-attempts": { type: "string" },
    "preview-for": { type: "string", multiple: true },
    tab: { type: "string", multiple: true },
    "data-for": { type: "string", multiple: true }, "data-endpoint": { type: "string" }, "from-result": { type: "string" },
  } });
  const captureRequested = Boolean(values["with-capture"] || values["app-only"] || values["preview-only"] || values["server-url"] ||
    values["start-url"] || values["storage-state"] || values["plan-only"] || values["max-passes"] || values["preview-for"] || values["preview-limit"] ||
    values["preview-attempts"] || values["data-for"] || values["data-endpoint"]);
  if (requested === "wireframe" && captureRequested) throw new Error("Use analyze --with-capture to request runtime evidence.");
  if (values["with-capture"] && command !== "analyze") throw new Error("Use --with-capture with analyze.");
  const sourceOnly = command === "analyze" && !captureRequested;
  if (values.plan && command === "discover") throw new Error("Use --resume to continue discovery.");
  if (values.tab?.length && (sourceOnly || command === "discover" || command === "data")) {
    throw new Error("Use --tab with capture --plan or analyze --with-capture.");
  }
  if (values.plan && values.resume) throw new Error("Choose --plan or --resume.");
  if (values.repair && (command !== "capture" || !values.plan)) throw new Error("Use --repair with capture --plan.");
  if (values.resume && command === "capture") throw new Error("Use --resume with discover or analyze.");
  const maxBatches = values["max-batches"] === undefined ? undefined : Number(values["max-batches"]);
  if (maxBatches !== undefined && (!Number.isSafeInteger(maxBatches) || maxBatches < 1)) throw new Error("--max-batches must be a positive integer.");
  const jobs = Number(values.jobs ?? 4);
  if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error("--jobs must be a positive integer.");
  const maxPasses = Number(values["max-passes"] ?? 5);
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
  const previousRun = values["from-result"] ? resolve(cwd, values["from-result"]) : undefined;
  let plan = values.plan ? await readPlan(resolve(cwd, values.plan)) : previousRun ? await readPlan(resolve(previousRun, "plan.json")) : undefined;
  const resume = values.resume ? await readPlan(resolve(cwd, values.resume)) : undefined;
  const project = await resolveProjectSettings({ ...values, project: values.project ?? plan?.projectPath ?? resume?.projectPath }, cwd);
  if (sourceOnly) {
    if (plan && await realpath(project.projectPath) !== plan.projectPath) {
      throw new Error("The source plan belongs to a different project.");
    }
    if (plan) {
      const current = await inventoryProject(project.projectPath, project.outputDirectory);
      const approved = new Map(current.sources.map(({ file }) => [file.path, file.hash]));
      if (plan.inventory.files.some(({ path, hash, status }) => status !== "excluded" && hash && approved.get(path) !== hash)) {
        throw new Error("The source changed after the plan was created. Recheck it with analyze --resume.");
      }
      plan = { ...plan, inventory: { ...plan.inventory, files: plan.inventory.files.filter(({ path, status }) => status === "excluded" || approved.has(path)) } };
    }
    if (!plan) {
      const checkpoint = await createPlanPath(project.outputDirectory);
      console.error("Discovery checkpoint: " + checkpoint);
      plan = await discoverProject(project.projectPath, project.outputDirectory, {
        jobs, maxBatches, resume, sourceOnly: true, checkpoint: (snapshot) => writePlan(checkpoint, snapshot),
      });
    }
    const directory = await writeWireframeRun(plan, project.outputDirectory, project.settings.viewport);
    console.log(directory);
    if (!values["no-view"]) console.log("Viewer: " + (await serveStoryboard(directory)).url);
    return;
  }
  const prior = previousRun && analysisRunSchema.parse(JSON.parse(await readFile(resolve(previousRun, "result.json"), "utf8")));
  if (prior && plan?.projectPath !== prior.projectPath) throw new Error("The result belongs to a different project.");
  const dataPaths = values["data-for"] ?? (prior ? dataTargetsFromRun(prior) : []);
  const endpoint = values["data-endpoint"];
  if (command === "data" && (!plan || !dataPaths.length)) {
    throw new Error(prior ? "No observed empty collection or missing follow-up read. Use --data-for to select source-backed routes." : "Set --plan and at least one --data-for.");
  }
  if ((dataPaths.length || endpoint) && (!endpoint || !/^\/(?![\/\\])[^?#\\\s]*$/.test(endpoint))) {
    throw new Error("Set --data-endpoint to the app's local read endpoint.");
  }
  if (command === "capture" && (dataPaths.length || endpoint)) throw new Error("Use data or analyze to generate fixtures.");
  if (command === "data") {
    const path = await createPlanPath(project.outputDirectory);
    const augmented = await planDataFixtures(plan!, project.outputDirectory, dataPaths, endpoint!, prior || undefined);
    await writePlan(path, augmented);
    for (const message of augmented.diagnostics.slice(plan!.diagnostics.length)) console.error(message);
    console.error(`${augmented.dataProfiles?.length ?? 0} validated data profiles.`);
    console.log(path);
    return;
  }
  if (command !== "capture" && !plan) {
    const path = await createPlanPath(project.outputDirectory);
    console.error("Discovery checkpoint: " + path);
    plan = await discoverProject(project.projectPath, project.outputDirectory,
      { resume, maxBatches, jobs, focus: [...(values.tab ?? []), ...dataPaths], runtimeFeedback: command === "analyze",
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

  async function runApp() {
    const runtime = project.serverValue ? undefined : await startProjectServer(project.projectPath);
    try {
      const options: ReturnType<typeof resolveCaptureOptions> & { scopePaths?: string[] } =
        resolveCaptureOptions(values, cwd, project, project.serverValue ?? runtime!.url);
      if (values.tab?.length && plan) {
        const roots = tabEntries(plan, values.tab);
        options.startUrls = roots.map(({ path }) => new URL(path, options.server));
        options.defaultStart = false;
        options.scopePaths = [...roots.map(({ path }) => path), ...plan.targets.flatMap(({ path }) => path ?? [])];
      }
      if (values["plan-only"] && !plan) throw new Error("A source plan is required for --plan-only.");
      return command === "analyze" ? await analyzeProject(options, plan!, { jobs, maxPasses, endpoint, explore: !values["plan-only"] })
        : plan ? await capturePlan(options, plan, values.repair, !values["plan-only"]) : await captureStoryboard(options);
    } finally {
      await runtime?.close();
    }
  }
  const previewOptions = command === "analyze" && !values["app-only"] &&
    resolveCaptureOptions(values, cwd, project, project.serverValue ?? "http://127.0.0.1");
  const result = previewOptions ? await analyzeHybrid(previewOptions, plan!, {
    jobs, attempts, limit: limit ?? previewOptions.limits.maxNodes, focus: values["preview-for"],
  }, values["preview-only"] ? undefined : runApp) : await runApp();
  for (const failure of result.failures) console.error(failure.message);
  console.log(result.directory);
  if (command === "analyze" && !values["no-view"]) console.log("Viewer: " + (await serveStoryboard(result.directory)).url);
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
