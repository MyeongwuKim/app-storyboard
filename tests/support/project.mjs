import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer } from "vite";

const exec = promisify(execFile);
const workspace = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(workspace, "packages/cli/bin/app-storyboard.js");

export async function startProject(test, files, options = {}) {
  const { useConfig = false, ...viteOptions } = options;
  const base = join(workspace, ".app-storyboard");
  await mkdir(base, { recursive: true });
  const project = await mkdtemp(join(base, "test-project-"));
  test.after(() => rm(project, { recursive: true, force: true }));
  await Promise.all(Object.entries(files).map(async ([name, contents]) => {
    const file = join(project, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  }));
  const vite = await createServer({
    configFile: useConfig ? undefined : false,
    root: project,
    cacheDir: "node_modules/.vite",
    ...viteOptions,
    server: { host: "127.0.0.1", hmr: false, ...viteOptions.server },
  });
  test.after(() => vite.close());
  await vite.listen();
  const url = vite.resolvedUrls.local[0];
  return { project, vite, url };
}

export async function analyzeProject({ project, url }, ...args) {
  const result = await exec(process.execPath, [cli, "capture", "--server-url", url, ...args], { cwd: project });
  const directory = result.stdout.trim();
  const manifest = JSON.parse(await readFile(join(directory, "result.json"), "utf8"));
  return { directory, manifest, stderr: result.stderr };
}

export async function openViewer(test, ...directories) {
  const resultArgs = directories.flatMap((directory) => ["--result", directory]);
  const viewer = spawn(process.execPath, [cli, "view", ...resultArgs], { stdio: ["ignore", "pipe", "pipe"] });
  test.after(async () => {
    if (viewer.exitCode === null && viewer.signalCode === null) {
      const exited = once(viewer, "exit");
      viewer.kill();
      await exited;
    }
  });
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: viewer.stdout });
    lines.once("line", resolve);
    let stderr = "";
    viewer.stderr.on("data", (chunk) => { stderr += chunk; });
    viewer.once("exit", () => reject(new Error(stderr || "Viewer closed unexpectedly.")));
  });
}

export const html = '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><div id="root"></div><script type="module" src="/main.tsx"></script>';
