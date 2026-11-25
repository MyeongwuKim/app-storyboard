import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { BrowserContext, Page } from "playwright";
import type { NetworkSettings, ScreenNetwork } from "./result.js";
import { graphqlReads } from "./graphql-reads.js";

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
export async function restrictCaptureRequests(context: BrowserContext, page: Page, startUrl: URL, projectPath: string, network: NetworkSettings) {
  const root = await realpath(projectPath);
  let documentUrl = new URL(startUrl);
  documentUrl.hash = "";
  let documentRequested = false;
  let documentError: unknown;
  let redirect: { url: URL; status: number } | undefined;
  let initial = true;
  const blocked: ScreenNetwork["blocked"] = [];
  const outcomes = new Map<string, boolean>();
  const address = (value: string) => {
    const url = URL.parse(value, startUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) ||
        !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password || url.hash) {
      throw new Error("Network rules must name an exact local HTTP(S) test URL: " + value);
    }
    return url.href;
  };
  const mocks = new Map(network.mocks.map((rule) => [address(rule.url), rule]));
  const allow = new Set(network.allowReads.map(({ url }) => address(url)));
  const required = [...new Set(network.requiredReads.map(({ url }) => address(url)))];
  const checkGraphql = graphqlReads(network.allowGraphqlReads, address);

  await context.routeWebSocket("**/*", (socket) => socket.close());
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const type = request.resourceType();
    const method = request.method();
    const data = type === "fetch" || type === "xhr";
    const block = (reason: string) => {
      if (data || url.origin !== startUrl.origin) blocked.push({ method, url: url.href, reason });
      if (initial && data && method === "GET") outcomes.set(url.href, false);
      return route.abort("blockedbyclient");
    };
    const mock = data && initial && method === "GET" ? mocks.get(url.href) : undefined;
    if (mock) {
      await route.fulfill({ status: mock.status, json: mock.json, headers: { "Access-Control-Allow-Origin": startUrl.origin } });
      outcomes.set(url.href, mock.status >= 200 && mock.status < 300);
      return;
    }
    const graphReason = data && initial && method === "POST" ? checkGraphql(url.href, request.headers()["content-type"], request.postData()) : undefined;
    const allowedData = data && initial && (method === "GET" && allow.has(url.href) || method === "POST" && !graphReason);
    if (data && !allowedData) return block(!initial ? "Data requests are blocked during an action replay." :
      graphReason ?? (method !== "GET" ? "The method is not an allowed read." : "The request has no matching test read rule."));
    const firstDocument = type === "document" && !documentRequested &&
      url.href === documentUrl.href && request.frame() === page.mainFrame();

    if (!allowedData && (url.origin !== startUrl.origin || method !== "GET" ||
        (!firstDocument && !(await isRenderFile(root, type, url))))) {
      return block("The origin or resource is outside the capture policy.");
    }
    if (firstDocument) documentRequested = true;

    let response;
    try {
      // 네트워크 단계에서 리디렉션을 따라가기 전에 응답을 검사한다.
      response = await route.fetch({ maxRedirects: 0, timeout: requestTimeout });
    } catch (error) {
      if (firstDocument) documentError = error;
      if (allowedData) return block("The test read could not be completed.");
      return route.abort("failed");
    }
    try {
      if (response.status() >= 300 && response.status() < 400 && response.headers().location) {
        if (firstDocument) {
          const destination = URL.parse(response.headers().location, documentUrl);
          if (destination?.origin === startUrl.origin && ["http:", "https:"].includes(destination.protocol) &&
              !destination.username && !destination.password) {
            redirect = { url: destination, status: response.status() };
            // Chromium의 자동 리디렉션 대신 다음 문서를 동일 정책으로 명시적으로 연다.
            return await route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html>" });
          }
          documentError = new Error(`HTTP ${response.status()} redirect could not be followed safely.`);
        }
        return await block("Redirects are blocked during capture.");
      }
      await route.fulfill({ response });
      if (allowedData && method === "GET") outcomes.set(url.href, response.ok());
    } finally {
      await response.dispose();
    }
  });

  return {
    getDocumentError: () => documentError,
    lockData: () => { initial = false; },
    takeRedirect() {
      const next = redirect;
      if (next) {
        redirect = undefined;
        documentError = undefined;
        documentRequested = false;
        documentUrl = new URL(next.url);
        documentUrl.hash = "";
      }
      return next;
    },
    requiredPending: () => required.some((url) => !outcomes.has(url)),
    snapshot: (): ScreenNetwork => ({ blocked, missingRequired: required.filter((url) => outcomes.get(url) !== true) }),
  };
}
