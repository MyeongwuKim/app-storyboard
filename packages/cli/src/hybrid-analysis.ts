import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { analysisRunSchema, previewReportSchema } from "@app-storyboard/core/result";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { planSchema, previewPlanSchema } from "@app-storyboard/core/plan";
import type { ProjectPlan } from "@app-storyboard/core/plan";
import { captureScope, saveCaptureScope } from "@app-storyboard/core/capture-session";
import type { captureStoryboard } from "@app-storyboard/core/capture";
import type { resolveCaptureOptions } from "./config.js";
import { renderComponentPreviews } from "./component-previews.js";
import type { SavedPreview } from "./component-previews.js";
import { readPlan, writePlan } from "./plan-execution.js";
import type { reuseRendering } from "./render-reuse.js";
import { writeAnalysisResult, type AnalysisCache } from "./analysis-cache.js";
import { fingerprint, reviewInventory } from "./inventory.js";

type CaptureResult = Awaited<ReturnType<typeof captureStoryboard>>;
type Options = ReturnType<typeof resolveCaptureOptions>;

/** 프리뷰 이미지와 앱 재생 증거를 같은 화면 ID에 저장한다. 한 실행이 막혀도 다른 증거를 보존한다. */
export async function analyzeHybrid(options: Options, initial: ProjectPlan,
  settings: Parameters<typeof renderComponentPreviews>[3], runApp?: () => Promise<CaptureResult>, reuse?: ReturnType<typeof reuseRendering>,
  cache?: { store: AnalysisCache; key: string }) {
  await mkdir(options.outputDirectory, { recursive: true });
  const scratch = await mkdtemp(join(options.outputDirectory, "preview-"));
  const startedAt = new Date().toISOString();
  try {
    const input = cache && fingerprint(JSON.stringify(planSchema.parse(initial)));
    const previews = new Map<string, SavedPreview>();
    if (reuse) for (const report of reuse.reports) {
      const plan = reuse.previews.get(report.targetId);
      if (plan) previews.set(report.targetId, { report, plan, directory: reuse.app.directory });
    }
    const saved = cache && await cache.store.resumeState(cache.key) as { input?: string; directory?: string; items?: unknown[] } | undefined;
    if (saved?.input === input && saved?.directory && /^preview-[a-z0-9]+$/i.test(saved.directory) && Array.isArray(saved.items)) {
      for (const item of saved.items as { plan?: unknown; report?: unknown }[]) {
        const plan = previewPlanSchema.safeParse(item?.plan);
        const report = previewReportSchema.safeParse(item?.report);
        if (plan.success && report.success && report.data.frame && plan.data.targetId === report.data.targetId) {
          previews.set(plan.data.targetId, { plan: plan.data, report: report.data, directory: join(options.outputDirectory, saved.directory) });
        }
      }
    }
    // 프리뷰는 브라우저가 끝난 묶음까지 남기므로 다음 실행은 성공한 프레임을 다시 생성하지 않는다.
    const checkpoint: Parameters<typeof renderComponentPreviews>[5] = cache && (async ({ reports, plans }) => {
      const rendered = new Map(reports.filter(({ status }) => status === "rendered").map((report) => [report.targetId, report]));
      if (!rendered.size) return;
      await cache.store.writeState(cache.key, { input, directory: basename(scratch), items: plans.flatMap((plan) => {
        const report = rendered.get(plan.targetId);
        return report ? [{ plan, report }] : [];
      }) });
    });
    const [previewResult, app] = await Promise.allSettled([
      renderComponentPreviews(options, initial, scratch, settings, previews, checkpoint),
      runApp?.(),
    ]);
    const preview = previewResult.status === "fulfilled" ? previewResult.value : { reports: [], plans: [] };
    const capture = app.status === "fulfilled" ? app.value : undefined;
    const directory = capture && !cache ? capture.directory : await mkdtemp(join(options.outputDirectory, "run-"));
    const planFile = join(directory, "plan.json");
    const run: AnalysisRun = capture ? analysisRunSchema.parse(JSON.parse(await readFile(join(capture.directory, "result.json"), "utf8"))) : {
      schemaVersion: 1, projectPath: initial.projectPath, viewport: options.viewport, isolatedExploration: options.isolatedExploration || undefined,
      startUrl: options.startUrls[0].href, startedAt, finishedAt: new Date().toISOString(), screens: [], transitions: [],
      discovery: { structure: initial.structure, inventory: reviewInventory(initial.inventory),
        targets: initial.targets.map((target) => ({ ...target, status: "unattempted", reason: app.status === "rejected" ?
          "The app replay did not start." : "App replay was not requested." })), diagnostics: [...initial.diagnostics] },
    };
    const discovery = run.discovery!;
    if (app.status === "rejected") discovery.diagnostics.push("App replay unavailable: " +
      (app.reason instanceof Error ? app.reason.message : String(app.reason)));
    if (previewResult.status === "rejected") discovery.diagnostics.push("Component preview unavailable: " +
      (previewResult.reason instanceof Error ? previewResult.reason.message : String(previewResult.reason)));
    if (!runApp) discovery.previewOnly = true;
    discovery.previews = preview.reports;
    await mkdir(join(directory, "captures"), { recursive: true });
    if (!capture && options.isolatedExploration) await saveCaptureScope(directory, captureScope(options));
    if (capture && cache) {
      await copyFile(join(capture.directory, ".capture-scope"), join(directory, ".capture-scope"));
      const images = run.screens.flatMap(({ instances }) => instances.flatMap(({ states }) => states))
        .flatMap(({ capture, fullCapture }) => [capture, fullCapture].flatMap((image) => image?.file ?? []));
      await Promise.all([...new Set(images)].map((file) => copyFile(join(capture.directory, file), join(directory, file))));
    }
    await Promise.all(preview.reports.flatMap(({ frame }) => [frame?.capture, frame?.fullCapture]
      .flatMap((image) => image ? [copyFile(join(scratch, image.file), join(directory, image.file))] : [])));
    const finalPlan = capture ? await readPlan(join(capture.directory, "plan.json")) : initial;
    await writePlan(planFile, { ...finalPlan, previews: preview.plans });
    await writeAnalysisResult(directory, run);
    return { directory, failures: capture?.failures ?? [] };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
