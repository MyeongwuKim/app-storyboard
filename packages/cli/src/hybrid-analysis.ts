import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { analysisRunSchema } from "@app-storyboard/core/result";
import type { AnalysisRun } from "@app-storyboard/core/result";
import type { ProjectPlan } from "@app-storyboard/core/plan";
import type { captureStoryboard } from "@app-storyboard/core/capture";
import type { resolveCaptureOptions } from "./config.js";
import { renderComponentPreviews } from "./component-previews.js";
import { readPlan, writePlan } from "./plan-execution.js";

type CaptureResult = Awaited<ReturnType<typeof captureStoryboard>>;
type Options = ReturnType<typeof resolveCaptureOptions>;

/** 프리뷰 이미지와 앱 재생 증거를 같은 화면 ID에 저장한다. 한 실행이 막혀도 다른 증거를 보존한다. */
export async function analyzeHybrid(options: Options, initial: ProjectPlan,
  settings: Parameters<typeof renderComponentPreviews>[3], runApp?: () => Promise<CaptureResult>) {
  await mkdir(options.outputDirectory, { recursive: true });
  const scratch = await mkdtemp(join(options.outputDirectory, "preview-"));
  const startedAt = new Date().toISOString();
  try {
    const [previewResult, app] = await Promise.allSettled([
      renderComponentPreviews(options, initial, scratch, settings),
      runApp?.(),
    ]);
    const preview = previewResult.status === "fulfilled" ? previewResult.value : { reports: [], plans: [] };
    const capture = app.status === "fulfilled" ? app.value : undefined;
    const directory = capture?.directory ?? await mkdtemp(join(options.outputDirectory, "run-"));
    const manifest = join(directory, "result.json");
    const planFile = join(directory, "plan.json");
    const run: AnalysisRun = capture ? analysisRunSchema.parse(JSON.parse(await readFile(manifest, "utf8"))) : {
      schemaVersion: 1, projectPath: initial.projectPath, viewport: options.viewport,
      startUrl: options.startUrls[0].href, startedAt, finishedAt: new Date().toISOString(), screens: [], transitions: [],
      discovery: { structure: initial.structure, inventory: { analyzed: 0, unanalyzed: 0, excluded: 0 },
        targets: initial.targets.map((target) => ({ ...target, status: "unattempted", reason: app.status === "rejected" ?
          "The app replay did not start." : "App replay was not requested." })), diagnostics: [...initial.diagnostics] },
    };
    const discovery = run.discovery!;
    if (!capture) for (const { status } of initial.inventory.files) discovery.inventory[status]++;
    if (app.status === "rejected") discovery.diagnostics.push("App replay unavailable: " +
      (app.reason instanceof Error ? app.reason.message : String(app.reason)));
    if (previewResult.status === "rejected") discovery.diagnostics.push("Component preview unavailable: " +
      (previewResult.reason instanceof Error ? previewResult.reason.message : String(previewResult.reason)));
    discovery.previews = preview.reports;
    await mkdir(join(directory, "captures"), { recursive: true });
    await Promise.all(preview.reports.flatMap(({ frame }) => [frame?.capture, frame?.fullCapture]
      .flatMap((image) => image ? [copyFile(join(scratch, image.file), join(directory, image.file))] : [])));
    const finalPlan = capture ? await readPlan(planFile) : initial;
    await writePlan(planFile, { ...finalPlan, previews: preview.plans });
    await writeFile(manifest + ".tmp", JSON.stringify(analysisRunSchema.parse(run), null, 2) + "\n");
    await rename(manifest + ".tmp", manifest);
    return { directory, failures: capture?.failures ?? [] };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
