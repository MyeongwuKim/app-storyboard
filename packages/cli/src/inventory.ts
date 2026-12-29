import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { FileInventory, ProjectPlan } from "@app-storyboard/core/plan";
import { privateFileContents } from "./private-input.js";

const exec = promisify(execFile);
const sourceTypes = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs", ".vue", ".svelte", ".astro",
  ".html", ".css", ".scss", ".graphql", ".gql", ".json", ".md", ".yaml", ".yml"]);
const skippedDirectories = new Set([".git", ".app-storyboard", ".codex", ".agents", "node_modules", "dist", "build", "coverage", ".next", ".vite"]);
type Source = { file: FileInventory; content: string };

export function fingerprint(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

/** 동시에 여는 파일 수를 제한하고 처리 속도와 관계없이 입력 순서로 결과를 돌려준다. */
async function readInOrder<T>(paths: string[], inspect: (path: string) => Promise<T>) {
  const results = new Array<T>(paths.length);
  let next = 0;
  async function worker() {
    while (next < paths.length) {
      const index = next++;
      results[index] = await inspect(paths[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, paths.length) }, worker));
  return results;
}

/** Git 목록이 없을 때 한 깊이씩 디렉터리를 읽고 기존의 깊이 우선 순서로 파일을 수집한다. */
async function filesIn(root: string, output: string) {
  const children = new Map<string, string[]>();
  let folders = [""];
  while (folders.length) {
    const level = await readInOrder(folders, async (folder) => {
      const names: string[] = [];
      const nested: string[] = [];
      for (const entry of await readdir(resolve(root, folder), { withFileTypes: true })) {
        const name = folder + entry.name;
        if (name === output) continue;
        if (entry.isDirectory() && !skippedDirectories.has(entry.name)) nested.push(name + "/");
        names.push(name);
      }
      children.set(folder, names);
      return nested;
    });
    folders = level.flat();
  }
  const paths: string[] = [];
  function collect(folder: string) {
    for (const path of children.get(folder) ?? []) {
      if (children.has(path + "/")) collect(path + "/");
      else paths.push(path);
    }
  }
  collect("");
  return paths;
}

function defaultExclusion(path: string) {
  const name = basename(path).toLowerCase();
  if (path.split("/").some((part) => skippedDirectories.has(part))) return "Generated files or assistant configuration";
  if (name.startsWith(".env") || /(^|[._-])(secrets?|credentials|storage[-_]?state|auth[-_]?state)([._-]|$)/.test(name)) return "Private settings";
  if (/^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|\.npmrc)$/.test(name)) return "Dependency lock or package configuration";
  if (!sourceTypes.has(extname(path))) return "Unsupported source format";
}

function indexedStaticData(path: string, size: number, content: string) {
  if (size <= 95_000 || !/^(public|static|assets)\/.*\.json$/i.test(path)) return;
  try {
    const data: unknown = JSON.parse(content);
    if (Array.isArray(data)) return `Static JSON data indexed (${data.length} entries)`;
    if (data && typeof data === "object") return `Static JSON data indexed (${Object.keys(data).slice(0, 12).join(", ")})`;
  } catch {
    // 파싱할 수 없는 정적 데이터에는 일반 소스 검토를 적용한다.
  }
}

function rank(path: string) {
  if (/^(package\.json|index\.html|vite\.config\.)/.test(path)) return 0;
  if (!/\.[cm]?[jt]sx?$|\.(vue|svelte|astro)$/.test(path)) return 5;
  if (/(^|\/)(test[s]?|docs|fixtures|generated)(\/|$)/.test(path)) return 5;
  if (/(^|\/)(route[r]?s?|layouts?|navigation)\//i.test(path) ||
      /^(main|app|root|appRouter|.*TabLayout)\.[^.]+$/i.test(basename(path))) return 1;
  if (/(^|\/)(pages?|screens?|views?)\//i.test(path) || /(Page|Screen|HelpButton|HelpDialog)\.[^.]+$/.test(basename(path))) return 2;
  if (/(dialog|modal|sheet|tabs?|navigation)/i.test(basename(path))) return 3;
  return 4;
}

/** 선택한 탭의 검토 대상 밖에 있는 파일은 미완료로 집계하지 않는다. */
export function reviewInventory({ files, scopedFiles }: ProjectPlan["inventory"]) {
  const scope = scopedFiles && new Set(scopedFiles);
  const counts = { analyzed: 0, unanalyzed: 0, excluded: 0 };
  for (const { path, status } of files) counts[scope && !scope.has(path) ? "excluded" : status]++;
  return counts;
}

/** 파일 목록과 현재 내용의 해시를 작성한다. 읽을 수 있는 소스만 제한된 분석 입력으로 제공한다. */
export async function inventoryProject(projectPath: string, outputDirectory: string) {
  const root = await realpath(projectPath);
  const output = relative(root, await realpath(outputDirectory).catch(() => outputDirectory)).split(sep).join("/");
  const tracked = await exec("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { maxBuffer: 16 * 1024 * 1024 }).then(({ stdout }) => stdout.split("\0").filter(Boolean), () => []);
  const paths = tracked.length ? tracked : await filesIn(root, output);
  const sorted = [...new Set(paths)].filter((path) => !output || path !== output && !path.startsWith(output + "/"))
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const entries = await readInOrder(sorted, async (path) => {
    const reason = defaultExclusion(path);
    const runtimeInput = reason === "Dependency lock or package configuration" && basename(path) !== ".npmrc" ||
      reason === "Unsupported source format" && /\.(?:avif|gif|ico|jpe?g|png|webp|svg|woff2?|[ot]tf|wasm|sass|less)$/i.test(path);
    const file: FileInventory = { path, status: reason ? "excluded" : "unanalyzed", bytes: 0, reason };
    if (reason && !runtimeInput) return { file };
    const absolute = resolve(root, path);
    let inspected = false;
    try {
      const inside = relative(root, absolute);
      const stats = await lstat(absolute);
      inspected = true;
      if (!inside || isAbsolute(inside) || inside === ".." || inside.startsWith(".." + sep) ||
          !stats.isFile() || await realpath(absolute) !== absolute) {
        file.status = "excluded";
        file.reason = "Non-regular file or path outside the project";
        return { file };
      }
      file.bytes = stats.size;
      if (runtimeInput) {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(absolute)) hash.update(chunk);
        file.hash = hash.digest("hex");
        return { file };
      }
      const bytes = await readFile(absolute);
      file.hash = fingerprint(bytes);
      const content = bytes.toString("utf8");
      if (privateFileContents(path, content)) {
        file.status = "excluded";
        file.reason = "Private credentials or browser state";
        delete file.hash;
        return { file };
      }
      if (content.includes("\0") || !content.trim()) {
        file.status = "excluded";
        file.reason = "Empty or binary file";
        return { file };
      }
      const staticData = indexedStaticData(path, stats.size, content);
      if (staticData) {
        file.status = "excluded";
        file.reason = staticData;
        return { file };
      }
      file.reason = "Waiting for a reviewed source reference";
      return { file, content };
    } catch (error) {
      // Git 목록에서 사라진 파일만 생략하고, 속성을 확인한 뒤 읽기에 실패한 파일은 진단에 남긴다.
      if (!inspected && (error as NodeJS.ErrnoException).code === "ENOENT") return;
      file.reason = "File could not be read";
      return { file };
    }
  });
  const files: FileInventory[] = [];
  const sources: Source[] = [];
  for (const entry of entries) {
    if (!entry) continue;
    files.push(entry.file);
    if (entry.content !== undefined) sources.push({ file: entry.file, content: entry.content });
  }
  return { files, sources, fingerprint: fingerprint(JSON.stringify(files.filter(({ status, hash }) => status !== "excluded" || hash)
    .map(({ path, hash }) => [path, hash ?? null]).sort())) };
}

export type InventorySource = Source;
