import type { Browser, Page } from "playwright";
import type { CaptureStorage } from "./capture-session.js";
import { restoreSessionStorage } from "./capture-session.js";
import { authSurface } from "./auth-surface.js";
import { captureNavigation } from "./capture-navigation.js";
import { restrictCaptureRequests } from "./request-policy.js";
import { captureElements, elementSelector, partialCollection, unobstructedPosition } from "./capture-elements.js";
import { sourceAttribute } from "./source-id.js";
import { stateFingerprint } from "./state-fingerprint.js";
import type { AnalysisRun, CaptureScenario, NetworkSettings, ReadinessSettings, Viewport } from "./result.js";
import { waitForReadiness } from "./readiness.js";

const pageTimeout = 15_000;
const sensitiveInputs = 'input[type="password"],input[type="email"],input[autocomplete="username"],a[href^="mailto:"],a[href^="tel:"],[data-storyboard-private]';
export type BrowserAction = { id: string; token: string; expectedUrl?: string; before?: string; dataAction?: "route" | "state"; branch?: string };
type ScenarioStep = CaptureScenario["steps"][number] & { previewInput?: { kind: "fill" | "select"; value: string } };
export type ReplayAction = BrowserAction | ScenarioStep;
export type EntryExpectation = Pick<ScenarioStep["expect"], "visible" | "hidden" | "text">;
type Variant = NonNullable<NonNullable<AnalysisRun["discovery"]>["dataProfiles"]>[number]["variant"];
export type DataExpectation = { variant: Variant; operations: string[]; detailOperations: string[]; detailStep?: number };

/** 문서 중복 비교에는 앵커 위치와 서로 다른 쿼리 키의 순서를 반영하지 않는다. */
export function documentUrl(url: URL) {
  const document = new URL(url);
  document.hash = "";
  document.searchParams.sort();
  return document;
}

async function internalLinks(page: Page, origin: string, current: URL, mask: string): Promise<URL[]> {
  const hrefs = await page.locator("a[href]:not([download]):visible").evaluateAll((anchors, privacyMask) =>
    anchors.flatMap((anchor) => anchor instanceof HTMLAnchorElement && !anchor.closest(privacyMask) && !anchor.querySelector(privacyMask) ? [anchor.href] : []), mask);
  const links = new Map<string, URL>();
  const currentHref = documentUrl(current).href;
  for (const href of hrefs) {
    const url = URL.parse(href);
    if (!url || !["http:", "https:"].includes(url.protocol) ||
        url.origin !== origin || url.username || url.password) continue;

    if (documentUrl(url).href !== currentHref) links.set(url.href, url);
  }
  return [...links.values()];
}

/** 격리된 브라우저 컨텍스트로 화면을 열고 캡처한다. 링크는 실행 없이 DOM에서 읽는다. */
export async function capturePage(browser: Browser, startUrl: URL, projectPath: string, network: NetworkSettings,
  viewport: Viewport, readiness: ReadinessSettings, actions: ReplayAction[] = [], deadline = Infinity,
  environment: { storageState?: CaptureStorage; mask?: string[]; navigationSelector?: string; matchesRoute?: (url: URL) => boolean;
    previewModule?: string; appDirectory?: string } = {}, entry?: EntryExpectation,
  data?: DataExpectation) {
  const timeout = (cap: number) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("maxDurationMs reached.");
    return Math.min(cap, remaining);
  };
  const context = await browser.newContext({ viewport, serviceWorkers: "block", acceptDownloads: false, storageState: environment.storageState })
    .catch((error: unknown) => { throw environment.storageState ? new Error("Could not restore the Playwright test storage state.") : error; });
  let prepareClose: (() => void) | undefined;
  try {
    await restoreSessionStorage(context, environment.storageState);
    const page = await context.newPage();
    const mask = [sensitiveInputs, ...(environment.mask ?? [])].join(",");
    const screenshotMask = [page.locator(mask)];
    const errors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (error) => errors.push(environment.storageState ? "The page raised a JavaScript error with the test session." : error.message));
    if (environment.previewModule) page.on("console", (message) => {
      if (message.type() === "error" && consoleErrors.length < 12) consoleErrors.push(message.text().slice(0, 420));
    });
    const policy = await restrictCaptureRequests(context, page, startUrl, projectPath, network, environment.previewModule, environment.appDirectory);
    prepareClose = policy.prepareClose;
    const screenRule = () => readiness.screens.find((rule) => rule.path === new URL(page.url()).pathname);
    if (data && data.variant !== "populated") readiness = { ...readiness, screens: readiness.screens.map((rule) =>
      rule.path === startUrl.pathname ? { path: rule.path, authGate: rule.authGate, maxWaitMs: rule.maxWaitMs, failOnBlockedData: false } : rule) };
    let stepNumber = 0;
    const required = () => [
      ...policy.missingOperations(screenRule()?.requiredGraphql ?? []).map((operation) => "Required GraphQL read unavailable: " + operation),
      ...(data ? [...data.operations, ...(data.detailStep && stepNumber >= data.detailStep ? data.detailOperations : [])]
        .filter((operation) => !policy.sawGenerated(operation, data.variant))
        .map((operation) => "Generated fixture was not exercised as planned: " + operation) : []),
    ];
    const redirects: { from: string; to: string; status: number }[] = [];
    try {
      let address = startUrl;
      let response;
      for (;;) {
        response = await page.goto(address.href, { waitUntil: "load", timeout: timeout(pageTimeout) });
        const redirect = policy.takeRedirect();
        if (!redirect) break;
        if (redirects.length >= 5 || address.href === redirect.url.href || redirects.some(({ from }) => from === redirect.url.href)) {
          throw new Error("Same-origin redirect limit reached.");
        }
        redirects.push({ from: address.href, to: redirect.url.href, status: redirect.status });
        address = redirect.url;
      }
      if (!response?.ok()) throw new Error(`HTTP ${response?.status() ?? "response unavailable"}`);
      const contentType = response.headers()["content-type"]?.split(";")[0].trim().toLowerCase();
      if (contentType !== "text/html" && contentType !== "application/xhtml+xml") {
        throw new Error(`Expected an HTML screen, received ${contentType ?? "no Content-Type"}.`);
      }
      const requiredDeadline = Date.now() + timeout(1500);
      while (policy.requiredPending() && Date.now() < requiredDeadline) {
        await page.waitForTimeout(25);
      }
      let ready = await waitForReadiness(page, readiness, errors, deadline, entry, required, data?.variant === "loading");
      let lastActionElementId: string | undefined;
      let dataRead = false;
      let missingFollowUp: string[] = [];
      for (const action of actions) {
        stepNumber++;
        if (ready.status !== "ready") throw new Error("The previous screen was not ready for an action.");
        if ("selector" in action) {
          const target = page.locator(action.selector).filter({ visible: true });
          if (action.previewInput) {
            if (!environment.previewModule) throw new Error("Input is only supported in a component preview.");
            const { kind, value } = action.previewInput;
            const compatible = await target.evaluate((element, kind) => kind === "select" ? element.matches("select:not(:disabled)") :
              element.matches('textarea:not(:disabled):not([readonly]),input:not(:disabled):not([readonly]):is(:not([type]),[type=text],[type=search],[type=number],[type=date],[type=time],[type=tel],[type=url])'), kind, { timeout: timeout(2000) });
            if (!compatible) throw new Error("The preview step does not target a supported input.");
            if (kind === "select") await target.selectOption({ value }, { timeout: timeout(2000) });
            else await target.fill(value, { timeout: timeout(2000) });
            ready = await waitForReadiness(page, readiness, errors, deadline, action.expect, required);
            continue;
          }
          // 시나리오에도 등록된 읽기만 허용한다. 폼 제출과 외부 문서 접근은 차단한다.
          const index = await target.evaluate((element, { selector, preview }) => {
            const control = preview ? element.closest(selector) : element;
            if (!control) return -1;
            const formButton = preview && control.matches('button[type="button"]:not([form])');
            if (control.closest("[inert],a[download],a[target]:not([target=_self])") || !formButton && control.closest("form") ||
                control.matches("input[type=submit],button[form]")) return -1;
            return Array.from(document.querySelectorAll(selector)).indexOf(control);
          }, { selector: elementSelector, preview: Boolean(environment.previewModule) }, { timeout: timeout(2000) });
          if (index < 0) throw new Error("A scenario step must target a supported control outside a form.");
          const previous = environment.previewModule ? await stateFingerprint(page) : undefined;
          const expectedUrl = action.expect.url ? new URL(action.expect.url, startUrl) : undefined;
          if (expectedUrl && expectedUrl.origin !== startUrl.origin) throw new Error("Scenario navigation must stay on the test server.");
          if (expectedUrl) policy.expectDocument(expectedUrl);
          // 카드의 클릭에 중첩 버튼이 대신 반응하지 않도록 실제 선택한 컨트롤의 클릭 지점을 확인한다.
          const control = environment.previewModule ? page.locator(elementSelector).nth(index) : target;
          await control.scrollIntoViewIfNeeded({ timeout: timeout(2000) });
          const position = await unobstructedPosition(control, timeout(1500));
          if (!position) throw new Error("The scenario control is covered or would click a different control.");
          await control.click({ position, timeout: timeout(2000) });
          if (expectedUrl) await page.waitForURL(expectedUrl.href, { timeout: timeout(4000) });
          lastActionElementId = "element-" + (index + 1);
          ready = await waitForReadiness(page, readiness, errors, deadline, action.expect, () => [
            ...required(), ...policy.missingOperations(action.requiredOperations ?? []).map((name) => "Planned read unavailable: " + name),
          ], false, previous);
          continue;
        }
        if (action.before && await stateFingerprint(page) !== action.before) {
          throw new Error("The action's starting state could not be reproduced.");
        }
        const replay = (await captureElements(page, mask)).find((element) => element.id === action.id);
        if (action.dataAction) {
          if (replay?.token !== action.token || !replay.dataControl || replay.branch !== action.branch) {
            throw new Error("The rendered data control did not match the source-backed action.");
          }
          const target = page.locator(elementSelector).nth(Number(action.id.slice("element-".length)) - 1);
          const position = await unobstructedPosition(target, timeout(1500));
          if (!position) throw new Error("The source-backed control is covered or would click a different control.");
          const before = new URL(page.url());
          policy.followMockData();
          await target.click({ position, timeout: timeout(2000) });
          if (action.dataAction === "route") {
            await page.waitForURL((address) => address.origin === startUrl.origin && address.href !== before.href &&
              Boolean(environment.matchesRoute?.(address)) && (!action.expectedUrl || address.href === action.expectedUrl), { timeout: timeout(2500) });
          }
          const followUp = () => {
            const observation = policy.followUpReads();
            return [...required(), ...(observation.pending ? ["A follow-up fixture is pending."] : []),
              ...observation.blocked.map(({ url, operation, reason }) => `${operation ?? new URL(url).pathname}: ${reason}`),
              ...observation.failed.map(({ url, operation, outcome }) => `${operation ?? new URL(url).pathname}: ${outcome}`)];
          };
          ready = await waitForReadiness(page, readiness, errors, deadline, undefined, followUp, false,
            action.dataAction === "state" ? action.before : undefined);
          const after = new URL(page.url());
          if (after.origin !== before.origin || action.dataAction === "state" && after.href !== before.href) {
            throw new Error("The action left its source-confirmed destination.");
          }
          lastActionElementId = action.id;
          const observed = policy.followUpReads();
          dataRead = observed.completed;
          missingFollowUp = observed.blocked.filter(({ method, operation, reason }) => method === "GET" ||
            method === "POST" && operation && /not registered|matches the request variables|No GraphQL test read rule/.test(reason))
            .map(({ url, operation }) => operation ?? new URL(url).pathname);
          continue;
        }
        policy.lockData();
        if (replay?.token !== action.token || replay.blocked || !replay.nativeButton || (!replay.candidate && !action.expectedUrl)) {
          throw new Error("The action could not be reproduced safely.");
        }
        const target = page.locator(elementSelector).nth(Number(action.id.slice("element-".length)) - 1);
        if (await target.getAttribute(sourceAttribute) !== action.token) throw new Error("The action element changed.");
        const originalScroll = replay.offscreen ? await page.evaluate(() => [scrollX, scrollY] as const) : undefined;
        if (originalScroll) {
          await target.scrollIntoViewIfNeeded({ timeout: timeout(2000) });
          const revealed = (await captureElements(page, mask)).find((element) => element.id === action.id);
          if (revealed?.token !== action.token || revealed.offscreen || revealed.blocked ||
              (action.before && await stateFingerprint(page) !== action.before)) {
            throw new Error("Bounded scrolling changed the action or revealed additional content.");
          }
        }
        await target.click({ timeout: timeout(2000) });
        if (action.expectedUrl) await page.waitForURL(action.expectedUrl, { timeout: timeout(2000) });
        if (originalScroll && !action.expectedUrl) {
          await page.evaluate(([left, top]) => window.scrollTo({ left, top, behavior: "instant" }), originalScroll);
        }
        ready = await waitForReadiness(page, readiness, errors, deadline, undefined, required);
      }
      const auth = await authSurface(page, screenRule()?.authGate);
      const redirectedToLogin = new URL(page.url()).pathname !== startUrl.pathname && auth.login;
      const networkStatus = policy.snapshot();
      const authError = networkStatus.responses?.some(({ source, outcome }) => source === "test-api" && outcome === "auth-error");
      const access = auth.gate || redirectedToLogin || authError ? "login-required" as const : undefined;
      if (environment.storageState) {
        const storage = environment.storageState;
        const sensitive = /token|secret|cookie|password|api.?key|authorization/i;
        const credentials = [...storage.cookies.map(({ value }) => value),
          ...storage.origins.flatMap(({ localStorage }) => localStorage.filter(({ name }) => sensitive.test(name)).map(({ value }) => value)),
          ...Object.values(storage.sessionStorage ?? {}).flatMap((items) => Object.entries(items)
            .filter(([name]) => sensitive.test(name)).map(([, value]) => value)),
        ].filter((value) => value.length >= 8 && value.length <= 8_192).slice(0, 128);
        await page.evaluate((credentials) => {
          const privateText = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+\d{1,3}[- .]?)?(?:\d{2,4}[- .]){2}\d{3,4}|\beyJ[A-Za-z\d_-]+\.[A-Za-z\d_-]+\.[A-Za-z\d_-]+/i;
          for (const element of document.querySelectorAll("body *")) {
            const text = [...element.childNodes].flatMap((node) => node.nodeType === Node.TEXT_NODE ? [node.textContent ?? ""] : []);
            const attributes = ["aria-label", "title", "alt", "href", "value"].map((name) => element.getAttribute(name) ?? "");
            if ([...text, ...attributes].some((value) => privateText.test(value) || credentials.some((credential) => value.includes(credential)))) {
              element.setAttribute("data-storyboard-private", "");
            }
          }
        }, credentials);
      }
      const image = await page.screenshot({ type: "png", mask: screenshotMask, maskColor: "#d8d8e2", timeout: timeout(pageTimeout) });
      const capturedAt = new Date().toISOString();
      const url = new URL(page.url());
      const title = environment.storageState ? url.pathname : (await page.title()).trim();
      const heading = await page.evaluate((privacyMask) => {
        const visible = (element: Element) => element.getClientRects().length && getComputedStyle(element).visibility === "visible";
        const dialog = [...document.querySelectorAll('dialog[open],[role=dialog]')].filter(visible).at(-1);
        const candidates = dialog?.querySelectorAll('h1,h2,h3,[role=heading]') ?? document.querySelectorAll('main h1,h1,[role=heading][aria-level="1"]');
        return [...candidates].find((element) => visible(element) && !element.closest(privacyMask) && !element.querySelector(privacyMask))
          ?.textContent?.trim().replace(/\s+/g, " ").slice(0, 160) || undefined;
      }, mask);
      const links = await internalLinks(page, startUrl.origin, url, mask);
      const navigation = await captureNavigation(page, startUrl.origin, elementSelector, mask, environment.navigationSelector);
      const navigationIds = new Set(navigation.links.map(({ elementId }) => elementId));
      const elements = (await captureElements(page, mask)).map((element) => navigationIds.has(element.id) ?
        { ...element, navigation: "primary" as const } : element);
      const fingerprint = await stateFingerprint(page);
      const longPage = await page.evaluate(() => document.documentElement.scrollHeight > innerHeight);
      const fullImage = longPage ? await page.screenshot({ type: "png", fullPage: true, scale: "css", mask: screenshotMask,
        maskColor: "#d8d8e2", timeout: timeout(pageTimeout) }) : undefined;
      const missingData = networkStatus.missingRequired.map((address) => "Required test read unavailable: " + new URL(address).pathname);
      const checkData = screenRule()?.failOnBlockedData ?? !policy.hasCompletedRead();
      const blockedReads = checkData ? networkStatus.blocked.filter(({ url: address }) => new URL(address).origin === url.origin)
        .map(({ url: address, method, operation, reason }) => `${method} ${new URL(address).pathname}${operation ? " · " + operation : ""}: ${reason}`) : [];
      const latestResponses = new Map(networkStatus.responses?.map((item) =>
        [JSON.stringify([item.method, item.url, item.operation]), item] as const));
      const failedReads = [...latestResponses.values()].filter(({ operation, source, outcome }) =>
        outcome !== "ok" && !(data?.variant === "error" && source === "generated-mock") &&
        (checkData || outcome === "auth-error" || operation && screenRule()?.requiredGraphql?.includes(operation)))
        .map(({ url: address, method, operation, status, outcome }) =>
          `${method} ${new URL(address).pathname}${operation ? " · " + operation : ""}: HTTP ${status} (${outcome}).`);
      const authReason = access && environment.storageState ? ["The imported test session did not pass the login gate."] : [];
      const renderErrors = policy.renderErrors();
      const failures = [...renderErrors, ...missingData, ...required(), ...blockedReads, ...failedReads, ...authReason];
      if (failures.length) {
        ready = { ...ready, status: renderErrors.length || ready.status === "render-failed" ? "render-failed" : "condition-unmet",
          reasons: [...new Set([...ready.reasons, ...failures])] };
      }
      return { ok: true, url, requested: startUrl, title, heading, access, image, fullImage, links, navigation, elements, fingerprint, capturedAt,
        readiness: ready, redirects, lastActionElementId, dataRead, missingFollowUp,
        partialCollection: await partialCollection(page), network: networkStatus, consoleErrors } as const;
    } catch (error) {
      const reason = policy.getDocumentError() ?? error;
      const message = reason instanceof Error ? reason.message : String(reason);
      const code = /^HTTP (401|403)$/.test(message) ? "auth-required" :
        /ECONNREFUSED|ERR_CONNECTION_REFUSED/i.test(message) ? "connection-refused" :
        /^HTTP \d{3}/.test(message) ? "http-error" : "navigation-failed";
      // 선택자가 실패해도 현재 프리뷰의 실제 컨트롤을 다음 계획에 전달할 수 있다.
      const elements = environment.previewModule && URL.parse(page.url())?.origin === startUrl.origin && Date.now() < deadline
        ? await captureElements(page, mask).catch(() => undefined) : undefined;
      const detail = environment.storageState && code === "navigation-failed" ? "Navigation or a screen condition failed during the test session." : message;
      return { ok: false, code, error: new Error(`Could not capture ${startUrl.origin + startUrl.pathname}: ${detail}`),
        network: policy.snapshot(), consoleErrors, elements } as const;
    }
  } finally {
    prepareClose?.();
    await context.close();
  }
}
