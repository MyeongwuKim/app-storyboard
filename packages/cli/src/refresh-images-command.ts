import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readRun } from "./analysis-cache.js";
import { resolveProjectSettings, resolveCaptureOptions } from "./config.js";
import { resolveFrontend } from "./frontend.js";
import { sessionStore } from "./auth-session.js";
import { sessionReadNetwork } from "./auth-environment.js";
import { analysisServerSettings, startAnalysisServer, proxyTarget } from "./runtime.js";
import { rememberVisualResult } from "./visual-cache.js";
import { inventoryProject } from "./inventory.js";
import { approveImageOrigins, pendingImageOrigins } from "./image-approvals.js";
import { refreshVisualRun, verifyCaptureContext } from "./visual-refresh.js";
import { reportStage, analysisLog } from "./progress.js";

/** 기존 분석 디렉터리를 입력으로 받아 AI 호출 없이 시각적 의존 프레임만 다시 렌더링한다. */
export async function refreshImagesCommand(args: string[]) {
  const { values } = parseArgs({ args, options: {
    result: { type: "string" }, app: { type: "string" }, "storage-state": { type: "string" }, session: { type: "string" },
    "server-url": { type: "string" }, output: { type: "string" }, config: { type: "string" },
    "image-origin": { type: "string", multiple: true }, "live-root": { type: "boolean" },
    "no-view": { type: "boolean" }, verbose: { type: "boolean" },
  } });
  if (!values.result) throw new Error("Set --result to a saved analysis directory.");
  const path = resolve(values.result);
  const saved = await readRun(dirname(path), basename(path));
  if (!saved) throw new Error("The saved run or compatible analysis plan was not found.");
  const project = await resolveProjectSettings({ ...values, project: saved.plan.projectPath }, process.cwd());
  const isolated = project.settings.isolatedExploration === true;
  if (isolated !== Boolean(saved.run.isolatedExploration))
    throw new Error("The saved run and current isolatedExploration settings differ.");
  if (isolated && (values.session !== undefined || values["image-origin"] || values["live-root"]))
    throw new Error("isolatedExploration does not permit managed sessions, image approvals or live API comparisons.");
  const app = await resolveFrontend(saved.plan.projectPath, values.app ?? (typeof project.settings.app === "string" ? project.settings.app : undefined));
  const guest = saved.run.session !== "storage-state";
  if (guest && (values.session || values["storage-state"])) throw new Error("A guest capture cannot be refreshed with a test session.");
  if (values.session && values["storage-state"]) throw new Error("Choose either --session or --storage-state.");

  // 게스트 실행에는 설정에 남은 로그인 상태나 다른 계정의 API 승인을 적용하지 않는다.
  const managedStore = !isolated && !guest && (values.session || !values["storage-state"] && !project.settings.storageState)
    ? sessionStore(saved.plan.projectPath, app.directory, values.session ?? "default") : undefined;
  const managed = await managedStore?.read();
  const origin = new URL(saved.run.startUrl).origin;
  if (managedStore && managed?.origin !== origin) {
    throw new Error("The original test session is unavailable. Provide --storage-state or restore the session.");
  }
  const base = resolveCaptureOptions({ ...values, guest, "storage-state": managedStore?.path ?? values["storage-state"] },
    process.cwd(), project, project.serverValue ?? origin, app.directory);
  if (base.server.origin !== origin) throw new Error("Image refresh requires the saved frontend origin.");
  const inventory = await inventoryProject(project.projectPath, project.outputDirectory);
  if (saved.plan.inventory.fingerprint && saved.plan.inventory.fingerprint !== inventory.fingerprint) {
    throw new Error("The project's source has changed since the saved analysis; use normal incremental analyze before refreshing images.");
  }
  const vite = await analysisServerSettings(app.directory, app.script);
  const network = isolated ? base.network : sessionReadNetwork(base, managed?.apis ?? [], inventory.sources, { proxy: url => proxyTarget(vite.config.server.proxy, url) });
  const options = { ...base, network, viewport: saved.run.viewport, apiOrigins: managed?.apis?.map(api => api.url) };

  // 검증에 실패한 실행에서 이미지 승인이 저장되거나 개발 서버가 시작되지 않도록 먼저 확인한다.
  await verifyCaptureContext(options, saved);
  reportStage("project", "done");
  reportStage("source", "reused");
  reportStage("relationships", "reused");
  reportStage("auth", options.storageStatePath ? "reused" : "done");
  const origins = isolated ? [] : await approveImageOrigins(project.outputDirectory, project.projectPath, pendingImageOrigins(saved.run), values["image-origin"] ?? []);
  const runtime = project.serverValue ? undefined : await startAnalysisServer(vite, project.projectPath, { origin, isolatedExploration: isolated });
  try {
    if (runtime && new URL(runtime.url).origin !== origin) throw new Error("Image refresh requires the saved frontend origin.");
    const result = await refreshVisualRun(options, saved,
      { ...network, imageOrigins: [...new Set([...network.imageOrigins, ...origins])] }, true, values["live-root"]);
    await rememberVisualResult(saved.directory, result.directory);
    analysisLog("AI calls: 0 · original source, transitions and captured state IDs preserved.", true);
    return result;
  } finally { await runtime?.close(); }
}
