import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { FileInventory } from "@app-storyboard/core/plan";
import { privateFileContents } from "./private-input.js";

const exec = promisify(execFile);
const sourceTypes = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs", ".vue", ".svelte", ".astro",
  ".html", ".css", ".scss", ".graphql", ".gql", ".json", ".md", ".yaml", ".yml"]);
const skippedDirectories = new Set([".git", ".app-storyboard", ".codex", ".agents", "node_modules", "dist", "build", "coverage", ".next", ".vite"]);
type Source = { file: FileInventory; content: string };

export function fingerprint(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

async function filesIn(root: string, output: string, folder = ""): Promise<string[]> {
  const entries = await readdir(resolve(root, folder), { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => {
    const name = folder + entry.name;
    if (name === output) return [];
    return entry.isDirectory() && !skippedDirectories.has(entry.name) ? filesIn(root, output, name + "/") : [name];
  }))).flat();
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

/** 파일 목록과 현재 내용의 해시를 작성한다. 읽을 수 있는 소스만 제한된 분석 입력으로 제공한다. */
export async function inventoryProject(projectPath: string, outputDirectory: string) {
  const root = await realpath(projectPath);
  const output = relative(root, outputDirectory).split(sep).join("/");
  const tracked = await exec("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { maxBuffer: 16 * 1024 * 1024 }).then(({ stdout }) => stdout.split("\0").filter(Boolean), () => []);
  const paths = tracked.length ? tracked : await filesIn(root, output);
  const files: FileInventory[] = [];
  const sources: Source[] = [];
  for (const path of [...new Set(paths)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
    if (output && (path === output || path.startsWith(output + "/"))) continue;
    const reason = defaultExclusion(path);
    const runtimeInput = reason === "Dependency lock or package configuration" && basename(path) !== ".npmrc" ||
      reason === "Unsupported source format" && /\.(?:avif|gif|ico|jpe?g|png|webp|svg|woff2?|[ot]tf|wasm|sass|less)$/i.test(path);
    const file: FileInventory = { path, status: reason ? "excluded" : "unanalyzed", bytes: 0, reason };
    const absolute = resolve(root, path);
    try {
      if (reason && !runtimeInput) {
        files.push(file);
        continue;
      }
      const inside = relative(root, absolute);
      const stats = await lstat(absolute);
      files.push(file);
      if (!inside || isAbsolute(inside) || inside === ".." || inside.startsWith(".." + sep) ||
          !stats.isFile() || await realpath(absolute) !== absolute) {
        file.status = "excluded";
        file.reason = "Non-regular file or path outside the project";
        continue;
      }
      file.bytes = stats.size;
      if (runtimeInput) {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(absolute)) hash.update(chunk);
        file.hash = hash.digest("hex");
        continue;
      }
      const bytes = await readFile(absolute);
      file.hash = fingerprint(bytes);
      const content = bytes.toString("utf8");
      if (privateFileContents(path, content)) {
        file.status = "excluded";
        file.reason = "Private credentials or browser state";
        delete file.hash;
        continue;
      }
      if (content.includes("\0") || !content.trim()) {
        file.status = "excluded";
        file.reason = "Empty or binary file";
        continue;
      }
      const staticData = indexedStaticData(path, stats.size, content);
      if (staticData) {
        file.status = "excluded";
        file.reason = staticData;
        continue;
      }
      file.reason = "Waiting for a reviewed source reference";
      sources.push({ file, content });
    } catch (error) {
      if (!files.includes(file) && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      if (!files.includes(file)) files.push(file);
      file.reason = "File could not be read";
    }
  }
  return { files, sources, fingerprint: fingerprint(JSON.stringify(files.filter(({ status, hash }) => status !== "excluded" || hash)
    .map(({ path, hash }) => [path, hash ?? null]).sort())) };
}

export type InventorySource = Source;
