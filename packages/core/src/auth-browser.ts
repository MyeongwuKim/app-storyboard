import { createHash } from "node:crypto";
import { getOperationAST, parse, stripIgnoredCharacters } from "graphql";
import { chromium } from "playwright";
import type { BrowserContext, Page, Request, Route } from "playwright";
import { authSurface } from "./auth-surface.js";
import { loadCaptureStorage, restoreSessionStorage, sessionForOrigin } from "./capture-session.js";
import type { CaptureStorage } from "./capture-session.js";
import { graphqlReads } from "./graphql-reads.js";
import { restrictCaptureRequests } from "./request-policy.js";
import { waitForReadiness } from "./readiness.js";
import type { NetworkSettings, ReadinessSettings } from "./result.js";

type Options = { server: URL; projectPath: string; appDirectory: string; readiness: ReadinessSettings; network: NetworkSettings };
export type AuthProbe = { path: string; gated: boolean; login?: string; ready: boolean; authError: boolean };
type LoginRequest = { key: string; method: string; address: string; operation?: string };

/** 각 주소에서 읽기 전용 정책으로 로그인 게이트와 보호 화면의 준비 상태를 확인한다. */
export async function probeAuthentication(options: Options, paths: readonly string[], storage?: CaptureStorage | string): Promise<AuthProbe[]> {
  const browser = await chromium.launch();
  try {
    const state = typeof storage === "string" ? await loadCaptureStorage(storage, options.server) : storage;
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
          const surface = await authSurface(page, options.readiness.screens.find(({ path }) => path === current.pathname)?.authGate);
          const authError = policy.snapshot().responses?.some(({ outcome }) => outcome === "auth-error") ?? false;
          const login = surface.login ? current.pathname : surface.entry ? new URL(surface.entry).pathname : undefined;
          const gated = surface.gate || authError || current.pathname !== start.pathname && surface.login;
          return { path, login, gated, authError,
            ready: current.origin === start.origin && current.pathname === start.pathname && !gated && !surface.login && ready.status === "ready" };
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
  return { key: JSON.stringify([method, url.origin, url.pathname, document]), method,
    address: url.origin + url.pathname, operation };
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

function settleRoute(route: Route, work: () => Promise<unknown>) {
  return work().catch(() => route.abort().catch(() => undefined));
}

/** 로그인 컨텍스트만 명시적으로 승인된 인증 요청을 허용하고, 결과로 대상 origin의 세션만 반환한다. */
export async function acquireAuthentication(options: Options, settings: {
  entry: string; protectedPaths: string[]; credentials?: { identifier: string; password: string };
  externalOrigins?: string[]; approve: (request: Omit<LoginRequest, "key">) => Promise<boolean>;
  finish?: () => Promise<boolean>;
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
  const requests = new Map<string, LoginRequest>();
  const exact = (value: string) => new URL(value, options.server).href;
  const graphql = graphqlReads(options.network, exact);
  const reads = new Set(options.network.allowReads.map(({ url }) => exact(url)));
  const mocks = new Map(options.network.mocks.map((mock) => [exact(mock.url), mock]));
  async function open() {
    const context = await browser!.newContext({ serviceWorkers: "block", acceptDownloads: false });
    await context.routeWebSocket("**/*", (socket) => socket.close());
    await context.route("**/*", (route) => settleRoute(route, async () => {
      const request = route.request();
      const url = new URL(request.url());
      const method = request.method();
      if (!origins.has(url.origin) || url.username || url.password) return route.abort();
      const data = ["xhr", "fetch"].includes(request.resourceType());
      const document = request.isNavigationRequest();
      const gql = data && method === "POST" ? graphql(url.href, request.headers()["content-type"], request.postData()) : undefined;
      const mock = method === "GET" && data ? mocks.get(url.href) : gql?.mock;
      if (mock && !mock.hold) return route.fulfill({ json: mock.json, status: mock.status });
      const read = method === "GET" && (!data || reads.has(url.href)) || gql?.read && !gql.reason;
      if (!read) {
        if (method !== "POST" && (credentials || method !== "GET" || !data) || !data && !document) return route.abort();
        const info = identifyRequest(request);
        if (!info) return route.abort();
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
        } else if (!await settings.approve(info)) return route.abort();
        submitted = true;
      }
      const response = await route.fetch({ maxRedirects: 0, timeout: 8_000 });
      try {
        const redirect = response.status() >= 300 && response.status() < 400 && response.headers().location;
        if (!redirect) return await route.fulfill({ response });
        const target = new URL(redirect, url);
        if (!document || !origins.has(target.origin) || target.username || target.password ||
            method === "POST" && [307, 308].includes(response.status())) return await route.abort();
        // 새 문서 요청을 발생시켜 모든 리디렉션에 같은 출처 검사와 권한 경계를 적용한다.
        return await route.fulfill({ status: 200, contentType: "text/html",
          headers: { "Referrer-Policy": "no-referrer" },
          body: "<script>location.replace(" + JSON.stringify(target.href).replaceAll("<", "\\u003c") + ")</script>" });
      } finally { await response.dispose(); }
    }));
    const page = await context.newPage();
    await page.goto(entry.href, { waitUntil: "domcontentloaded", timeout: 10_000 });
    return { context, page };
  }
  async function submit(page: Page) {
    const controls = await formControls(page);
    if (!controls || new URL(page.url()).origin !== entry.origin || !credentials) return false;
    await controls.identity.fill(dryRun ? "storyboard-probe@example.invalid" : credentials.identifier, { timeout: 2_000 });
    await controls.password.fill(dryRun ? "StoryboardProbe-5678!" : credentials.password, { timeout: 2_000 });
    observingSubmit = true;
    await controls.action.click({ timeout: 3_000, noWaitAfter: true });
    return true;
  }
  try {
    let visit = await open();
    if (credentials) {
      if (!await submit(visit.page)) return;
      await new Promise((resolve) => setTimeout(resolve, 650));
      if (requests.size !== 1) return;
      const proposed = [...requests.values()][0];
      if (!await settings.approve(proposed)) return;
      approved = proposed.key;
      await visit.context.close();
      dryRun = false;
      visit = await open();
      if (!await submit(visit.page)) return;
      await visit.page.waitForFunction(() => !document.querySelector('input[type="password"]'), undefined, { timeout: 12_000 }).catch(() => undefined);
      if (!submitted) return;
    } else if (!await settings.finish?.()) return;
    const { context, page } = visit;
    const local = [...context.pages(), page].reverse().find((item) =>
      item !== page && !item.isClosed() && URL.parse(item.url())?.origin === options.server.origin) ??
      (!page.isClosed() && URL.parse(page.url())?.origin === options.server.origin ? page : undefined);
    if (!local) return;
    const raw = await context.storageState();
    const storage: CaptureStorage = {
      cookies: raw.cookies.filter(({ domain }) => domain.replace(/^\./, "") === options.server.hostname.replace(/^\[|\]$/g, "")),
      origins: raw.origins.filter(({ origin }) => origin === options.server.origin),
      sessionStorage: sessionForOrigin({ [options.server.origin]: await local.evaluate(() => Object.fromEntries(Object.entries(sessionStorage))) }, options.server),
    };
    if (credentials && JSON.stringify(storage).includes(JSON.stringify(credentials.password).slice(1, -1))) return;
    if (!storage.cookies.length && !storage.origins.some(({ localStorage }) => localStorage.length) && !storage.sessionStorage) return;
    const verified = await probeAuthentication(options, settings.protectedPaths, storage);
    const paths = verified.filter(({ ready, authError }) => ready && !authError).map(({ path }) => path);
    return paths.length ? { state: storage, paths } : undefined;
  } catch {
    return;
  } finally {
    await browser.close().catch(() => undefined);
  }
}
