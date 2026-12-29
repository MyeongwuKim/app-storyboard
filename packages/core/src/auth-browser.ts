import { routeLocation } from "./router-location.js";
import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { getOperationAST, parse, stripIgnoredCharacters } from "graphql";
import { chromium } from "playwright";
import type { BrowserContext, Locator, Page, Request, Route } from "playwright";
import { authSurface } from "./auth-surface.js";
import { authPreflightHeaders, checkAuthConnection, localAuthUrl } from "./auth-connection.js";
import type { AuthConnection, AuthEndpoint } from "./auth-connection.js";
import { loadCaptureStorage, restoreSessionStorage, sessionCookieHosts, sessionForOrigin } from "./capture-session.js";
import type { CaptureStorage } from "./capture-session.js";
import { graphqlReads } from "./graphql-reads.js";
import { restrictCaptureRequests } from "./request-policy.js";
import { screenRuleFor, waitForReadiness } from "./readiness.js";
import type { NetworkSettings, ReadinessSettings } from "./result.js";

export { checkAuthConnection, localAuthUrl } from "./auth-connection.js";
export type { AuthConnection, AuthEndpoint } from "./auth-connection.js";

type Options = { server: URL; projectPath: string; appDirectory: string; readiness: ReadinessSettings; network: NetworkSettings;
  apiOrigins?: readonly string[] };
export type AuthProbe = { path: string; gated: boolean; login?: string; ready: boolean; authError: boolean };
type LoginRequest = { key: string; method: string; address: string; operation?: string; endpoint: AuthEndpoint };
type LoginNetworkIssue = { method: string; address: string; details?: string;
  reason: "origin-blocked" | "connection-failed" | "timeout" | "cors" | "request-failed" };

/** 각 주소에서 읽기 전용 정책으로 로그인 게이트와 보호 화면의 준비 상태를 확인한다. */
export async function probeAuthentication(options: Options, paths: readonly string[], storage?: CaptureStorage | string): Promise<AuthProbe[]> {
  const browser = await chromium.launch();
  try {
    const state = typeof storage === "string" ? await loadCaptureStorage(storage, options.server, options.apiOrigins) : storage;
    const results: AuthProbe[] = [];
    for (let index = 0; index < paths.length; index += 3) {
      results.push(...await Promise.all(paths.slice(index, index + 3).map(async (path): Promise<AuthProbe> => {
        const result = { path, gated: false, ready: false, authError: false };
        const start = new URL(path, options.server);
        if (start.origin !== options.server.origin) return result;
        const context = await browser.newContext({ storageState: state, serviceWorkers: "block", acceptDownloads: false });
        let close: (() => void) | undefined;
        try {
          await restoreSessionStorage(context, state);
          const page = await context.newPage();
          const policy = await restrictCaptureRequests(context, page, start, options.projectPath, options.network, undefined, options.appDirectory);
          close = policy.prepareClose;
          const deadline = Date.now() + 6_000;
          let destination = start;
          for (let hop = 0; hop < 5; hop++) {
            const response = await page.goto(destination.href, { waitUntil: "domcontentloaded", timeout: Math.max(100, deadline - Date.now()) });
            if (response?.status() === 401 || response?.status() === 403) return { ...result, gated: true, authError: true };
            const redirect = policy.takeRedirect();
            if (!redirect) break;
            destination = redirect.url;
          }
          const errors: string[] = [];
          page.on("pageerror", () => errors.push("A browser script failed during the authentication check."));
          const ready = await waitForReadiness(page, options.readiness, errors, deadline, undefined, () => policy.renderErrors());
          const current = new URL(page.url());
          const surface = await authSurface(page, screenRuleFor(options.readiness, current)?.authGate);
          const authError = policy.snapshot().responses?.some(({ outcome }) => outcome === "auth-error") ?? false;
          const login = surface.login ? routeLocation(current).pathname : surface.entry ? routeLocation(new URL(surface.entry)).pathname : undefined;
          const gated = surface.gate || authError || routeLocation(current).pathname !== routeLocation(start).pathname && surface.login;
          return { path, login, gated, authError,
            ready: current.origin === start.origin && routeLocation(current).pathname === routeLocation(start).pathname && !gated && !surface.login && ready.status === "ready" };
        } catch {
          return result;
        } finally {
          close?.();
          await context.close();
        }
      })));
    }
    return results;
  } finally {
    await browser.close();
  }
}

function identifyRequest(request: Request): LoginRequest | undefined {
  const url = new URL(request.url());
  const method = request.method();
  let operation: string | undefined;
  let document = "";
  if (method === "POST" && /application\/json/i.test(request.headers()["content-type"] ?? "")) {
    try {
      const payload = JSON.parse(request.postData() ?? "");
      if (Array.isArray(payload)) return;
      if (typeof payload?.query === "string") {
        const parsed = parse(payload.query);
        const selected = getOperationAST(parsed, payload.operationName);
        if (!selected || selected.operation === "subscription" || parsed.definitions.filter(({ kind }) => kind === "OperationDefinition").length !== 1) return;
        operation = selected.name?.value ?? selected.operation;
        document = createHash("sha256").update(stripIgnoredCharacters(payload.query)).digest("hex");
      }
    } catch { return; }
  }
  // 인증 쿼리 값이나 요청 본문은 표시하거나 보존하지 않는다.
  const headers = request.headers();
  return { key: JSON.stringify([method, url.href, document]), method,
    address: url.origin + url.pathname, operation, endpoint: { url: url.href, method, headers: authPreflightHeaders(headers), documentHash: document || undefined } };
}

async function formControls(page: Page) {
  const password = page.locator('input[type="password"]:not([autocomplete="new-password"]):enabled').filter({ visible: true });
  if (await password.count() !== 1) return;
  const form = password.locator("xpath=ancestor::form[1]");
  const area = await form.count() ? form : password.locator('xpath=ancestor::*[@role="form" or @role="dialog" or self::main][1]');
  if (await area.count() !== 1) return;
  const text = area.locator('input:not([readonly]):enabled:is([type="email"],[type="text"],[type="tel"],:not([type])):not([autocomplete="one-time-code"])')
    .filter({ visible: true });
  const username = text.and(area.locator('input[autocomplete="username"],input[type="email"]'));
  const identity = await username.count() === 1 ? username : text;
  const submit = area.locator('button[type="submit"],input[type="submit"],form button:not([type])').filter({ visible: true });
  const action = await submit.count() === 1 ? submit : area.getByRole("button", { name: /^(?:sign[ -]?in|log[ -]?in|로그인)$/i }).filter({ visible: true });
  if (await identity.count() !== 1 || await action.count() !== 1) return;
  const label = await action.evaluate((element) =>
    [element.getAttribute("aria-label"), element.getAttribute("value"), element.textContent].filter(Boolean).join(" "));
  if (/\b(?:sign[ -]?up|register|create (?:an? )?account|reset password)\b|회원\s*가입|계정\s*만들기/i.test(label)) return;
  return { password, identity, action };
}

/** 시험 제출에는 실제 계정 정보 대신 입력 필드의 기본 유효성 검사를 통과하는 값을 사용한다. */
async function fillProbe(control: Locator, values: readonly string[]) {
  for (const value of values) {
    await control.fill(value, { timeout: 2_000 });
    if (await control.evaluate((element: HTMLInputElement) => element.validity.valid)) return true;
  }
  return false;
}

function settleRoute(route: Route, work: () => Promise<unknown>) {
  return work().catch(() => route.abort().catch(() => undefined));
}

/** 승인된 인증 요청을 로그인 컨텍스트에서 보내고, 브라우저 종료와 네트워크 실패를 터미널에 알린다. */
export async function acquireAuthentication(options: Options, settings: {
  entry: string; protectedPaths: string[]; credentials?: { identifier: string; password: string };
  externalOrigins?: string[]; approve: (request: Omit<LoginRequest, "key">) => Promise<boolean>;
  finish?: (until?: AbortSignal) => Promise<boolean>;
  autoConfirm?: boolean;
  onProgress?: (step: "user" | "request" | "verify") => void;
  onBrowserClose?: () => void;
  onNetworkIssue?: (issue: LoginNetworkIssue) => void;
  connection?: AuthConnection;
  endpoints?: readonly AuthEndpoint[];
  inspect?: (endpoints: AuthEndpoint[]) => void;
  verificationNetwork?: () => NetworkSettings;
  verificationOrigins?: () => readonly string[];
}): Promise<{ state: CaptureStorage; paths: string[] } | undefined> {
  const { credentials } = settings;
  const origins = new Set([options.server.origin, ...(credentials ? [] : settings.externalOrigins ?? [])]);
  const entry = new URL(settings.entry, options.server);
  if (entry.origin !== options.server.origin) return;
  const browser = await chromium.launch({ headless: Boolean(credentials) }).catch(() => undefined);
  if (!browser) return;
  let approved: string | undefined;
  let dryRun = Boolean(credentials);
  let observingSubmit = false;
  let submitted = false;
  let closing = false;
  let loginRequestFailed: (() => void) | undefined;
  let observeApprovedResponse: (() => void) | undefined;
  const browserClosed = () => { if (!closing) settings.onBrowserClose?.(); };
  if (settings.onBrowserClose) browser.once("disconnected", browserClosed);
  const requests = new Map<string, LoginRequest>();
  const approvedLocal = new Set<string>();
  const exact = (value: string) => new URL(value, options.server).href;
  const graphql = graphqlReads(options.network, exact);
  const reads = new Set(options.network.allowReads.map(({ url }) => exact(url)));
  const mocks = new Map(options.network.mocks.map((mock) => [exact(mock.url), mock]));
  async function connected(info: LoginRequest) {
    const address = localAuthUrl(info.endpoint.url);
    if (!address) return true; // 기존에 명시적으로 승인한 HTTPS 인증 제공자는 브라우저에서 처리한다.
    if (address.origin === options.server.origin && settings.connection?.proxy?.(address) === undefined) return true;
    const result = await checkAuthConnection(options.server, info.endpoint, settings.connection);
    if (result.state === "ready") return true;
    const reason = result.state === "blocked" ? "origin-blocked" : result.state === "cors" ? "cors" : "connection-failed";
    settings.onNetworkIssue?.({ method: info.method, address: info.address, reason, details: result.details });
    return false;
  }
  async function open() {
    const context = await browser!.newContext({ serviceWorkers: "block", acceptDownloads: false });
    if (settings.onBrowserClose) context.on("page", (page) => {
      page.once("close", () => {
        if (context.pages().every((openPage) => openPage.isClosed())) browserClosed();
      });
    });
    await context.routeWebSocket("**/*", (socket) => socket.close());
    await context.route("**/*", (route) => settleRoute(route, async () => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      const data = ["xhr", "fetch"].includes(request.resourceType());
      const document = request.isNavigationRequest();
      // 브라우저 진단에는 요청 본문과 민감한 URL 매개변수를 포함하지 않는다.
      const report = (reason: LoginNetworkIssue["reason"], details?: string) => settings.onNetworkIssue?.({
        method, address: url.origin + url.pathname, reason, details,
      });
      const splitLocal = url.origin !== options.server.origin && Boolean(localAuthUrl(url.href)) && data;
      const proxy = url.origin === options.server.origin ? settings.connection?.proxy?.(url) : undefined;
      if ((!origins.has(url.origin) && !splitLocal) || url.username || url.password ||
          proxy !== undefined && (!proxy || !localAuthUrl(proxy.href))) {
        if (data || document && method === "POST") report("origin-blocked");
        return route.abort();
      }
      const gql = data && method === "POST" ? graphql(url.href, request.headers()["content-type"], request.postData()) : undefined;
      const mock = method === "GET" && data ? mocks.get(url.href) : gql?.mock;
      if (mock && !mock.hold) return route.fulfill({ json: mock.json, status: mock.status });
      const read = method === "GET" && (!data || reads.has(url.href)) || gql?.read && !gql.reason;
      // 교차 출처 조회는 기존 명시적 읽기 규칙을 사용하고 인증 승인으로 확대하지 않는다.
      if (splitLocal && (gql?.read && !read || !read && method !== "POST")) return route.abort();
      if (!read) {
        if (method !== "POST" && (credentials || method !== "GET" || !data) || !data && !document) return route.abort();
        const info = identifyRequest(request);
        if (!info) return route.abort();
        info.endpoint.credentials = Boolean((await request.allHeaders()).cookie);
        // 다른 포트나 프록시의 쓰기는 발견한 로그인 요청 또는 로그인 중 사용자가 선택한 요청에 한정한다.
        if (!settings.inspect && (splitLocal || proxy) &&
            (settings.endpoints?.length ? !settings.endpoints.some((candidate) =>
              candidate.url === info.endpoint.url && candidate.method === info.method &&
              (!candidate.documentHash || candidate.documentHash === info.endpoint.documentHash))
              : submitted && !approvedLocal.has(info.key))) {
          if (!submitted) report("origin-blocked", "This request is outside the detected authentication endpoints.");
          return route.abort();
        }
        if (dryRun) {
          if (observingSubmit) requests.set(info.key, info);
          return route.abort();
        }
        if (credentials) {
          const body = request.postData() ?? "";
          const encoded = new URLSearchParams({ secret: credentials.password }).toString().slice(7);
          if (submitted || approved !== info.key ||
              ![credentials.password, JSON.stringify(credentials.password).slice(1, -1), encoded].some((value) => body.includes(value))) {
            return route.abort();
          }
          if (!await connected(info)) { loginRequestFailed?.(); return route.abort(); }
        } else {
          if (!await connected(info) || !await settings.approve(info)) return route.abort();
          if (splitLocal || proxy) approvedLocal.add(info.key);
        }
        submitted = true;
        settings.onProgress?.("request");
      }
      let response;
      try {
        response = await route.fetch({ maxRedirects: 0, timeout: 8_000 });
      } catch (error) {
        if (data || document) {
          const message = error instanceof Error ? error.message : "";
          const reason = /\b(?:ETIMEDOUT|TimeoutError)\b|\btimeout\b/i.test(message) ? "timeout" :
            /ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|socket hang up/i.test(message)
              ? "connection-failed" : "request-failed";
          if (!closing) report(reason);
        }
        if (!read) loginRequestFailed?.();
        if (!read && !credentials && !closing) settings.onProgress?.("user");
        return route.abort();
      }
      try {
        const redirect = response.status() >= 300 && response.status() < 400 && response.headers().location;
        if (splitLocal && !redirect) {
          const allowed = response.headers()["access-control-allow-origin"];
          const cookie = Boolean((await request.allHeaders()).cookie);
          if (allowed !== options.server.origin && (cookie || allowed !== "*") ||
              cookie && response.headers()["access-control-allow-credentials"] !== "true") {
            report("cors", `The API response does not allow ${options.server.origin}.`);
            if (!read) loginRequestFailed?.();
            if (!read && !credentials && !closing) settings.onProgress?.("user");
            return route.abort();
          }
        }
        if (!redirect) {
          await route.fulfill({ response });
          if (!read && !credentials && !closing) {
            settings.onProgress?.("user");
            if (response.ok()) observeApprovedResponse?.();
          }
          return;
        }
        const target = new URL(redirect, url);
        if (!document || !origins.has(target.origin) || target.username || target.password ||
            method === "POST" && [307, 308].includes(response.status())) return await route.abort();
        // 새 문서 요청을 발생시켜 모든 리디렉션에 같은 출처 검사와 권한 경계를 적용한다.
        await route.fulfill({ status: 200, contentType: "text/html",
          headers: { "Referrer-Policy": "no-referrer" },
          body: "<script>location.replace(" + JSON.stringify(target.href).replaceAll("<", "\\u003c") + ")</script>" });
        if (!read && !credentials && !closing) {
          settings.onProgress?.("user");
          observeApprovedResponse?.();
        }
      } finally { await response.dispose(); }
    }));
    const page = await context.newPage();
    await page.goto(entry.href, { waitUntil: "domcontentloaded", timeout: 10_000 });
    return { context, page };
  }
  async function submit(page: Page) {
    const controls = await formControls(page);
    if (!controls || new URL(page.url()).origin !== entry.origin || !credentials) return false;
    if (dryRun) {
      if (!await fillProbe(controls.identity, ["storyboard_probe", "storyboard-probe@example.invalid", "01012345678"]) ||
          !await fillProbe(controls.password, ["StoryboardProbe-5678!", "StoryboardProbe5678", "123456"])) return false;
    } else {
      await controls.identity.fill(credentials.identifier, { timeout: 2_000 });
      await controls.password.fill(credentials.password, { timeout: 2_000 });
    }
    observingSubmit = true;
    await controls.action.click({ timeout: 3_000, noWaitAfter: true });
    return true;
  }
  type Visit = Awaited<ReturnType<typeof open>>;
  async function verify({ context, page }: Visit, candidate?: Page) {
    const local = candidate ?? ([...context.pages(), page].reverse().find((item) =>
      item !== page && !item.isClosed() && URL.parse(item.url())?.origin === options.server.origin) ??
      (!page.isClosed() && URL.parse(page.url())?.origin === options.server.origin ? page : undefined));
    if (!local) return;
    settings.onProgress?.("verify");
    const raw = await context.storageState();
    const apiOrigins = settings.verificationOrigins?.();
    const cookieHosts = sessionCookieHosts(options.server, apiOrigins);
    const storage: CaptureStorage = {
      cookies: raw.cookies.filter(({ domain }) => cookieHosts.has(domain.replace(/^\./, ""))),
      origins: raw.origins.filter(({ origin }) => origin === options.server.origin),
      sessionStorage: sessionForOrigin({ [options.server.origin]: await local.evaluate(() => Object.fromEntries(Object.entries(sessionStorage))) }, options.server),
    };
    if (credentials && JSON.stringify(storage).includes(JSON.stringify(credentials.password).slice(1, -1))) return;
    if (!storage.cookies.length && !storage.origins.some(({ localStorage }) => localStorage.length) && !storage.sessionStorage) return;
    const verified = await probeAuthentication({ ...options, apiOrigins, network: settings.verificationNetwork?.() ?? options.network }, settings.protectedPaths, storage);
    const paths = verified.filter(({ ready, authError }) => ready && !authError).map(({ path }) => path);
    return paths.length ? { state: storage, paths } : undefined;
  }

  /** 승인한 응답 뒤 보호 페이지로 이동했을 때만 자동 검증을 시도한다. */
  async function confirmManual(visit: Visit) {
    if (!settings.autoConfirm) return await settings.finish?.() ? verify(visit) : undefined;
    const until = new AbortController();
    const protectedPaths = new Set(settings.protectedPaths.map((path) => new URL(path, options.server).pathname));
    let pendingVerification: ReturnType<typeof verify> | undefined;
    let observing = false;
    const automatic = new Promise<NonNullable<Awaited<ReturnType<typeof verify>>>>((resolve) => {
      observeApprovedResponse = () => {
        if (observing || until.signal.aborted) return;
        observing = true;
        void (async () => {
          for (let attempt = 0; attempt < 10; attempt++) {
            await wait(350, undefined, { signal: until.signal });
            if (until.signal.aborted) return;
            const candidate = visit.context.pages().find((page) => {
              const url = URL.parse(page.url());
              return !page.isClosed() && url?.origin === options.server.origin && protectedPaths.has(url.pathname);
            });
            if (!candidate) continue;
            const surface = await authSurface(candidate);
            if (until.signal.aborted) return;
            if (surface.gate || surface.login) continue;
            const result = await (pendingVerification = verify(visit, candidate));
            if (!until.signal.aborted && result) resolve(result);
            break;
          }
        })().catch(() => undefined).finally(() => {
          observing = false;
          pendingVerification = undefined;
          if (!until.signal.aborted) settings.onProgress?.("user");
        });
      };
    });
    try {
      const result = await Promise.race([automatic, settings.finish?.(until.signal)]);
      if (typeof result === "object") return result;
      return result ? await (pendingVerification ?? verify(visit)) : undefined;
    } finally {
      until.abort();
      observeApprovedResponse = undefined;
    }
  }

  try {
    let visit = await open();
    if (credentials) {
      if (!await submit(visit.page)) return;
      await new Promise((resolve) => setTimeout(resolve, 650));
      if (settings.inspect) {
        settings.inspect([...requests.values()].map(({ endpoint }) => endpoint));
        return;
      }
      if (requests.size !== 1) return;
      const proposed = [...requests.values()][0];
      if (!await connected(proposed) || !await settings.approve(proposed)) return;
      settings.onProgress?.("request");
      approved = proposed.key;
      await visit.context.close();
      dryRun = false;
      visit = await open();
      const failed = new Promise<false>((resolve) => { loginRequestFailed = () => resolve(false); });
      if (!await submit(visit.page)) return;
      const response = visit.page.waitForFunction(() => !document.querySelector('input[type="password"]'), undefined, { timeout: 12_000 })
        .then(() => true, () => true);
      if (!await Promise.race([response, failed]) || !submitted) return;
      return await verify(visit);
    }
    return await confirmManual(visit);
  } catch {
    return;
  } finally {
    closing = true;
    await browser.close().catch(() => undefined);
  }
}
