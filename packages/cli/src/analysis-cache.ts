import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { planSchema } from "@app-storyboard/core/plan";
import { analysisRunSchema } from "@app-storyboard/core/result";
import { fingerprint } from "./inventory.js";

const skillFile = new URL("../skills/storyboard-discovery/SKILL.md", import.meta.url);
const hash = (value: unknown) => fingerprint(JSON.stringify(value));
export type SavedRun = NonNullable<Awaited<ReturnType<typeof readRun>>>;
type Metrics = { started: number; files: Set<string>; batches: number; calls: number; hits: number };
const metrics = new AsyncLocalStorage<Metrics>();

export function measureAnalysis<T>(run: () => Promise<T>) {
  const state: Metrics = { started: performance.now(), files: new Set(), batches: 0, calls: 0, hits: 0 };
  return metrics.run(state, async () => {
    try { return await run(); }
    finally {
      console.error("Analysis metrics: " + JSON.stringify({ files: state.files.size, batches: state.batches,
        aiCalls: state.calls, aiCacheHits: state.hits, elapsedMs: Math.round(performance.now() - state.started) }));
    }
  });
}

/** 소스 검토의 고유 파일 수, 제출 묶음 수와 모든 모드의 실제 에이전트 호출을 집계한다. */
export function countAnalysis(kind: "batch" | "call" | "hit", files: readonly string[] = []) {
  const state = metrics.getStore();
  if (!state) return;
  for (const file of files) state.files.add(file);
  if (kind === "batch") state.batches++;
  if (kind === "call") state.calls++;
  if (kind === "hit") state.hits++;
}

/** 병렬 실행도 파일 교체 전에는 각자의 임시 파일에 완성된 JSON을 기록한다. */
export async function writeCache(file: string, value: unknown) {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(value) + "\n");
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readJson(file: string) {
  try { return JSON.parse(await readFile(file, "utf8")) as unknown; }
  catch { return undefined; }
}

export async function readRun(output: string, name: unknown) {
  if (typeof name !== "string" || !/^run-[a-z0-9]+$/i.test(name)) return;
  const directory = join(output, name);
  const [plan, run] = await Promise.all([readJson(join(directory, "plan.json")), readJson(join(directory, "result.json"))]);
  const savedPlan = planSchema.safeParse(plan);
  const savedRun = analysisRunSchema.safeParse(run);
  if (!savedPlan.success || !savedRun.success || savedPlan.data.projectPath !== savedRun.data.projectPath) return;
  const frames = [...savedRun.data.screens.flatMap(({ instances }) => instances.flatMap(({ states }) => states)),
    ...savedRun.data.discovery?.previews?.flatMap(({ frame }) => frame ?? []) ?? []];
  try {
    await Promise.all(frames.flatMap(({ capture, fullCapture }) => [capture, fullCapture].flatMap((frame) =>
      frame ? [access(join(directory, frame.file))] : [])));
  } catch { return; }
  return { directory, plan: savedPlan.data, run: savedRun.data };
}

export async function analysisEngineIdentity() {
  // 게시 패키지는 한 번들에, 워크스페이스는 각 배포 디렉터리에 실행 코드를 둔다.
  const roots = new Set([dirname(fileURLToPath(import.meta.url)), ...["@app-storyboard/core/capture", "@app-storyboard/vite-plugin"]
    .flatMap((name) => {
      try { return [dirname(fileURLToPath(import.meta.resolve(name)))]; } catch { return []; }
    })]);
  const modules = await Promise.all([...roots].map(async (directory) => {
    const files = (await readdir(directory)).filter((file) => file.endsWith(".js")).sort();
    return Promise.all(files.map(async (file) => [file, fingerprint(await readFile(join(directory, file)))]));
  }));
  const command = process.env.APP_STORYBOARD_CODEX || "codex";
  const candidates = command.includes("/") ? [command] : (process.env.PATH ?? "").split(delimiter).map((path) => join(path, command));
  let agent: unknown = command;
  for (const candidate of candidates) {
    const executable = await realpath(candidate).catch(() => undefined);
    if (!executable) continue;
    const info = await stat(executable).catch(() => undefined);
    if (!info) continue;
    agent = [executable, info.size, info.mtimeMs];
    break;
  }
  const require = createRequire(import.meta.url);
  const libraries = await Promise.all(["typescript", "react-router", "playwright", "vite"].map(async (name) => {
    try { return fingerprint(await readFile(require.resolve(name + "/package.json"))); } catch { return name; }
  }));
  return hash([process.versions.node, agent, modules, libraries, fingerprint(await readFile(skillFile))]);
}

/** 프로젝트·분석 설정·실행 엔진으로 캐시를 격리하고, 입력별 체크포인트와 최근 완료 결과를 찾는다. */
export async function openAnalysisCache(output: string, project: string, options: unknown, full: boolean, identity?: string) {
  const engine = identity ?? await analysisEngineIdentity();
  const root = join(output, "analysis-cache", hash([project, options, engine]));
  await mkdir(root, { recursive: true });
  const memo = (key: string) => join(root, "agent-" + fingerprint(key) + ".json");
  return {
    full,
    engine,
    path: (name: string) => join(root, name + ".json"),
    async plan(name: string) {
      if (full) return;
      const value = planSchema.safeParse(await readJson(join(root, name + ".json")));
      if (value.success && value.data.projectPath === project) return value.data;
    },
    writePlan: (name: string, value: unknown) => writeCache(join(root, name + ".json"), value),
    async result(name: string) {
      if (full) return;
      const result = await readRun(output, await readJson(join(root, name + ".json")));
      if (result?.plan.projectPath === project) return result;
    },
    capture: (name: unknown) => readRun(output, name),
    writeResult: (name: string, directory: string) => writeCache(join(root, name + ".json"), basename(directory)),
    async remembered<T>(key: string, validate: (value: unknown) => T, ask: () => Promise<T>, reusable: (value: T) => boolean) {
      if (!full) {
        try {
          const value = validate(await readJson(memo(key)));
          if (reusable(value)) { countAnalysis("hit"); return value; }
        } catch { /* 유효한 응답이 없으면 다시 요청한다. */ }
      }
      const value = await ask();
      if (reusable(value)) await writeCache(memo(key), value);
      return value;
    },
    resumeState: full ? async (_name: string) => undefined : (name: string) => readJson(join(root, name + ".json")),
    writeState: (name: string, value: unknown) => writeCache(join(root, name + ".json"), value),
  };
}

export type AnalysisCache = Awaited<ReturnType<typeof openAnalysisCache>>;

/** 새 캐시 형식 이전에 저장한 같은 프로젝트의 계획 중 현재 검토 입력을 가장 많이 보존한 계획을 찾는다. */
export async function findSourceCheckpoint(root: string, outputs: readonly string[], files: ReadonlyMap<string, string | undefined>,
  compatible: (plan: ReturnType<typeof planSchema.parse>) => boolean) {
  let best: { plan: ReturnType<typeof planSchema.parse>; path: string; score: number } | undefined;
  for (const output of new Set(outputs)) {
    const entries = await readdir(output, { withFileTypes: true }).catch(() => []);
    const paths = entries.filter((entry) => entry.isDirectory() && /^(?:discovery|run)-[a-z0-9]+$/i.test(entry.name))
      .map((entry) => join(output, entry.name, "plan.json"));
    const cache = join(output, "analysis-cache");
    for (const shard of await readdir(cache, { withFileTypes: true }).catch(() => [])) {
      if (!shard.isDirectory()) continue;
      const directory = join(cache, shard.name);
      for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
        if (entry.isFile() && /^(?:checkpoint-[a-f0-9]+|discovery-latest)\.json$/.test(entry.name)) paths.push(join(directory, entry.name));
      }
    }
    for (const path of paths) {
      const parsed = planSchema.safeParse(await readJson(path));
      if (!parsed.success || parsed.data.projectPath !== root || !compatible(parsed.data)) continue;
      const count = parsed.data.inventory.files.filter(({ path, hash, status }) =>
        hash && status === "analyzed" && files.get(path) === hash).length;
      const score = count * 1000 + (parsed.data.structure?.relationshipAnalysis?.reviewed.length ?? 0);
      if (count && (!best || best.score < score)) best = { plan: parsed.data, path, score };
    }
  }
  return best;
}
