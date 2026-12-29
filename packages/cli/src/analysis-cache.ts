import { countAnalysis } from "./progress.js";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { planSchema } from "@app-storyboard/core/plan";
import { analysisTrace } from "@app-storyboard/core/capture";
import { analysisRunSchema, type AnalysisRun } from "@app-storyboard/core/result";
import { fingerprint } from "./inventory.js";

const skillFile = new URL("../skills/storyboard-discovery/SKILL.md", import.meta.url);
const hash = (value: unknown) => fingerprint(JSON.stringify(value));

/** 디스크 스키마의 속성 순서와 생성 시 객체 순서의 차이를 같은 의미의 입력으로 취급한다. */
export function semanticInputKey(value: unknown) {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item) ?
    Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
}
export type SavedRun = NonNullable<Awaited<ReturnType<typeof readRun>>>;

/** 병렬 실행도 파일 교체 전에는 각자의 임시 파일에 완성된 JSON을 기록한다. */
export async function writeCache(file: string, value: unknown, indent = 0) {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(value, null, indent) + "\n");
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** 최종 검증된 결과에서 근거 인덱스를 다시 만든 뒤 결과 파일을 교체한다. */
export async function writeAnalysisResult(directory: string, input: AnalysisRun, indent = 2) {
  const run = analysisRunSchema.parse(input);
  await writeCache(join(directory, "analysis-trace.json"), analysisTrace(run), 2);
  await writeCache(join(directory, "result.json"), run, indent);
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

/** 배포 전 발견기와 내부 의존성의 지문을 구한다. 대시보드나 브라우저 코드의 변경과 분리한다. */
export async function sourceEngineModules(scope: "source" | "relationships" | "fixtures" = "source") {
  const modules = new Map<string, string>();
  async function visit(url: string) {
    if (modules.has(url) || url.endsWith("/progress.js")) return;
    modules.set(url, "");
    const source = await readFile(new URL(url), "utf8");
    modules.set(url, fingerprint(source));
    const imports = ts.preProcessFile(source, true, true).importedFiles;
    await Promise.all(imports.flatMap(({ fileName }) => fileName.startsWith(".") ? [visit(new URL(fileName, url).href)] :
      fileName.startsWith("@app-storyboard/core/") ? [visit(import.meta.resolve(fileName))] : []));
  }
  if (scope === "source") await visit(new URL("./discovery.js", import.meta.url).href);
  else if (scope === "relationships") {
    await Promise.all(["@app-storyboard/core/source-relations", "@app-storyboard/core/data-contracts", "@app-storyboard/core/plan"]
      .map((name) => visit(import.meta.resolve(name))));
    await Promise.all(["source-impact", "source-batches", "application-structure", "transition-plan", "tab-scope"]
      .map((file) => visit(new URL("./" + file + ".js", import.meta.url).href)));
  } else {
    await Promise.all(["@app-storyboard/core/data-contracts", "@app-storyboard/core/plan"].map((name) => visit(import.meta.resolve(name))));
    await visit(new URL("./data-profiles.js", import.meta.url).href);
  }
  return hash([...modules.values()].sort());
}

export async function analysisEngineIdentity(scope: "runtime" | "source" | "relationships" | "fixtures" = "runtime") {
  const packaged = scope !== "runtime" && await readJson(fileURLToPath(new URL(`./${scope === "source" ? "source" : scope}-engine.json`, import.meta.url)));
  const source = scope !== "runtime" && (typeof packaged === "string" ? packaged : await sourceEngineModules(scope));
  // 게시 패키지는 한 번들에, 워크스페이스는 각 배포 디렉터리에 실행 코드를 둔다.
  const roots = source ? [] : new Set([dirname(fileURLToPath(import.meta.url)), ...["@app-storyboard/core/capture", "@app-storyboard/vite-plugin"]
    .flatMap((name) => {
      try { return [dirname(fileURLToPath(import.meta.resolve(name)))]; } catch { return []; }
    })]);
  const modules = await Promise.all([...roots].map(async (directory) => {
    const files = (await readdir(directory)).filter((file) => file.endsWith(".js") && !/^(?:terminal-|progress\.js$)/.test(file)).sort();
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
  const libraries = await Promise.all((source ? ["typescript"] : ["typescript", "react-router", "playwright", "vite"]).map(async (name) => {
    try { return fingerprint(await readFile(require.resolve(name + "/package.json"))); } catch { return name; }
  }));
  return hash([process.versions.node, scope === "source" || scope === "runtime" ? agent : undefined, source || modules, libraries,
    scope === "source" || scope === "runtime" ? fingerprint(await readFile(skillFile)) : undefined]);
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
    async lookup<T>(key: string, validate: (value: unknown) => T, reusable: (value: T) => boolean) {
      if (full) return;
      try {
        const value = validate(await readJson(memo(key)));
        if (reusable(value)) { countAnalysis("hit"); return value; }
      } catch { /* 저장 내용이 유효하지 않으면 다시 분석한다. */ }
    },
    writeMemo: (key: string, value: unknown) => writeCache(memo(key), value),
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
      const score = count * 1000 + (parsed.data.inventory.relationshipEngine ? 500 : 0) +
        Math.min(499, parsed.data.structure?.relationshipAnalysis?.reviewed.length ?? 0);
      if (count && (!best || best.score < score)) best = { plan: parsed.data, path, score };
    }
  }
  return best;
}
