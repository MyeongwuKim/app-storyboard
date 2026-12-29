import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { storyboard } from "@app-storyboard/vite-plugin";
import type { InlineConfig, Plugin, ProxyOptions, ViteDevServer } from "vite";

async function projectVite(projectPath: string) {
  const requireFromProject = createRequire(join(projectPath, "package.json"));
  try {
    return await import(pathToFileURL(requireFromProject.resolve("vite")).href) as typeof import("vite");
  } catch {
    throw new Error(`No local Vite installation in ${projectPath}. Start the frontend test server and provide --server-url.`);
  }
}

/** 격리 실행에서는 로컬 주소가 Vite 프록시를 통해 기존 API로 전달되지 않게 한다. */
function isolationPlugins(enabled: boolean): Plugin[] {
  return enabled ? [{
    name: "storyboard-isolated-server", enforce: "post",
    configResolved(config) { config.server.proxy = undefined; },
  }] : [];
}

// Vite는 0을 기본 개발 포트로 바꾼다. 재개 주소가 다른 프로젝트와 겹치지 않도록
// 첫 실행에만 OS의 임시 포트를 선정하고, 재개할 때는 서명된 포트만 허용한다.
async function temporaryPort() {
  const probe = createServer();
  return new Promise<number>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(error => {
        if (error) reject(error);
        else if (address && typeof address !== "string") resolve(address.port);
        else reject(new Error("No loopback port available."));
      });
    });
  });
}

/** 프로젝트에 설치된 Vite를 루프백에서 열고 포트와 임시 캐시의 수명을 관리한다. */
export async function startProjectServer(projectPath: string, plugins: Plugin[] = [], sourceRoot = projectPath, port = 0, isolatedExploration = false, hybrid = false, sourcePreview = false) {
  // 경로만 넘긴 소스 분석에서는 대상의 Vite 설정, 플러그인, 환경 파일을 Node에서 실행하지 않는다.
  const vite = sourcePreview ? await import("vite") : await projectVite(projectPath);
  if (isolatedExploration && !port) port = await temporaryPort();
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
      ...(sourcePreview ? {
        configFile: false as const, envPrefix: "STORYBOARD_PUBLIC_", publicDir: false,
        css: { postcss: { plugins: [] } }, esbuild: { jsx: "automatic" as const },
      } : {}),
      cacheDir: join(cache, "node_modules", ".vite"), plugins: [storyboard(sourceRoot, { runtime: hybrid && isolatedExploration }), ...plugins, ...isolationPlugins(isolatedExploration)],
      server: { host: "127.0.0.1", port, strictPort: port > 0, hmr: false, open: false,
        ...(sourcePreview ? { cors: false, fs: { strict: true, allow: [sourceRoot, join(projectPath, "node_modules"), cache] } } : {}) } });
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    if (!url) throw new Error("The local test server did not provide a loopback URL.");
    return { url, close };
  } catch (error) {
    await close();
    throw error;
  }
}

const loopback = ["localhost", "127.0.0.1", "::1", "[::1]"];

/** Vite 개발 스크립트의 정적 옵션과 실제 Vite 설정을 분석용 서버 선택에 사용한다. */
export async function analysisServerSettings(directory: string, script?: string) {
  const vite = await projectVite(directory);
  const manifest = await readFile(join(directory, "package.json"), "utf8").then(JSON.parse).catch(() => ({}));
  const command = manifest.scripts?.[script ?? "dev"];
  const args = typeof command === "string" && /^(?:(?:pnpm|npm|yarn)\s+exec\s+|npx\s+)?vite(?:\s|$)/.test(command.trim()) &&
    !/[;&|`$<>]/.test(command) ? command.match(/"[^"\n]*"|'[^'\n]*'|\S+/g)?.map((arg: string) => arg.replace(/^(["'])|(["'])$/g, "")) ?? [] : [];
  const option = (long: string, short?: string) => {
    const at = args.findIndex((arg: string) => arg === long || arg === short || arg.startsWith(long + "="));
    if (at < 0) return;
    const inline = args[at].slice(long.length + 1);
    return inline || (args[at + 1]?.startsWith("-") ? undefined : args[at + 1]);
  };
  const port = Number(option("--port"));
  const host = option("--host");
  const inline: InlineConfig = { root: directory, configLoader: "runner", logLevel: "silent", mode: option("--mode", "-m"),
    configFile: option("--config", "-c"), base: option("--base"), server: { port: port > 0 && port <= 65535 ? port : undefined,
      host: host && loopback.includes(host) ? host : undefined } };
  if (inline.configFile) inline.configFile = resolve(directory, inline.configFile);
  const config = await vite.resolveConfig(inline, "serve");
  return { vite, inline, config };
}

/** 앱 주소와 일치하는 Vite 프록시의 경로 및 대상 주소를 연결 검사에 전달한다. */
export function proxyTarget(proxy: Record<string, string | ProxyOptions> | undefined, address: URL) {
  for (const [path, rule] of Object.entries(proxy ?? {})) {
    if (!(path.startsWith("^") ? new RegExp(path).test(address.pathname + address.search) : address.pathname.startsWith(path))) continue;
    const target = typeof rule === "string" ? rule : rule.target;
    if (typeof target !== "string") return null;
    const base = URL.parse(target);
    if (!base) return null;
    const request = address.pathname + address.search;
    const rewritten = typeof rule === "string" ? request : rule.rewrite?.(request) ?? request;
    if (!rewritten.startsWith("/") || rewritten.startsWith("//")) return null;
    return URL.parse(base.href.replace(/\/$/, "") + rewritten);
  }
}

async function servedText(url: URL, signal: AbortSignal) {
  const response = await fetch(url, { redirect: "manual", signal });
  if (!response.ok) { await response.body?.cancel(); return; }
  return response.text();
}

/** 실행 중 서버는 루트 HTML의 진입 모듈과 변환 전 소스가 선택한 앱과 일치할 때만 재사용한다. */
async function existingFrontend(url: URL, root: string) {
  const signal = AbortSignal.timeout(1500);
  try {
    const html = await servedText(url, signal);
    if (!html?.includes("@vite/client")) return false;
    const entries = [...html.matchAll(/<script\s+([^>]*?)>/gi)].map(([, attrs]) =>
      /\btype=['"]module['"]/i.test(attrs) ? /\bsrc=['"]([^'"]+)['"]/i.exec(attrs)?.[1] : undefined).filter(Boolean);
    for (const entry of entries) {
      const module = new URL(entry!, url);
      if (module.origin !== url.origin || !module.pathname.startsWith(url.pathname)) continue;
      const pathname = decodeURIComponent(module.pathname.slice(url.pathname.length));
      if (!pathname || pathname.startsWith("@")) continue;
      const path = await realpath(resolve(root, pathname)).catch(() => undefined);
      if (!path || isAbsolute(relative(root, path)) || relative(root, path).startsWith("..")) continue;
      const [source, served] = await Promise.all([readFile(path, "utf8"), servedText(module, signal)]);
      const map = /sourceMappingURL=data:application\/json[^,]*;base64,([\w+/=]+)/.exec(served ?? "")?.[1];
      if (served?.trim() === source.trim() || map && JSON.parse(Buffer.from(map, "base64").toString()).sourcesContent?.includes(source)) return true;
    }
  } catch { /* 확인되지 않은 개발 서버는 사용하지 않는다. */ }
  return false;
}

/** 검증한 개발 서버를 재사용하거나 프로젝트의 모드·포트·프록시로 루프백 Vite를 시작한다. */
export async function startAnalysisServer(settings: Awaited<ReturnType<typeof analysisServerSettings>>, sourceRoot: string,
  { port, origin, isolatedExploration = false, hybrid = false }: { hybrid?: boolean; port?: number; origin?: string; isolatedExploration?: boolean }) {
  const { vite, inline, config } = settings;
  const saved = origin ? new URL(origin) : undefined;
  const host = saved?.hostname ?? (typeof config.server.host === "string" && loopback.includes(config.server.host)
    ? config.server.host : "localhost");
  const selectedPort = port || (saved ? Number(saved.port || (saved.protocol === "https:" ? 443 : 80)) : 0) || config.server.port || 5173;
  const protocol = config.server.https ? "https:" : "http:";
  const candidates = (saved ? [host] : [...new Set([host, ...loopback.filter((item) => item !== "::1")])]).map((name) =>
    new URL(config.base, `${protocol}//${name === "::1" ? "[::1]" : name}:${selectedPort}`));
  for (const address of isolatedExploration ? [] : candidates) {
    if (await existingFrontend(address, config.root)) return { url: address.href, close: async () => {}, reused: true };
  }
  const cache = await mkdtemp(join(tmpdir(), "storyboard-vite-"));
  let server: ViteDevServer | undefined;
  async function close() {
    try { await server?.close(); }
    finally { await rm(cache, { recursive: true, force: true }); }
  }
  try {
    server = await vite.createServer({ ...inline, cacheDir: join(cache, "node_modules", ".vite"), plugins: [storyboard(sourceRoot, { runtime: hybrid && isolatedExploration }), ...isolationPlugins(isolatedExploration)],
      server: { ...inline.server, host: host.replace(/^\[|\]$/g, ""), port: selectedPort, strictPort: true, hmr: false, open: false } });
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    if (!url) throw new Error("The local test server did not provide a loopback URL.");
    return { url, close, reused: false };
  } catch (error) {
    await close();
    throw error;
  }
}
