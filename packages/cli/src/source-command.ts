import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildSourceBoard } from "@app-storyboard/core/source-board";
import { sourceBoardSchema, type SourceBoard } from "@app-storyboard/core/board-model";
import { analysisRunSchema, privacySettingsSchema } from "@app-storyboard/core/result";
import { frameReady } from "@app-storyboard/core/exploration-stats";
import { isRouteInstance } from "@app-storyboard/core/route-instance";
import { routeLocation } from "@app-storyboard/core/router-location";
import { serveStoryboard } from "@app-storyboard/viewer/server";
import { resolveProjectSettings, resolveCaptureOptions } from "./config.js";
import { resolveFrontend } from "./frontend.js";
import { inventoryProject } from "./inventory.js";
import { selectionSource, sourceKey } from "./explorer-checkpoint.js";
import { inferSourceFlows } from "./source-insights.js";
import { renderSourcePreviews } from "./source-preview.js";
import { analysisLog } from "./progress.js";

type Project = Awaited<ReturnType<typeof resolveProjectSettings>>;

/** 같은 소스·프론트엔드의 격리 캡처만 복사한다. 쿼리와 로그인 조건은 이미지의 실행 예에만 해당한다. */
async function attachCapture(board: SourceBoard, input: string, output: string, project: Project, app: string) {
  const dir = await realpath(input);
  const run = analysisRunSchema.parse(JSON.parse(await readFile(join(dir, "result.json"), "utf8")));
  const stamp = await readFile(join(dir, ".selection-source"), "utf8").catch(() => "");
  const sources = await sourceKey(project, project.configPath);
  const compatible = [true, false].some(hybrid => {
    const options = resolveCaptureOptions({ hybrid }, process.cwd(), project, run.startUrl, app);
    return stamp === selectionSource(options, sources) ||
      (!hybrid && stamp === selectionSource({ ...options, goalDirected: true }, sources));
  });
  if (!compatible || !run.isolatedExploration || run.projectPath !== project.projectPath || run.discovery) {
    throw new Error("Capture requires matching sources, frontend and isolated settings.");
  }
  await mkdir(join(output, "captures"), { recursive: true });
  const pages = board.pages.filter(p => !p.redirect);
  const attached = new Set<string>();
  for (const screen of run.screens) for (const instance of screen.instances) {
    const state = instance.states.find(s => s.id === instance.initialStateId);
    if (!state) continue;
    const path = routeLocation(new URL(state.url), run.routeInventory).pathname;
    const exact = pages.find(p => p.path === path);
    const matched = exact ? [exact] : pages.filter(p => isRouteInstance(p.path, path));
    if (matched.length !== 1 || attached.has(matched[0].id)) continue;
    const page = matched[0];
    if (!frameReady(state) || state.readiness?.status !== "ready" || state.network?.blocked.some(r => r.read) ||
        state.network?.responses?.some(r => r.outcome !== "ok")) {
      page.reason = "캡처 미표시 · " + (state.readiness?.reasons?.join(" / ") || "화면 또는 데이터 준비 미확인");
      continue;
    }
    if (!/^captures\/[\w-]+\.png$/.test(state.capture.file)) continue;
    const source = join(dir, state.capture.file);
    if (await realpath(source) !== source) continue;
    const file = "captures/page-" + (attached.size + 1) + ".png";
    await writeFile(join(output, file), await readFile(source), { flag: "wx", mode: 0o600 });
    board.images.push({ page: page.id, title: state.heading || page.name, kind: "capture", file,
      variant: run.session === "guest" ? "비로그인 · 격리 캡처" : "테스트 세션 · 격리 캡처" });
    attached.add(page.id);
  }
}

/** 소스 분석은 개발 서버 없이 완료된다. 원본 컴포넌트 실행과 저장된 화면 사용은 명시적으로 선택한다. */
export async function sourceCommand(args: string[], cwd: string) {
  const { values } = parseArgs({ args, options: {
    project: { type: "string" }, app: { type: "string" }, output: { type: "string" }, config: { type: "string" },
    "no-ai": { type: "boolean" }, "no-view": { type: "boolean" }, capture: { type: "string" },
    preview: { type: "boolean" }, "preview-limit": { type: "string" },
  } });
  const limit = Number(values["preview-limit"] ?? 10);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("--preview-limit must be a positive integer.");
  const project = await resolveProjectSettings(values, cwd);
  const { projectPath: root, outputDirectory: output } = project;
  const app = (await resolveFrontend(root, values.app)).directory;
  const { files, sources } = await inventoryProject(root, output);
  const snapshot = new Map(sources.filter(s => /\.[cm]?[jt]sx?$/.test(s.file.path)).map(s => [s.file.path, s.content]));
  const privacy = privacySettingsSchema.parse(project.settings.privacy ?? {});
  const board = buildSourceBoard(root, app, snapshot);
  await mkdir(output, { recursive: true });
  const dir = await mkdtemp(join(output, "source-"));
  if (values.capture) await attachCapture(board, resolve(cwd, values.capture), dir, project, app);
  if (!values["no-ai"]) {
    const hashes = new Map(files.flatMap(f => f.hash ? [[f.path, f.hash] as const] : []));
    await inferSourceFlows(board, hashes, join(output, ".source-cache"));
  } else board.notes.push("AI 해석 사용 안 함");
  if (values.preview) {
    try { await renderSourcePreviews(board, root, app, dir, limit, privacy, snapshot); }
    catch { board.notes.push("미리보기 실행 실패 · 로컬 Vite와 Chromium 설치 및 앱 의존성을 확인하세요."); }
  }
  for (const p of board.pages) if (!p.redirect && !board.images.some(i => i.page === p.id && i.kind === "capture" && i.file)) {
    p.reason ??= /[:*]/.test(p.path) ? "동적 경로 · 실제 파라미터와 연결된 화면 캡처가 없습니다." :
      "연결된 화면 캡처가 없어 소스 구조를 표시합니다.";
  }
  await writeFile(join(dir, "result.json"), JSON.stringify(sourceBoardSchema.parse(board), null, 2), { flag: "wx", mode: 0o600 });
  console.log(dir);
  for (const note of board.notes) analysisLog(note, true);
  if (!values["no-view"]) console.log((await serveStoryboard(dir)).url);
}
