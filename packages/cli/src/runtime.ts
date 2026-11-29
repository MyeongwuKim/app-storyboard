import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { storyboard } from "@app-storyboard/vite-plugin";
import type { Plugin, ViteDevServer } from "vite";

/** 프로젝트에 설치된 Vite를 루프백에서 열고 포트와 임시 캐시의 수명을 관리한다. */
export async function startProjectServer(projectPath: string, plugins: Plugin[] = [], sourceRoot = projectPath, port = 0) {
  const requireFromProject = createRequire(join(projectPath, "package.json"));
  let vite: typeof import("vite");
  try {
    vite = await import(pathToFileURL(requireFromProject.resolve("vite")).href) as typeof import("vite");
  } catch {
    throw new Error(`No local Vite installation in ${projectPath}. Start the frontend test server and provide --server-url.`);
  }
  const cache = await mkdtemp(join(tmpdir(), "storyboard-vite-"));
  let server: ViteDevServer | undefined;
  async function close() {
    try {
      await server?.close();
    } finally {
      await rm(cache, { recursive: true, force: true });
    }
  }
  try {
    server = await vite.createServer({ root: projectPath, configLoader: "runner", envDir: false, logLevel: "silent",
      cacheDir: join(cache, "node_modules", ".vite"), plugins: [storyboard(sourceRoot), ...plugins],
      server: { host: "127.0.0.1", port, strictPort: port > 0, hmr: false, open: false } });
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    if (!url) throw new Error("The local test server did not provide a loopback URL.");
    return { url, close };
  } catch (error) {
    await close();
    throw error;
  }
}
