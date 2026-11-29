import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { BrowserContext, Page, Route } from "playwright";
import type { NetworkSettings, ScreenNetwork } from "./result.js";
import { graphqlReads, responseOutcome } from "./graphql-reads.js";
import { httpReadMatches } from "./http-read.js";

const renderResources = new Set(["script", "stylesheet", "image", "font", "media"]);
const viteRuntime = new Set(["/@vite/client", "/@vite/env", "/@react-refresh"]);
const viteRuntimeFile = /^\/@fs\/.*\/node_modules\/vite\/dist\/client\/(?:client|env)\.mjs$/;
const viteOptimizedModule = /^(?:\/@fs\/.*)?\/node_modules\/\.vite\/deps\/@?[\w.-]+\.(?:css|m?js)$/;
const requestTimeout = 8_000;

/** 응답 원문 대신 목록 유무만 남겨 다음 소스 분석의 후보를 찾는다. */
function collectionPresence(value: unknown, depth = 0): "empty" | "populated" | undefined {
  if (Array.isArray(value)) return value.length ? "populated" : "empty";
  if (!value || typeof value !== "object" || depth >= 4) return;
  const contents = Object.values(value).slice(0, 40).map((item) => collectionPresence(item, depth + 1));
  return contents.includes("populated") ? "populated" : contents.includes("empty") ? "empty" : undefined;
}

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

async function isRenderFile(root: string, app: string, type: string, url: URL) {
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

  return await isProjectFile(root, resolve(app, "." + pathname)) ||
    await isProjectFile(root, resolve(app, "public", "." + pathname));
}

/**
 * 최초 문서와 같은 출처에서 확인 가능한 Vite 리소스만 요청한다.
 * 반환 함수는 탐색 중 보존한 최초 문서 요청 오류를 반환한다. 기록된 오류가 없으면 undefined다.
 */
export async function restrictCaptureRequests(context: BrowserContext, page: Page, startUrl: URL, projectPath: string, network: NetworkSettings,
  previewModule?: string, appDirectory = projectPath) {
  const root = await realpath(projectPath);
  const app = await realpath(appDirectory);
  const within = relative(root, app);
  if (isAbsolute(within) || within === ".." || within.startsWith(".." + sep)) throw new Error("The frontend is outside the source workspace.");
  let documentUrl = new URL(startUrl);
  documentUrl.hash = "";
  let documentRequested = false;
  let documentError: unknown;
  let redirect: { url: URL; status: number } | undefined;
  let initial = true;
  let mockOnly = false;
  let actionStart: number | undefined;
  let responseStart = 0;
  let pendingMocks = 0;
  let closing = false;
  let completedRead = false;
  const blocked: ScreenNetwork["blocked"] = [];
  const responses: NonNullable<ScreenNetwork["responses"]> = [];
  const operationOutcomes = new Map<string, boolean>();
  const generatedOutcomes = new Map<string, { held?: boolean; success?: boolean }>();
  let releaseHeld: () => void;
  const heldUntilClose = new Promise<void>((resolve) => { releaseHeld = resolve; });
  const renderFailures = new Set<string>();
  const outcomes = new Map<string, boolean>();
  const address = (value: string) => {
    const url = URL.parse(value, startUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) ||
        !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password || url.hash) {
      throw new Error("Network rules must name an exact local HTTP(S) test URL: " + value);
    }
    return url.href;
  };
  const queryAddress = (value: string) => {
    const url = new URL(value);
    url.searchParams.sort();
    return url.href;
  };
  const mocks = new Map(network.mocks.filter(({ generated }) => !generated).map((rule) => [address(rule.url), rule]));
  const generatedHttp = new Map(network.mocks.filter(({ generated }) => generated).map((rule) => [queryAddress(address(rule.url)), rule]));
  const dynamic = network.mocks.flatMap(({ generated, operation, url }) => generated && operation?.startsWith("GET /") && operation.includes(":")
    ? [{ origin: new URL(url, startUrl).origin, template: operation.slice(4) }] : []);
  const allow = new Set(network.allowReads.map(({ url }) => address(url)));
  const required = [...new Set(network.requiredReads.map(({ url }) => address(url)))];
  const checkGraphql = graphqlReads(network, address);

  await context.routeWebSocket("**/*", (socket) => socket.close());
  async function handleRequest(route: Route) {
    const request = route.request();
    const url = new URL(request.url());
    const type = request.resourceType();
    const method = request.method();
    const data = type === "fetch" || type === "xhr";
    const graphql = data && method === "POST" ? checkGraphql(url.href, request.headers()["content-type"], request.postData()) : undefined;
    const httpMock = data && method === "GET" ? generatedHttp.get(queryAddress(url.href)) ?? mocks.get(url.href) : undefined;
    const queryKeys = data && method === "GET" ? [...new Set(url.searchParams.keys())].filter((key) => /^[\w-]{1,40}$/.test(key)).slice(0, 20) : [];
    // URL 매칭에는 원래 값을 쓰고 기록에는 쿼리, 해시, 사용자 정보를 제외한다.
    const diagnosticUrl = new URL(url.origin === "null" ? url.href : url.origin + url.pathname);
    diagnosticUrl.search = "";
    diagnosticUrl.hash = "";
    const info = { method, url: diagnosticUrl.href, operation: graphql?.operation ?? httpMock?.operation, documentHash: graphql?.documentHash,
      queryKeys: queryKeys.length ? queryKeys : undefined,
      read: data && method === "GET" ? "http" as const : graphql?.read ? "graphql" as const : undefined };
    const readKey = info.operation ?? method + " " + url.pathname + url.search;
    const renderDependency = url.origin === startUrl.origin && (type === "script" || type === "stylesheet");
    const block = (reason: string) => {
      if (data || url.origin !== startUrl.origin) blocked.push({ ...info, reason });
      if (renderDependency) renderFailures.add(`${type} ${url.pathname}: ${reason}`);
      if (initial && data && method === "GET") outcomes.set(url.href, false);
      return route.abort("blockedbyclient");
    };
    const record = (source: NonNullable<ScreenNetwork["responses"]>[number]["source"], status: number, body?: unknown) => {
      const outcome = responseOutcome(status, Boolean(graphql), body);
      const collection = outcome === "ok" ? collectionPresence(body) : undefined;
      responses.push({ ...info, source, status, outcome, collection });
      if (method === "GET") outcomes.set(url.href, outcome === "ok");
      if (info.operation) operationOutcomes.set(info.operation, outcome === "ok");
      if (source === "generated-mock") generatedOutcomes.set(readKey, { success: outcome === "ok" });
      if (outcome === "ok") completedRead = true;
    };
    const mock = data && initial ? httpMock ?? graphql?.mock : undefined;
    if (mock) {
      if (mock.hold) {
        generatedOutcomes.set(readKey, { held: true });
        await heldUntilClose;
        return;
      }
      pendingMocks++;
      try {
        await route.fulfill({ status: mock.status, json: mock.json, headers: { "Access-Control-Allow-Origin": startUrl.origin } });
        record("generated" in mock && mock.generated ? "generated-mock" : "mock", mock.status, mock.json);
      } finally {
        pendingMocks--;
      }
      return;
    }
    const unmatchedFixture = data && method === "GET" && dynamic.some(({ origin, template }) =>
      url.origin === origin && httpReadMatches(template, url.pathname, queryKeys));
    const allowedData = data && initial && !mockOnly && !unmatchedFixture && (method === "GET" && allow.has(url.href) || graphql && !graphql.reason);
    if (data && !allowedData) return block(!initial ? "Data requests are blocked during an action replay." :
      graphql?.reason ?? (unmatchedFixture ? "No generated HTTP fixture matches the request parameters." : mockOnly ? "The follow-up has no matching mock read." :
        method !== "GET" ? "The method is not an allowed read." : "The request has no matching test read rule."));
    const firstDocument = type === "document" && !documentRequested &&
      url.href === documentUrl.href && request.frame() === page.mainFrame();

    const isPreviewEntry = type === "script" && url.pathname === previewModule;
    if (!allowedData && (url.origin !== startUrl.origin || method !== "GET" ||
        (!firstDocument && !isPreviewEntry && !(await isRenderFile(root, app, type, url))))) {
      return block("The origin or resource is outside the capture policy.");
    }
    if (firstDocument) documentRequested = true;

    let response;
    try {
      // 네트워크 단계에서 리디렉션을 따라가기 전에 응답을 검사한다.
      response = await route.fetch({ maxRedirects: 0, timeout: requestTimeout });
    } catch (error) {
      if (closing) return;
      if (firstDocument) documentError = error;
      if (allowedData) return block("The test read could not be completed.");
      if (renderDependency) renderFailures.add(`${type} ${url.pathname}: no response.`);
      return route.abort("failed");
    }
    try {
      if (closing) return;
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
        if (allowedData) record("test-api", response.status());
        return await block("Redirects are blocked during capture.");
      }
      if (allowedData) {
        const body = response.ok() && (graphql || response.headers()["content-type"]?.includes("application/json"))
          ? await response.json().catch(() => undefined) : undefined;
        record("test-api", response.status(), body);
      }
      await route.fulfill({ response });
      if (renderDependency && !response.ok()) renderFailures.add(`${type} ${url.pathname}: HTTP ${response.status()}.`);
    } finally {
      await response.dispose();
    }
  }
  await context.route("**/*", async (route) => {
    try {
      if (closing) await route.abort("aborted");
      else await handleRequest(route);
    } catch (error) {
      if (!closing) throw error;
    }
  });

  return {
    // 종료되는 컨텍스트의 요청 처리만 정리한다. 닫힐 때까지 네트워크 가로채기는 유지한다.
    prepareClose: () => { closing = true; releaseHeld(); },
    sawGenerated: (operation: string, variant: string) => {
      const result = generatedOutcomes.get(operation);
      return variant === "loading" ? result?.held === true : result?.success === (variant !== "error");
    },
    getDocumentError: () => documentError,
    lockData: () => { initial = false; },
    followMockData: () => { initial = true; mockOnly = true; actionStart = blocked.length; responseStart = responses.length; },
    followUpReads: () => ({ pending: pendingMocks > 0,
      blocked: actionStart === undefined ? [] : blocked.slice(actionStart).filter(({ url, reason }) =>
        URL.parse(url)?.origin === startUrl.origin && reason !== "The origin or resource is outside the capture policy."),
      failed: actionStart === undefined ? [] : responses.slice(responseStart).filter(({ outcome }) => outcome !== "ok"),
      completed: actionStart === undefined ? false : responses.slice(responseStart).some(({ outcome }) => outcome === "ok") }),
    expectDocument(url: URL) {
      documentUrl = new URL(url);
      documentUrl.hash = "";
      documentRequested = false;
    },
    renderErrors: () => [...renderFailures],
    hasCompletedRead: () => completedRead,
    missingOperations: (names: string[]) => names.filter((name) =>
      name.startsWith("GET /") && !operationOutcomes.has(name) ? !outcomes.get(address(name.slice(4))) : !operationOutcomes.get(name)),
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
    snapshot: (): ScreenNetwork => ({ blocked, responses: responses.length ? responses : undefined,
      missingRequired: required.filter((url) => outcomes.get(url) !== true).map((url) => new URL(url).origin + new URL(url).pathname),
      renderFailures: renderFailures.size ? [...renderFailures] : undefined }),
  };
}
