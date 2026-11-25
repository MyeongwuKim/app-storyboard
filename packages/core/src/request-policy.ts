import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { BrowserContext, Page } from "playwright";

const renderResources = new Set(["script", "stylesheet", "image", "font", "media"]);
const viteRuntime = new Set(["/@vite/client", "/@vite/env", "/@react-refresh"]);
const viteRuntimeFile = /^\/@fs\/.*\/node_modules\/vite\/dist\/client\/(?:client|env)\.mjs$/;
const viteOptimizedModule = /^(?:\/@fs\/.*)?\/node_modules\/\.vite\/deps\/[\w.-]+\.(?:css|m?js)$/;
const requestTimeout = 8_000;

async function isProjectFile(root: string, candidate: string) {
  try {
    const file = await realpath(candidate);
    const fromRoot = relative(root, file);
    return !isAbsolute(fromRoot) && fromRoot !== ".." &&
      !fromRoot.startsWith(".." + sep) && (await stat(file)).isFile();
  } catch {
    return false;
  }
}

async function isRenderFile(root: string, type: string, url: URL) {
  if (!renderResources.has(type)) return false;

  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }

  // Vite 런타임과 사전 번들 결과는 원본 프로젝트의 정적 파일과 별도 경로를 쓴다.
  if (type === "script" &&
      (viteRuntime.has(pathname) || viteRuntimeFile.test(pathname) || viteOptimizedModule.test(pathname))) return true;
  if (pathname.startsWith("/@fs/")) return isProjectFile(root, pathname.slice("/@fs".length));

  return await isProjectFile(root, resolve(root, "." + pathname)) ||
    await isProjectFile(root, resolve(root, "public", "." + pathname));
}

/**
 * 최초 문서와 같은 출처에서 확인 가능한 Vite 리소스만 요청한다.
 * 반환 함수는 탐색 중 보존한 최초 문서 요청 오류를 반환한다. 기록된 오류가 없으면 undefined다.
 */
export async function restrictCaptureRequests(context: BrowserContext, page: Page, startUrl: URL, projectPath: string) {
  const root = await realpath(projectPath);
  const documentUrl = new URL(startUrl);
  documentUrl.hash = "";
  let documentRequested = false;
  let documentError: unknown;

  await context.routeWebSocket("**/*", (socket) => socket.close());
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const type = request.resourceType();
    const firstDocument = type === "document" && !documentRequested &&
      url.href === documentUrl.href && request.frame() === page.mainFrame();

    if (url.origin !== startUrl.origin || request.method() !== "GET" ||
        (!firstDocument && !(await isRenderFile(root, type, url)))) {
      return route.abort("blockedbyclient");
    }
    if (firstDocument) documentRequested = true;

    let response;
    try {
      // 네트워크 단계에서 리디렉션을 따라가기 전에 응답을 검사한다.
      response = await route.fetch({ maxRedirects: 0, timeout: requestTimeout });
    } catch (error) {
      if (firstDocument) documentError = error;
      return route.abort("failed");
    }
    try {
      if (response.status() >= 300 && response.status() < 400 && response.headers().location) {
        if (firstDocument) documentError = new Error(`HTTP ${response.status()} redirect is disabled for a single screen capture.`);
        return await route.abort("blockedbyclient");
      }
      await route.fulfill({ response });
    } finally {
      await response.dispose();
    }
  });

  return () => documentError;
}
