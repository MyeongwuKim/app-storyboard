import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { BrowserContext, Page, Route } from "playwright";
import type { NetworkSettings, ScreenNetwork, VisualResource } from "./result.js";
import { graphqlReads, responseOutcome, simulatedMutation } from "./graphql-reads.js";
import { collectImageEvidence, fetchImage, fixtureImage, imageInDOM, imageOrigin, resourceKey } from "./image-policy.js";
import { httpReadMatches } from "./http-read.js";
import type { CaptureMeasurement } from "./capture-metrics.js";

const renderResources = new Set(["script", "stylesheet", "image", "font", "media"]);
const viteRuntime = new Set(["/@vite/client", "/@vite/env", "/@react-refresh", "/@id/__x00__virtual:app-storyboard-runtime"]);
const viteRuntimeFile = /^\/@fs\/.*\/node_modules\/vite\/dist\/client\/(?:client|env)\.mjs$/;
const viteOptimizedModule = /^(?:\/@fs\/.*)?\/node_modules\/\.vite\/deps\/@?[\w.-]+\.(?:css|m?js)$/;
const requestTimeout = 8_000;

export type CollectionRead = { operationName: string; path: string[] };

/** 같은 응답 안의 추천·알림 목록이 비교 대상의 유무를 바꾸지 않도록 지정한 배열만 판정한다. */
function selectedCollection(body: unknown, path: string[]) {
  let value = body;
  for (const field of ["data", ...path]) {
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, field)) return;
    value = (value as Record<string, unknown>)[field];
  }
  return Array.isArray(value) ? collectionPresence(value) : undefined;
}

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
  previewModule?: string, appDirectory = projectPath, metrics?: CaptureMeasurement, comparison?: CollectionRead) {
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
  // 첫 사용자 동작을 경계로 요청을 구분한다. 전송 정책과 저장되는 진단 정보는 바꾸지 않는다.
  const startupMutations = new WeakSet<ScreenNetwork["blocked"][number]>();
  const interactionWrites = new WeakSet<ScreenNetwork["blocked"][number]>();
  let interacting = false;
  const blocked: ScreenNetwork["blocked"] = [];
  const latest = new Map<string, NonNullable<ScreenNetwork["responses"]>[number]>();
  const responses: NonNullable<ScreenNetwork["responses"]> = [];
  const operationOutcomes = new Map<string, boolean>();
  const matchedVariables = new Map<string, Record<string, unknown>>();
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
  const localMutation = simulatedMutation(network, startUrl.origin);
  const simulated = new Set<string>();
  const approvedImages = new Set((network.imageOrigins??[]).filter((value) => imageOrigin(value) === value));
  const imageEvidence = new Map<string, VisualResource["source"]>();
  const images = new Map<string, VisualResource>();
  // 주소는 메모리에서 정확히 비교하고 저장 기록에는 origin과 지문만 남긴다.
  function imageRecord(url: URL, status: VisualResource["status"], reason?: string, httpStatus?: number) {
    images.set(url.href, { origin: url.origin, key: resourceKey(url.href), type:"image",
      source: imageEvidence.get(url.href) ?? "document", status, reason, httpStatus });
  }

  await context.routeWebSocket("**/*", (socket) => socket.close());
  async function handleRequest(route: Route) {
    const request = route.request();
    const url = new URL(request.url());
    const type = request.resourceType();
    const method = request.method();
    const data = type === "fetch" || type === "xhr";
    const graphql = data && method === "POST" ? checkGraphql(url.href, request.headers()["content-type"], request.postData()) : undefined;
    // 기존 전송 차단은 유지한다. 별도 등록한 합성 요청은 브라우저에서만 종결하고 조회 실적에 넣지 않는다.
    if (initial && graphql?.reason && !graphql.read && graphql.operation && url.origin === startUrl.origin) {
      const fixture = localMutation(url.href, graphql.operation, request.postData()!);
      if (fixture) {
        simulated.add(fixture.operationName);
        return route.fulfill({ status: 200, json: fixture.json });
      }
    }
    const httpMock = data && method === "GET" ? generatedHttp.get(queryAddress(url.href)) ?? mocks.get(url.href) : undefined;
    const queryKeys = data && method === "GET" ? [...new Set(url.searchParams.keys())].filter((key) => /^[\w-]{1,40}$/.test(key)).slice(0, 20) : [];
    // URL 매칭에는 원래 값을 쓰고 기록에는 쿼리, 해시, 사용자 정보를 제외한다.
    const diagnosticUrl = new URL(url.origin === "null" ? url.href : url.origin + (type === "image" ? "/" : url.pathname));
    diagnosticUrl.search = "";
    diagnosticUrl.hash = "";
    const info = { method, url: diagnosticUrl.href, operation: graphql?.operation ?? httpMock?.operation, documentHash: graphql?.documentHash,
      queryKeys: queryKeys.length ? queryKeys : undefined,
      approvedRead: data && (method === "GET" && allow.has(url.href) || graphql?.approvedRead) ? true as const : undefined,
      read: data && method === "GET" ? "http" as const : graphql?.read ? "graphql" as const : undefined };
    const readKey = info.operation ?? method + " " + url.pathname + url.search;
    const renderDependency = url.origin === startUrl.origin && (type === "script" || type === "stylesheet");
    const block = (reason: string) => {
      if (data || url.origin !== startUrl.origin || type==="image") {
        const item = { ...info, reason, resourceType: type };
        if (!interacting && graphql?.mutation && url.origin === startUrl.origin) startupMutations.add(item);
        if (interacting && data && method !== "GET" && !info.read) interactionWrites.add(item);
        blocked.push(item);
      }
      if(type==="image") imageRecord(url,"blocked",reason);
      if (renderDependency) renderFailures.add(`${type} ${url.pathname}: ${reason}`);
      if (initial && data && method === "GET") outcomes.set(url.href, false);
      return route.abort("blockedbyclient");
    };
    const record = (source: NonNullable<ScreenNetwork["responses"]>[number]["source"], status: number, body?: unknown) => {
      const outcome = responseOutcome(status, Boolean(graphql), body);
      if(outcome==="ok") collectImageEvidence(body,startUrl,source==="mock"?"document":source,imageEvidence);
      const collection = outcome !== "ok" ? undefined :
        comparison && source === "generated-mock" && graphql?.operation === comparison.operationName ?
          selectedCollection(body, comparison.path) : collectionPresence(body);
      const result = { ...info, source, status, outcome, collection };
      responses.push(result);
      // 진단 URL은 쿼리 값을 제거하므로 재시도 구분에만 원본 요청의 해시를 사용한다.
      const key = createHash("sha256").update(JSON.stringify([method, url.href, request.postData()])).digest("hex");
      latest.set(key, result);
      if (method === "GET") outcomes.set(url.href, outcome === "ok");
      if (info.operation) operationOutcomes.set(info.operation, outcome === "ok");
      if (graphql?.operation) {
        matchedVariables.delete(graphql.operation);
        if (outcome === "ok" && graphql.mock?.variables) matchedVariables.set(graphql.operation, graphql.mock.variables);
      }
      if (source === "generated-mock") generatedOutcomes.set(readKey, { success: outcome === "ok" });
    };
    const mock = data && initial ? httpMock ?? graphql?.mock : undefined;
    if (mock) {
      if (mock.hold) {
        generatedOutcomes.set(readKey, { held: true });
        const finish = metrics?.begin("mockHeld");
        await heldUntilClose;
        finish?.();
        return;
      }
      pendingMocks++;
      const finish = metrics?.begin("mockRead");
      try {
        if(mock.status===200)collectImageEvidence(mock.json,startUrl,"generated" in mock&&mock.generated?"generated-mock":"document",imageEvidence);
        await route.fulfill({ status: mock.status, json: mock.json, headers: { "Access-Control-Allow-Origin": startUrl.origin } });
        record("generated" in mock && mock.generated ? "generated-mock" : "mock", mock.status, mock.json);
      } finally {
        finish?.();
        pendingMocks--;
      }
      return;
    }
    const unmatchedFixture = data && method === "GET" && dynamic.some(({ origin, template }) =>
      url.origin === origin && httpReadMatches(template, url.pathname, queryKeys));
    const allowedData = data && initial && !mockOnly && !unmatchedFixture && (method === "GET" && allow.has(url.href) || graphql?.read && !graphql.reason);
    if (data && !allowedData) return block(!initial ? "Data requests are blocked during an action replay." :
      graphql?.reason ?? (unmatchedFixture ? "No generated HTTP fixture matches the request parameters." : mockOnly ? "The follow-up has no matching mock read." :
        method !== "GET" ? "The method is not an allowed read." : "The request has no matching test read rule."));
    const firstDocument = type === "document" && !documentRequested &&
      url.href === documentUrl.href && request.frame() === page.mainFrame();

    // 합성 이미지는 검증된 generated mock의 정확한 주소로 참조될 때만 브라우저 안에서 제공한다.
    if(type==="image" && method==="GET"){
      imageRecord(url,"pending");
      const synthetic=url.origin===startUrl.origin && fixtureImage(url,imageEvidence.get(url.href));
      if(synthetic){
        imageRecord(url,"loaded",undefined,200);
        return route.fulfill({status:200,contentType:"image/png",body:synthetic});
      }
      if(url.origin!==startUrl.origin || !(await isRenderFile(root,app,type,url))){
        const source=imageEvidence.get(url.href);
        if(source!=="test-api"&&[...url.searchParams.keys()].some(k=>/token|password|authorization|credential|secret|signature|api.?key/i.test(k)))
          return block("Credential-bearing image URL requires approved API response evidence.");
        if(!source && !await imageInDOM(page,url.href)) return block("Image URL is not backed by an approved API response or the rendered DOM.");
        if(!approvedImages.has(url.origin)) return block("Image origin approval required.");
        // 동일 origin의 동적 저장소 경로도 승인한 경우에만 별도 이미지 GET 정책을 사용한다.
        const finish=metrics?.begin("assetRead");
        const result=await fetchImage(url,approvedImages);
        finish?.();
        if(closing)return;
        imageRecord(url,result.status,result.reason,result.httpStatus);
        if(result.status!=="loaded"||!result.body||!result.mime){
          blocked.push({...info,resourceType:type,reason:result.reason??"Image request failed."});
          return route.abort(result.status==="blocked"?"blockedbyclient":"failed");
        }
        return route.fulfill({status:200,contentType:result.mime,body:result.body,headers:{"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
      }
    }

    const isPreviewEntry = type === "script" && url.pathname === previewModule;
    if (!allowedData && (url.origin !== startUrl.origin || method !== "GET" ||
        (!firstDocument && !isPreviewEntry && !(await isRenderFile(root, app, type, url))))) {
      return block("The origin or resource is outside the capture policy.");
    }
    if (firstDocument) documentRequested = true;

    let response;
    const finishRead = allowedData ? metrics?.begin("apiRead") : undefined;
    try {
      // 네트워크 단계에서 리디렉션을 따라가기 전에 응답을 검사한다.
      response = await route.fetch({ maxRedirects: 0, timeout: requestTimeout });
    } catch (error) {
      finishRead?.();
      if (allowedData) metrics?.failure("apiRead", /timeout/i.test(String(error)));
      if (closing) return;
      if (firstDocument) documentError = error;
      if (allowedData) return block("The test read could not be completed.");
      if(type==="image")imageRecord(url,"server-error","Image response unavailable.");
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
      if(type==="image")imageRecord(url,response.ok()?"loaded":"server-error",response.ok()?undefined:"Image server returned HTTP "+response.status()+".",response.status());
      await route.fulfill({ response });
      if (renderDependency && !response.ok()) renderFailures.add(`${type} ${url.pathname}: HTTP ${response.status()}.`);
    } finally {
      await response.dispose();
      finishRead?.();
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
      blocked: actionStart === undefined ? [] : blocked.slice(actionStart).filter(({ url, reason, approvedRead }) =>
        (approvedRead || URL.parse(url)?.origin === startUrl.origin) && reason !== "The origin or resource is outside the capture policy."),
      failed: actionStart === undefined ? [] : responses.slice(responseStart).filter(({ outcome }) => outcome !== "ok"),
      completed: actionStart === undefined ? false : responses.slice(responseStart).some(({ outcome }) => outcome === "ok") }),
    expectDocument(url: URL) {
      documentUrl = new URL(url);
      documentUrl.hash = "";
      documentRequested = false;
    },
    renderErrors: () => [...renderFailures],
    imageRecords: () => new Map(images),
    beginInteraction: () => { interacting = true; },
    latestResponses: () => [...latest.values()],
    isInteractionWrite: (item: ScreenNetwork["blocked"][number]) => interactionWrites.has(item),
    isStartupMutation: (item: ScreenNetwork["blocked"][number]) => startupMutations.has(item),
    matchesMockQuery(operation: string, variable: string, params: URLSearchParams, param: string) {
      const variables = matchedVariables.get(operation);
      const values = params.getAll(param);
      return !!variables && Object.hasOwn(variables, variable) && values.length === 1 && variables[variable] === values[0];
    },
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
    snapshot: (): ScreenNetwork => ({ blocked: [...blocked], responses: responses.length ? [...responses] : undefined,
      simulatedMutations: simulated.size ? [...simulated] : undefined,
      missingRequired: required.filter((url) => outcomes.get(url) !== true).map((url) => new URL(url).origin + new URL(url).pathname),
      renderFailures: renderFailures.size ? [...renderFailures] : undefined }),
  };
}
