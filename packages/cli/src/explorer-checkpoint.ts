import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { captureStoryboard } from "@app-storyboard/core/capture";
import { captureScope, loadCaptureStorage, saveCaptureScope } from "@app-storyboard/core/capture-session";
import { analysisRunSchema, type AnalysisRun } from "@app-storyboard/core/result";
import { analysisEngineIdentity } from "./analysis-cache.js";
import { sessionProjectDirectory } from "./auth-session.js";
import type { resolveCaptureOptions } from "./config.js";
import { fingerprint, inventoryProject } from "./inventory.js";

type Options = ReturnType<typeof resolveCaptureOptions> & Pick<Parameters<typeof captureStoryboard>[0], "explore" | "dataProfiles">;

async function regularFile(path: string, limit: number, privateKey = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit ||
        privateKey && (stat.size !== 32 || stat.mode & 0o077)) throw new Error("Invalid checkpoint file.");
    return await file.readFile();
  } finally { await file.close(); }
}

/** 실행 폴더를 복사하거나 바꿔도 임의 작업을 서명할 수 없도록 키는 프로젝트 밖에 둔다. */
async function checkpointKey(options: Pick<Options, "projectPath" | "appDirectory">, resume: boolean) {
  const folder = sessionProjectDirectory(options.projectPath, options.appDirectory);
  const path = join(folder, ".checkpoint-key");
  if (!resume) await mkdir(folder, { recursive: true, mode: 0o700 });
  for (const item of [folder, dirname(folder)]) {
    const stat = await lstat(item);
    if (!stat.isDirectory() || stat.mode & 0o022 || process.getuid && stat.uid !== process.getuid()) {
      throw new Error("Invalid checkpoint key directory. Set APP_STORYBOARD_SESSION_DIR to a private location.");
    }
  }
  if (!resume) {
    try { await writeFile(path, randomBytes(32), { mode: 0o600, flag: "wx" }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  return regularFile(path, 32, true);
}

function images(run: AnalysisRun) {
  const files = new Set<string>();
  for (const screen of run.screens) for (const instance of screen.instances) for (const state of instance.states) {
    for (const frame of [state.capture, state.fullCapture]) if (frame) {
      if (!/^captures\/screen-\d+(?:-full)?\.png$/.test(frame.file)) throw new Error("Invalid checkpoint capture.");
      files.add(frame.file);
    }
  }
  return files;
}

export async function sourceKey(options: Pick<Options, "projectPath" | "outputDirectory">, configPath: string) {
  const { files } = await inventoryProject(options.projectPath, options.outputDirectory);
  if (files.some(file => file.reason === "File could not be read")) throw new Error("Cannot verify checkpoint sources.");
  // 실제 적용된 설정은 별도로 서명한다. 노드와 시간 예산은 재개 시 늘릴 수 있다.
  return fingerprint(JSON.stringify(files.filter(file => file.hash && resolve(options.projectPath, file.path) !== configPath)
    .map(file => [file.path, file.hash]).sort()));
}

function signature(key: Buffer, data: unknown) {
  return createHmac("sha256", key).update(JSON.stringify(data)).digest("hex");
}

/** 관리형 Vite의 임의 포트도 서명을 확인한 뒤 같은 루프백 주소로 복원한다. */
export async function readExplorerCheckpoint(path: string, output: string, projectPath: string, appDirectory: string) {
  try {
    const directory = basename(path) === "checkpoint.json" ? dirname(path) : path;
    if (!/^run-[a-z0-9]+$/i.test(basename(directory)) || await realpath(dirname(directory)) !== await realpath(output) ||
        !(await lstat(directory)).isDirectory() || !(await lstat(join(directory, "captures"))).isDirectory()) throw new Error();
    const key = await checkpointKey({ projectPath, appDirectory }, true);
    const { checkpointSignature, ...data } = JSON.parse((await regularFile(join(directory, "checkpoint.json"), 256 << 20)).toString());
    if (checkpointSignature !== signature(key, data)) throw new Error();
    const run = analysisRunSchema.parse(data);
    if (!run.isolatedExploration || !run.screens.length || run.projectPath !== projectPath) throw new Error();
    const { checkpointImages, checkpointContext, managedPort } = data;
    if (managedPort !== undefined && (!Number.isInteger(managedPort) || managedPort < 1024 || managedPort > 65535 ||
      new URL(run.startUrl).origin !== "http://127.0.0.1:" + managedPort)) throw new Error();
    return { directory, run, context: String(checkpointContext), hashes: checkpointImages as Record<string, string>,
      port: managedPort as number | undefined };
  } catch {
    throw new Error("Invalid or unsigned checkpoint. Use a local isolated run directory in the selected output directory.");
  }
}

type Checkpoint = Awaited<ReturnType<typeof readExplorerCheckpoint>>;

/** 재개 중 원본이 교체돼도 검증한 바이트만 core에 전달한다. */
async function restore({ directory, run, hashes }: Checkpoint, staging: string, scope: string) {
  if ((await regularFile(join(directory, ".capture-scope"), 64)).toString() !== scope) throw new Error();
  await mkdir(join(staging, "captures"));
  await saveCaptureScope(staging, scope);
  for (const file of images(run)) {
    const bytes = await regularFile(join(directory, file), 128 << 20);
    if (fingerprint(bytes) !== hashes[file]) throw new Error();
    await writeFile(join(staging, file), bytes, { flag: "wx", mode: 0o600 });
  }
  return { directory: staging, run, checkpoint: true as const };
}

export async function captureExplorer(options: Options, configPath: string, managed: boolean, resume?: Checkpoint) {
  if (!options.isolatedExploration) return captureStoryboard(options);
  const { limits: { maxNodes, maxDurationMs, ...limits }, storageStatePath, ...settings } = options;
  const storage = storageStatePath ? await loadCaptureStorage(storageStatePath, options.server) : undefined;
  const expectedScope = captureScope(options, storage);
  const [key, engine, sources] = await Promise.all([checkpointKey(options, Boolean(resume)), analysisEngineIdentity(),
    sourceKey(options, configPath)]);
  const managedPort = managed ? Number(options.server.port) : undefined;
  const environment = Object.entries(process.env).filter(([name]) => /^(VITE_|NODE_ENV$|TZ$|LANG$)/.test(name)).sort();
  const checkpointContext = signature(key, ["explorer-v1", engine, sources, environment, expectedScope, settings, limits, managed]);
  if (resume && (resume.context !== checkpointContext || (resume.run.exploration?.usedNodes ?? 0) > maxNodes)) {
    throw new Error("Checkpoint mismatch. Check the source, engine, server, session, node budget and capture settings.");
  }
  const checkpointImages: Record<string, string> = {};
  async function writeCheckpoint(directory: string, run: AnalysisRun) {
    // 한 실행에서 이미 저장한 프레임은 덮어쓰지 않으므로 새 파일만 읽는다.
    for (const file of images(run)) checkpointImages[file] ??= fingerprint(await regularFile(join(directory, file), 128 << 20));
    const data = { ...run, checkpointImages, checkpointContext, managedPort };
    const temporary = join(directory, "." + randomUUID() + ".tmp");
    try {
      await writeFile(temporary, JSON.stringify({ ...data, checkpointSignature: signature(key, data) }), { mode: 0o600, flag: "wx" });
      await rename(temporary, join(directory, "checkpoint.json"));
    } finally { await rm(temporary, { force: true }); }
  }
  // AI는 비식별 구조 신호와 기존 후보 ID만 받는다. 실제 클릭·권한·URL을 생성할 수 없다.
  const adviseGoals: Parameters<typeof captureStoryboard>[0]["adviseGoals"] = options.goalAi ? async (hints, timeoutMs) => {
    const {askCodex} = await import("./discovery.js");
    return askCodex("goals", "Infer the UI intent of ambiguous React actions. Choose up to 12 high-value, diverse verification steps. For each, goal must be an input id. For via use only an id listed in that goal's alternatives to choose the likely prerequisite, else null. Never propose a URL, selector, or data. Omit unsupported choices.", hints, false, false, timeoutMs);
  } : undefined;
  const capture = { ...options, expectedScope, writeCheckpoint, adviseGoals };
  // 완료한 실행은 체크포인트 키가 만료된 뒤에도 소스가 바뀌었는지 확인할 수 있다.
  async function completed(result: Awaited<ReturnType<typeof captureStoryboard>>) {
    await writeFile(join(result.directory, ".selection-source"), selectionSource(options, sources), {flag:"wx", mode:0o600});
    return result;
  }
  if (!resume) return completed(await captureStoryboard(capture));
  const staging = await mkdtemp(join(tmpdir(), "app-storyboard-verified-"));
  try {
    const reuse = await restore(resume, staging, expectedScope).catch(() => {
      throw new Error("Invalid checkpoint session or capture files.");
    });
    return await completed(await captureStoryboard({ ...capture, reuse }));
  } finally { await rm(staging, { recursive: true, force: true }); }
}

export function selectionSource(options: Options, sources: string) {
  return fingerprint(JSON.stringify([sources, options.appDirectory, options.screenQueryKeys, !!options.hybrid,
    !!options.goalDirected, options.network.imageOrigins, options.navigation, ...(options.privacy?.mask.length ? [options.privacy.mask] : [])]));
}
