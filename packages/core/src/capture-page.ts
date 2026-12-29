import { privateAddress } from "./observation.js";
import { createHash } from "node:crypto";
import { documentUrl, matchesEntry, routeLocation } from "./router-location.js";
import type { Browser, Page, Request } from "playwright";
import { syntheticImage } from "./synthetic-image.js";
import type { CaptureStorage } from "./capture-session.js";
import { restoreSessionStorage } from "./capture-session.js";
import { authSurface } from "./auth-surface.js";
import { activeControl, withActiveSurface } from "./active-surface.js";
import { captureNavigation } from "./capture-navigation.js";
import { restrictCaptureRequests, type CollectionRead } from "./request-policy.js";
import { captureElements, elementSelector, partialCollection, revealControl, unobstructedPosition } from "./capture-elements.js";
import { sourceAttribute } from "./source-id.js";
import { stateFingerprint } from "./state-fingerprint.js";
import type { AnalysisRun, CaptureScenario, CaptureReadiness, NetworkSettings, ScreenNetwork, Viewport, VisualReadiness } from "./result.js";
import { fixtureVisualKey } from "./image-policy.js";
import { inspectVisualResources } from "./visual-readiness.js";
import { observeComponents } from "./rendered-components.js";
import { captureScrollRegions } from "./capture-scroll.js";
import { anyVisible, screenRuleFor, waitForReadiness, type PageReadiness } from "./readiness.js";
import type { CaptureMeasurement } from "./capture-metrics.js";

export { documentUrl } from "./router-location.js";

const pageTimeout = 15_000;
// 인증 세션의 브라우저 오류 원문에는 입력값이 포함될 수 있어 수집기에서 만든 고정 문구만 허용한다.
const sessionDiagnostics = new Set([
  "The scenario's starting state could not be reproduced.",
  "The source screen requires a different session or role.",
  "The selected link is not a reachable primary tab.",
  "The primary menu did not activate the expected tab.",
  "The scenario control is covered or would click a different control.",
  "The previous screen was not ready for an action.",
  "The action left its verified screen.",
]);
const sensitiveInputs = 'input[type="password"],input[type="email"],input[autocomplete="username"],a[href^="mailto:"],a[href^="tel:"],[data-storyboard-private]';
export type BrowserAction = { probe?: "link" | "widget"; id: string; token: string; expectedUrl?: string; before?: string; beforeUrl?: string; dataAction?: "route" | "state"; branch?: string; inputAction?: "image" | "search" };
type ScenarioStep = CaptureScenario["steps"][number] & {
  previewInput?: { kind: "fill" | "select"; value: string };
  recoveredEntry?: boolean;
  sourceFrame?: { url: string; fingerprint: string };
};
export type ReplayAction = BrowserAction | ScenarioStep;
export type EntryExpectation = Pick<ScenarioStep["expect"], "visible" | "hidden" | "text">;
type Variant = NonNullable<NonNullable<AnalysisRun["discovery"]>["dataProfiles"]>[number]["variant"];
export type DataExpectation = { variant: Variant; operations: string[]; detailOperations: string[]; detailStep?: number;
  missingImages?: number; collection?: CollectionRead };
export type CapturedPage = Awaited<ReturnType<typeof observeComponents>> & {
  dataFailure?: boolean; actionFailure?: boolean;
  ok: true; url: URL; requested: URL; title: string; heading?: string; overlay?: string; access?: "login-required" | "role-required";
  image: Buffer; fullImage?: Buffer; scrollRegions?: number; scrollCaptureIssue?: "limit" | "unstable" | "unsupported";
  links: URL[]; navigation: Awaited<ReturnType<typeof captureNavigation>>;
  elements: Awaited<ReturnType<typeof captureElements>>; fingerprint: string; capturedAt: string;
  readiness: CaptureReadiness; redirects: { from: string; to: string; status: number }[];
  execution?: {entered:boolean; callee?:string};
  lastActionElementId?: string; clickedControl?: { index: number; name: string; token?: string; maskedParentToken?: string };
  privateDestination?: boolean; dataRead: boolean; missingFollowUp: string[];
  partialCollection: Awaited<ReturnType<typeof partialCollection>>; network: ScreenNetwork; visual: VisualReadiness; consoleErrors: string[];
};
export type CaptureStep = (visit: CapturedPage, index: number) => Promise<boolean>;

/** 초기 쓰기가 차단돼도 독립적인 본문과 조작 대상이 준비된 경우에만 화면을 사용한다. */
type DialogWitness = { fingerprint: string; overlay: string; heading: string; blocked: ScreenNetwork["blocked"] };

async function startupContent(page: Page, mask: string, witness?: DialogWitness) {
  const prior = witness && await stateFingerprint(page) === witness.fingerprint ?
    { overlay: witness.overlay, heading: witness.heading, attribute: sourceAttribute } : undefined;
  return withActiveSurface(page, surface => surface.evaluate(({ visible, dialog }, {mask, prior}) => {
    const shown = (css: string) => [...document.querySelectorAll(css)].some(element =>
      visible(element) && !element.closest(mask) && !element.closest('nav,[role=navigation],[role=banner],:disabled,[aria-disabled=true i],[inert],form,button[type=submit i]'));
    const alert = [...document.querySelectorAll('[role=alert],[role=alertdialog],[aria-invalid=true]')].some(visible);
    // 클릭으로 이미 확인한 대화상자와 DOM 지문, JSX 및 접근성 이름이 모두 같아야 한다.
    const sameDialog = prior && dialog && visible(dialog) && !dialog.closest(mask) && !dialog.querySelector(mask) &&
      dialog.getAttribute(prior.attribute) === prior.overlay && dialog.getAttribute("aria-label") === prior.heading;
    const usable = (shown('h1,h2,[role=heading]') || !!sameDialog) &&
      shown('button:enabled,a[href],[role=button],[role=tab]');
    return { alert, usable };
  }, {mask, prior}));
}

/** 같은 URL의 자동 보완 경로는 클릭 후 새로 보여야 할 요소나 문구가 하나 이상 남아 있어야 한다. */
async function hasPendingDestination(page: Page, expect: EntryExpectation) {
  for (const selector of expect.visible ?? []) {
    if (/[#.\[]/.test(selector) && !await anyVisible(page.locator(selector))) return true;
  }
  for (const text of expect.text ?? []) {
    if (text.trim() && !await anyVisible(page.getByText(text, { exact: true }))) return true;
  }
  return false;
}

async function internalLinks(page: Page, origin: string, current: URL, mask: string, inventory: AnalysisRun["routeInventory"]): Promise<URL[]> {
  const hrefs = await withActiveSurface(page, surface => page.locator("a[href]:not([download]):visible").evaluateAll((anchors, { mask, scope }) =>
    anchors.flatMap((anchor) => anchor instanceof HTMLAnchorElement && scope.visible(anchor) &&
      !anchor.closest(mask) && !anchor.querySelector(mask) ? [anchor.href] : []), { mask, scope: surface }));
  const links = new Map<string, URL>();
  const currentHref = documentUrl(current, inventory).href;
  for (const href of hrefs) {
    const url = URL.parse(href);
    if (!url || !["http:", "https:"].includes(url.protocol) ||
        url.origin !== origin || url.username || url.password) continue;

    if (url.hash && routeLocation(url, inventory) === url && url.pathname === current.pathname && url.search === current.search) continue;
    if (documentUrl(url, inventory).href !== currentHref) links.set(url.href, url);
  }
  return [...links.values()];
}

/** 격리된 브라우저 컨텍스트로 화면을 열고 캡처한다. 링크는 실행 없이 DOM에서 읽는다. */
export function assertIsolated(url: URL, network: NetworkSettings) {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password ||
      !["http:", "https:"].includes(url.protocol) || network.allowReads.length ||
      network.allowGraphqlReads.length || network.imageOrigins.length) {
    throw new Error("isolatedExploration requires a loopback server and mock-only requests.");
  }
}

/** 같은 탭을 이어 쓸 때만 메모리에서 비교한다. 쿠키와 스토리지 원문·지문은 결과에 남기지 않는다. */
async function continuationStamp(page: Page, deadline: number) {
  const remaining = Math.min(350, deadline - Date.now());
  if (remaining <= 0) return;
  let timer: number | undefined;
  try {
    return await Promise.race([readStamp(page), new Promise<undefined>(resolve => {
      timer = setTimeout(resolve, remaining);
    })]);
  } finally { clearTimeout(timer); }
}

async function readStamp(page: Page) {
  try {
    const web = await page.evaluate(async () => {
      // 데이터베이스나 다른 프레임의 변경은 DOM만으로 확인할 수 없어 복원하지 않는다.
      if (window.frames.length || (await indexedDB.databases()).length) return;
      return JSON.stringify([location.href, history.length, history.state,
        Object.entries(localStorage).sort(), Object.entries(sessionStorage).sort()]);
    });
    if (!web) return;
    return createHash("sha256").update(web).update(JSON.stringify(await page.context().cookies())).digest("hex");
  } catch { return; }
}

/** 일반 호출은 한 번만 실행하고 컨텍스트를 즉시 정리한다. */
export async function capturePage(...args: Parameters<typeof captureTrail>) {
  args[8] = { ...args[8], singleVisit: true };
  const trail = captureTrail(...args);
  const result = await trail.next();
  if (!result.done) await trail.next(undefined);
  return result.value;
}

/** 검증된 경로의 다음 클릭 하나만 같은 컨텍스트에서 이어간다. 분기 복제나 디스크 세션 저장은 하지 않는다. */
export async function* captureTrail(browser: Browser, startUrl: URL, projectPath: string, network: NetworkSettings,
  viewport: Viewport, readiness: PageReadiness, actions: ReplayAction[] = [], deadline = Infinity,
  environment: { witness?: DialogWitness; hybrid?: boolean; singleVisit?: boolean; isolatedExploration?: boolean; storageState?: CaptureStorage; mask?: string[]; navigationSelector?: string; matchesRoute?: (url: URL, concrete?: boolean) => boolean;
    previewModule?: string; appDirectory?: string; metrics?: CaptureMeasurement } = {}, entry?: EntryExpectation,
  data?: DataExpectation, onStep?: CaptureStep, expectedInitial?: string) {
  if (environment.isolatedExploration) assertIsolated(startUrl, network);
  const locationOf = (url: URL) => routeLocation(url, readiness.routeInventory);
  const atDestination = (expected: URL, actual: URL) => locationOf(expected) === expected ?
    expected.href === actual.href : matchesEntry(expected, actual);
  const timeout = (cap: number) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("maxDurationMs reached.");
    return Math.min(cap, remaining);
  };
  const metrics = environment.metrics;
  const measure = <T>(stage: string, task: () => Promise<T>) => metrics?.measure(stage, task) ?? task();
  const waitReady = (...args: Parameters<typeof waitForReadiness>) => measure("readiness", async () => {
    const result = await waitForReadiness(...args);
    if (result.status !== "ready") metrics?.failure("readiness", result.timedOut);
    return result;
  });
  const context = await measure("context", () => browser.newContext({ viewport, serviceWorkers: "block", acceptDownloads: false, storageState: environment.storageState }))
    .catch((error: unknown) => { throw environment.storageState ? new Error("Could not restore the Playwright test storage state.") : error; });
  let prepareClose: (() => void) | undefined;
  try {
    await measure("sessionRestore", () => restoreSessionStorage(context, environment.storageState));
    const page = await measure("page", () => context.newPage());
    const mask = [sensitiveInputs, ...(environment.mask ?? [])].join(",");
    const screenshotMask = [page.locator(mask)];
    const errors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (error) => errors.push(environment.storageState ? "The page raised a JavaScript error with the test session." : error.message));
    if (environment.previewModule) page.on("console", (message) => {
      if (message.type() === "error" && consoleErrors.length < 12) consoleErrors.push(message.text().slice(0, 420));
    });
    const policy = await measure("networkSetup", () => restrictCaptureRequests(context, page, startUrl, projectPath,
      network, environment.previewModule, environment.appDirectory, metrics, data?.collection));
    prepareClose = policy.prepareClose;
    const screenRule = () => screenRuleFor(readiness, new URL(page.url()));
    // 직접 설정한 목록 비교는 두 상태 모두 공통 화면 조건과 필수 조회를 통과해야 한다.
    if (data && (data.variant === "loading" || data.variant === "error" || !data.collection && data.variant !== "populated")) {
      const initial = screenRuleFor(readiness, startUrl);
      const remaining = initial?.requiredGraphql?.filter(name => !data.operations.includes(name));
      readiness = { ...readiness, screens: readiness.screens.map((rule) =>
        rule === initial ? { path: rule.path, authGate: rule.authGate, roleGate: rule.roleGate, maxWaitMs: rule.maxWaitMs,
          requiredGraphql: data.collection ? remaining : undefined, failOnBlockedData: data.collection ? rule.failOnBlockedData : false } : rule) };
    }
    let stepNumber = 0;
    let interacting = false;
    const required = () => [
      ...(policy.requiredPending() ? ["Waiting for required test reads."] : []),
      ...policy.missingOperations(screenRule()?.requiredGraphql ?? []).map((operation) => "Required GraphQL read unavailable: " + operation),
      ...(data ? [...data.operations, ...(data.detailStep && stepNumber >= data.detailStep ? data.detailOperations : [])]
        .filter((operation) => !policy.sawGenerated(operation, data.variant))
        .map((operation) => "Generated fixture was not exercised as planned: " + operation) : []),
    ];
    const redirects: { from: string; to: string; status: number }[] = [];
    try {
      let address = startUrl;
      // Vite의 동적 import는 문서 load 후에도 이어진다. 첫 본문에 필요한 로컬 스크립트만 추적한다.
      const navigationEnd = Date.now() + timeout(pageTimeout);
      const scripts = new Set<Request>();
      const issued = (request: Request) => {
        if (request.resourceType() === "script" && URL.parse(request.url())?.origin === startUrl.origin)
          scripts.add(request);
      };
      const settled = (request: Request) => { scripts.delete(request); };
      page.on("request", issued).on("requestfinished", settled).on("requestfailed", settled);
      let response;
      for (;;) {
        response = await measure("navigation", () => page.goto(address.href, { waitUntil: "load", timeout: timeout(pageTimeout) }));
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
      const loadingScripts = () => Date.now() < navigationEnd && scripts.size > 0 && !policy.renderErrors().length;
      let ready = await waitReady(page, { ...readiness, loadingScripts }, errors, deadline, entry, required, data?.variant === "loading");
      page.off("request", issued).off("requestfinished", settled).off("requestfailed", settled);
      // 준비 단계에서 동일하게 차단된 백그라운드 쓰기만 비교한다. 요청 허용이나 응답 위조는 하지 않는다.
      function dialogWitness() {
        const previous = environment.witness;
        if (!environment.hybrid || !environment.isolatedExploration || !previous || page.url() !== startUrl.href) return;
        const blocks = policy.snapshot().blocked.filter(policy.isStartupMutation);
        return blocks.length && blocks.every(b => b.operation && previous.blocked.some(p =>
          p.operation === b.operation && p.method === b.method && p.url === b.url && p.reason === b.reason)) ? previous : undefined;
      }
      let startup = ready.status === "ready" &&
        policy.snapshot().blocked.some(policy.isStartupMutation) ? await startupContent(page, mask, dialogWitness()) : undefined;
      let execution: CapturedPage["execution"];
      // 전파 중 기록된 마지막 클릭만 읽는다. 페이지 전환으로 계측이 사라져도 결과를 추정하지 않는다.
      async function observedClick(token:string, perform:()=>Promise<void>, click:(task:()=>Promise<void>)=>Promise<void>) {
        if (!environment.hybrid) return click(perform);
        const armed = await page.evaluate(token => {
          const hook = (window as Window & {__sbRuntime?:{arm:(t:string)=>void}}).__sbRuntime;
          if (!hook) return false;
          hook.arm(token);
          return true;
        },token).catch(()=>false);
        await click(perform);
        if (armed) execution = await page.evaluate(()=>{
          const report = (window as Window & {__sbRuntime?:{read:()=>{entered:boolean;callee?:string}}}).__sbRuntime?.read();
          if (typeof report?.entered !== "boolean") return;
          return {entered:report.entered,callee:report.entered && typeof report.callee==="string" &&
            report.callee.length<=8192 ? report.callee : undefined};
        }).catch(()=>undefined);
      }
      let lastActionElementId: string | undefined;
      let clickedControl: CapturedPage["clickedControl"];
      let destination: URL | undefined;
      let widgetUrl: string | undefined;
      let expectedMocks: ScenarioStep["expect"]["mockQuery"];
      const mismatchedMocks = () => (expectedMocks ?? []).filter(({ operation, variable, param }) =>
        !policy.matchesMockQuery(operation, variable, locationOf(new URL(page.url())).searchParams, param))
        .map(({ operation }) => "The selected fixture did not match the destination: " + operation);
      let dataRead = false;
      let missingFollowUp: string[] = [];
      async function snapshot(): Promise<CapturedPage> {
        // 메뉴의 정적 조건만으로 접근 거부를 단정하지 않는다. 활성 화면에서 실제 제한 안내를 확인한다.
        async function currentAccess() {
          const auth = await authSurface(page, screenRule()?.authGate);
          const redirectedToLogin = locationOf(new URL(page.url())).pathname !== locationOf(startUrl).pathname && auth.login;
          const roleGate = screenRule()?.roleGate;
          const authError = policy.snapshot().responses?.some(({ source, outcome }) => source === "test-api" && outcome === "auth-error");
          return auth.gate || redirectedToLogin ? "login-required" as const :
            roleGate && await anyVisible(page.locator(roleGate)) ? "role-required" as const :
            authError ? "login-required" as const : undefined;
        }
        let access = await currentAccess();
        let credentials: string[] = [];
        if (environment.storageState) {
          const storage = environment.storageState;
          const sensitive = /token|secret|cookie|password|api.?key|authorization/i;
          credentials = [...storage.cookies.map(({ value }) => value),
            ...storage.origins.flatMap(({ localStorage }) => localStorage.filter(({ name }) => sensitive.test(name)).map(({ value }) => value)),
            ...Object.values(storage.sessionStorage ?? {}).flatMap((items) => Object.entries(items)
              .filter(([name]) => sensitive.test(name)).map(([, value]) => value)),
          ].filter((value) => value.length >= 8 && value.length <= 8_192).slice(0, 128);
        }
        // 스크롤로 새로 나타난 항목도 각 이미지와 같은 시점에 다시 가린다.
        async function redactSession() {
          if (!environment.storageState) return;
          await page.evaluate((credentials) => {
            const privateText = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+\d{1,3}[- .]?)?(?:\d{2,4}[- .]){2}\d{3,4}|\beyJ[A-Za-z\d_-]+\.[A-Za-z\d_-]+\.[A-Za-z\d_-]+/i;
            for (const element of document.querySelectorAll("body *")) {
              const text = [...element.childNodes].flatMap((node) => node.nodeType === Node.TEXT_NODE ? [node.textContent ?? ""] : []);
              const attributes = ["aria-label", "title", "alt", "href", "value"].map((name) => element.getAttribute(name) ?? "");
              if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) attributes.push(element.value);
              if ([...text, ...attributes].some((value) => privateText.test(value) || credentials.some((credential) => value.includes(credential)))) {
                if (!element.hasAttribute("data-storyboard-private")) element.setAttribute("data-storyboard-private", "");
              }
            }
          }, credentials);
        }
        const visual = await measure("visualReadiness",()=>inspectVisualResources(page,policy.imageRecords,deadline));
        if(data?.variant==="populated"&&data.missingImages){
          visual.status="partial";visual.retry=true;
          visual.resources.push({origin:"document",key:"mock-image-missing",type:"image",source:"generated-mock",status:"missing",
            reason:data.missingImages+" source-backed mock images could not be supplemented without changing the contract.",visible:true});
        }
        visual.fixtureRevision=fixtureVisualKey([...network.graphqlMocks,...network.mocks].filter(x=>x.generated));
        await redactSession();
        const image = await measure("screenshot", () => page.screenshot({ type: "png", mask: screenshotMask, maskColor: "#d8d8e2", timeout: timeout(pageTimeout) }));
        const capturedAt = new Date().toISOString();
        const url = new URL(page.url());
        const title = environment.storageState ? locationOf(url).pathname : (await page.title()).trim();
        const { heading, overlay } = await withActiveSurface(page, surface => surface.evaluate(({ visible, dialog }, privacyMask) => {
          const candidates = dialog?.querySelectorAll('h1,h2,h3,[role=heading]') ?? document.querySelectorAll('h1,[role=heading][aria-level="1"]');
          const readable = (element: Element) => visible(element) && !element.closest(privacyMask) && !element.querySelector(privacyMask);
          const title = [...candidates].find(readable);
          const active = dialog?.closest(privacyMask) ? undefined : dialog;
          // 마스킹된 제목이나 그 복사본을 접근성 이름으로 다시 노출하지 않는다.
          const publicDialog = active && readable(active) ? active : undefined;
          const labels = publicDialog?.getAttribute("aria-labelledby")?.split(/\s+/);
          const labelled = labels ? labels.map(id => document.getElementById(id))
            .flatMap(element => element && readable(element) ? [element.innerText] : []).join(" ")
            : publicDialog?.getAttribute("aria-label");
          const heading = ((title instanceof HTMLElement ? title.innerText : title?.textContent) ||
            labelled)?.trim().replace(/\s+/g, " ").slice(0, 160) || undefined;
          const overlay = active?.getAttribute("data-app-storyboard-source") ?? active?.getAttribute("role") ?? active?.localName;
          return { heading, overlay };
        }, mask));
        const links = await internalLinks(page, startUrl.origin, url, mask, readiness.routeInventory);
        const navigation = await captureNavigation(page, startUrl.origin, elementSelector, mask, environment.navigationSelector);
        const navigationIds = new Set(navigation.links.map(({ elementId }) => elementId));
        const elements = (await captureElements(page, mask)).map((element) => navigationIds.has(element.id) ?
          { ...element, navigation: "primary" as const } : element);
        const rendered = await measure("componentObservation", () => observeComponents(page, mask, credentials));
        const fingerprint = await stateFingerprint(page);
        const longPage = await page.evaluate(() => document.documentElement.scrollHeight > innerHeight);
        const scroll = await measure("scrollCapture", () =>
          captureScrollRegions(browser, page, image, elements, mask, fingerprint, deadline, longPage, redactSession));
        // 내부 스크롤 버튼은 실제 전체 캡처에서 위치까지 확인된 경우에만 자동 탐색을 허용한다.
        for (const element of elements) {
          if (element.offscreen && !element.fullBounds && !element.inputAction) {
            element.blocked ??= "The action is outside the measured scroll area.";
            element.dataControl = false;
          }
        }
        if (longPage) await redactSession();
        const fullImage = longPage ? await measure("screenshot", () => page.screenshot({ type: "png", fullPage: true, scale: "css", mask: screenshotMask,
          maskColor: "#d8d8e2", timeout: timeout(pageTimeout) })) : scroll.fullImage;
        // 안정화 직후의 빈 껍데기 대신 촬영한 본문을 확인한다. 클릭 이후의 화면으로 초기 오류를 덮지 않는다.
        if (!stepNumber && ready.status === "ready" && policy.snapshot().blocked.some(policy.isStartupMutation)) {
          const final = await startupContent(page, mask, dialogWitness());
          access ??= await currentAccess();
          startup = { alert: !!startup?.alert || final.alert,
            usable: final.usable && page.url() === url.href && fingerprint === await stateFingerprint(page) };
        }
        const networkStatus = policy.snapshot();
        const missingData = networkStatus.missingRequired.map((address) => "Required test read unavailable: " + new URL(address).pathname);
        const rule = screenRule();
        // 다른 조회의 성공은 이 화면의 데이터가 준비됐다는 증거가 아니다.
        // 지정된 필수 조회와 모의 데이터는 아래 required()와 missingData에서 별도로 검사한다.
        const specified = Boolean(rule?.requiredGraphql?.length || network.requiredReads.length || data?.operations.length);
        const checkData = rule?.failOnBlockedData ?? !specified;
        const blockedReads = networkStatus.blocked.filter(item => {
          if (policy.isInteractionWrite(item)) return true;
          if (item.resourceType === "image" || new URL(item.url).origin !== url.origin) return false;
          if (policy.isStartupMutation(item)) return !!access || !!startup?.alert || (checkData && (rule?.failOnBlockedData === true || !startup?.usable));
          if (rule?.failOnBlockedData !== undefined) return rule.failOnBlockedData;
          return checkData || item.approvedRead || item.method !== "GET" && !item.read;
        }).map(({ url: address, method, operation, reason }) => `${method} ${new URL(address).pathname}${operation ? " · " + operation : ""}: ${reason}`);
        const failedReads = policy.latestResponses().filter(({ operation, source, outcome }) =>
          outcome !== "ok" && !(data?.variant === "error" && source === "generated-mock" && operation && data.operations.includes(operation)) &&
          (rule?.failOnBlockedData !== false || outcome === "auth-error" || operation && rule.requiredGraphql?.includes(operation)))
          .map(({ url: address, method, operation, status, outcome }) =>
            `${method} ${new URL(address).pathname}${operation ? " · " + operation : ""}: HTTP ${status} (${outcome}).`);
        const authReason = access === "role-required" ? ["The app displayed a role restriction."] :
          access && environment.storageState ? ["The imported test session did not pass the login gate."] : [];
        const renderErrors = policy.renderErrors();
        const failures = [...renderErrors, ...missingData, ...required(), ...mismatchedMocks(), ...blockedReads, ...failedReads, ...authReason];
        const actionFailure = Boolean(destination && !atDestination(destination, url) ||
          widgetUrl && (widgetUrl !== url.href || page.url() !== widgetUrl));
        const dataFailure = Boolean(missingData.length || required().length || failedReads.length || mismatchedMocks().length);
        if (actionFailure) failures.push("The action left its verified screen.");
        if (failures.length) {
          ready = { ...ready, status: renderErrors.length || ready.status === "render-failed" ? "render-failed" : "condition-unmet",
            reasons: [...new Set([...ready.reasons, ...failures])] };
        }
        const privateDestination = privateAddress(url, credentials);
        return { ok: true, privateDestination, url, requested: startUrl, title, heading, overlay, access, image, ...scroll, fullImage, links, navigation, elements, fingerprint, capturedAt, ...rendered,
          dataFailure, actionFailure, readiness: ready, redirects, execution, lastActionElementId, clickedControl, dataRead, missingFollowUp,
          partialCollection: await partialCollection(page), network: networkStatus, visual, consoleErrors } as const;
      }
      if (expectedInitial && await stateFingerprint(page) !== expectedInitial) {
        throw new Error("The continuous replay's starting state could not be reproduced.");
      }
      for (;;) {
        const finishReplay = metrics?.begin("replay");
        try {
          for (const action of actions) {
            execution = undefined;
            interacting = false;
            policy.beginInteraction();
            stepNumber++;
            destination = undefined;
            widgetUrl = undefined;
            expectedMocks = undefined;
            clickedControl = undefined;
            const click = <T>(task: () => Promise<T>) => {
              if (!onStep && stepNumber < actions.length) metrics?.count("prefixClicks");
              interacting = true;
              return measure("click", task);
            };
            if (ready.status !== "ready") throw new Error("The previous screen was not ready for an action.");
            if ("selector" in action) {
              const target = await measure("selector", () => activeControl(page, action.selector, timeout(2000)));
              if (action.previewInput) {
                if (!environment.previewModule) throw new Error("Input is only supported in a component preview.");
                const { kind, value } = action.previewInput;
                const compatible = await target.evaluate((element, kind) => kind === "select" ? element.matches("select:not(:disabled)") :
                  element.matches('textarea:not(:disabled):not([readonly]),input:not(:disabled):not([readonly]):is(:not([type]),[type=text],[type=search],[type=number],[type=date],[type=time],[type=tel],[type=url])'), kind, { timeout: timeout(2000) });
                if (!compatible) throw new Error("The preview step does not target a supported input.");
                if (kind === "select") await click(() => target.selectOption({ value }, { timeout: timeout(2000) }));
                else await click(() => target.fill(value, { timeout: timeout(2000) }));
                ready = await waitReady(page, readiness, errors, deadline, action.expect, required);
                continue;
              }
              // 시나리오에도 등록된 읽기만 허용한다. 폼 제출과 외부 문서 접근은 차단한다.
              const index = await measure("selector", () => target.evaluate((element, { selector, preview }) => {
                const control = preview ? element.closest(selector) : element;
                if (!control) return -1;
                const formButton = preview && control.matches('button[type="button"]:not([form])');
                if (control.closest("[inert],a[download],a[target]:not([target=_self])") || !formButton && control.closest("form") ||
                    control.matches("input[type=submit],button[form]")) return -1;
                return Array.from(document.querySelectorAll(selector)).indexOf(control);
              }, { selector: elementSelector, preview: Boolean(environment.previewModule) }, { timeout: timeout(2000) }));
              if (index < 0) throw new Error("A scenario step must target a supported control outside a form.");
              const previous = environment.previewModule ? await stateFingerprint(page) : undefined;
              const expectedUrl = action.expect.url ? new URL(action.expect.url, startUrl) : undefined;
              if (expectedUrl && expectedUrl.origin !== startUrl.origin) throw new Error("Scenario navigation must stay on the test server.");
              if (expectedUrl) policy.expectDocument(expectedUrl);
              // 카드의 클릭에 중첩 버튼이 대신 반응하지 않도록 실제 선택한 컨트롤의 클릭 지점을 확인한다.
              const control = environment.previewModule ? page.locator(elementSelector).nth(index) : target;
              await measure("selector", () => control.scrollIntoViewIfNeeded({ timeout: timeout(2000) }));
              const position = await measure("selector", () => unobstructedPosition(control, timeout(1500)));
              if (!position) throw new Error("The scenario control is covered or would click a different control.");
              // 기존 셸이나 버튼 문구만으로 다른 화면을 승인하지 않는다. 클릭 뒤에는 모든 도착 조건을 다시 검사한다.
              if (action.recoveredEntry && (!expectedUrl || documentUrl(expectedUrl).href === documentUrl(new URL(page.url())).href) &&
                  !await hasPendingDestination(page, action.expect)) {
                throw new Error("The recovered destination was already visible before the click.");
              }
              const actionUrl = page.url();
              if (action.sourceFrame) {
                const rule = screenRule();
                if (rule?.roleGate && await anyVisible(page.locator(rule.roleGate)) ||
                    (await authSurface(page, rule?.authGate)).gate ||
                    policy.snapshot().responses?.some(r => r.source === "test-api" && r.outcome === "auth-error")) {
                  throw new Error("The source screen requires a different session or role.");
                }
              }
              if (action.sourceFrame && (documentUrl(new URL(actionUrl), readiness.routeInventory).href !== action.sourceFrame.url ||
                  await stateFingerprint(page) !== action.sourceFrame.fingerprint)) {
                throw new Error("The scenario's starting state could not be reproduced.");
              }
              // 뒤에 남아 있는 비활성 화면 수와 무관하게 실제 클릭한 활성 요소를 원래 프레임에 연결한다.
              const controls = await captureElements(page, mask);
              const stillTarget = await control.evaluate((node, { selector, index }) =>
                document.querySelectorAll(selector)[index] === node, { selector: elementSelector, index }, { timeout: timeout(1500) });
              if (!stillTarget) throw new Error("The selected control changed position during replay.");
              const ordinal = controls.findIndex(item => item.id === "element-" + (index + 1));
              // 탭 목록과 같은 주소의 본문 링크가 있어도 실제 주 메뉴에 속한 항목만 인정한다.
              if (action.expect.primaryTab) {
                const menu = await captureNavigation(page, startUrl.origin, elementSelector, mask, environment.navigationSelector);
                // 최초 수집과 재생 사이에 조건부 onClick이 활성화되면 같은 주소여도 누르지 않는다.
                if (action.expect.passiveRouterLink) {
                  const tree = (await observeComponents(page, mask, [])).renderedComponents;
                  const owners = tree?.nodes.filter(node => node.controls.includes(controls[ordinal]?.id));
                  const props = owners?.length === 1 && owners[0].name === "LinkWithRef" ? owners[0].props : [];
                  if (tree?.truncated || controls[ordinal]?.directBlocked ||
                      !props.some(prop => prop.name === "onClick" && prop.kind === "undefined") ||
                      props.some(prop => /^on[A-Z]/.test(prop.name) && prop.kind !== "undefined")) {
                    throw new Error("The selected link is not a reachable primary tab.");
                  }
                }
                if (!expectedUrl || !menu.links.some(link => link.reachable && link.elementId === controls[ordinal]?.id &&
                    link.url === expectedUrl.href)) throw new Error("The selected link is not a reachable primary tab.");
              }
              const maskedParentToken = controls[ordinal]?.maskedParentToken;
              if (maskedParentToken && controls.some((item, i) => i !== ordinal && item.maskedParentToken === maskedParentToken)) {
                throw new Error("Repeated masked controls cannot be distinguished during replay.");
              }
              if (ordinal >= 0) clickedControl = { index: ordinal, name: controls[ordinal].name, token: controls[ordinal].token,
                maskedParentToken };
              destination = expectedUrl;
              expectedMocks = action.expect.mockQuery;
              const priorBlocks = policy.snapshot().blocked.length;
              await click(() => control.click({ position, timeout: timeout(2000) }));
              if (expectedUrl) await measure("navigationWait", () => page.waitForURL(address => atDestination(expectedUrl, address), { timeout: timeout(4000) }));
              lastActionElementId = "element-" + (index + 1);
              ready = await waitReady(page, readiness, errors, deadline, action.expect, () => [
                ...required(), ...policy.missingOperations(action.requiredOperations ?? []).map((name) => "Planned read unavailable: " + name),
                ...mismatchedMocks(),
                ...policy.snapshot().blocked.slice(priorBlocks).filter(item => item.read === "graphql" || item.approvedRead)
                  .map(item => (item.operation ?? new URL(item.url).pathname) + ": " + item.reason),
              ], false, previous, actionUrl);
              if (expectedUrl && !atDestination(expectedUrl, new URL(page.url()))) throw new Error("The action left its verified screen.");
              if (action.expect.primaryTab) {
                const menu = await captureNavigation(page, startUrl.origin, elementSelector, mask, environment.navigationSelector);
                const current = menu.links.filter(link => link.active);
                if (current.length !== 1 || !current[0].reachable || current[0].url !== expectedUrl?.href) {
                  throw new Error("The primary menu did not activate the expected tab.");
                }
              }
              if (onStep && stepNumber < actions.length) {
                const frame = await snapshot();
                if (!await onStep(frame, stepNumber - 1)) return frame;
                if (await stateFingerprint(page) !== frame.fingerprint) throw new Error("The action's starting state could not be reproduced.");
              }
              continue;
            }
            // 같은 목록을 렌더링한 다른 날짜나 필터에는 자동 클릭을 보내지 않는다.
            const differentAddress = () => action.beforeUrl && documentUrl(new URL(page.url()), readiness.routeInventory).href !== action.beforeUrl;
            if (differentAddress() || action.before && await stateFingerprint(page) !== action.before) {
              throw new Error("The action's starting state could not be reproduced.");
            }
            const replay = (await measure("selector", () => captureElements(page, mask))).find((element) => element.id === action.id);
            const targetUrl = action.expectedUrl ? new URL(action.expectedUrl) : undefined;
            destination = targetUrl;
            const target = page.locator(elementSelector).nth(Number(action.id.slice("element-".length)) - 1);
            const reveal = async () => {
              if (!replay?.offscreen || action.inputAction) return;
              if (!action.before || !action.beforeUrl) throw new Error("The scroll action has no starting state.");
              const scrolled = await measure("selector", () => revealControl(page, target, replay, mask, timeout(2000)));
              if (await stateFingerprint(page) !== action.before || differentAddress()) {
                throw new Error("Bounded scrolling changed the action or revealed additional content.");
              }
              return scrolled;
            };
            if (action.dataAction) {
              const matches = action.probe ? environment.isolatedExploration && !action.inputAction &&
                replay?.probe === action.probe && (action.probe === "link"
                  ? action.dataAction === "route" && replay.href === targetUrl?.href && targetUrl?.origin === startUrl.origin
                  : action.dataAction === "state" && replay.dataControl)
                : action.inputAction ? replay?.inputAction === action.inputAction : replay?.dataControl;
              if (!matches || replay?.token !== action.token || replay.branch !== action.branch) {
                throw new Error("The rendered data control did not match the source-backed action.");
              }
              const scrolled = await reveal();
              const position = action.inputAction === "image" ? undefined : await measure("selector", () => unobstructedPosition(target, timeout(1500), scrolled?.handle));
              if (!position && action.inputAction !== "image") throw new Error("The source-backed control is covered or would click a different control.");
              const before = new URL(page.url());
              const menuId = environment.isolatedExploration && action.dataAction === "state" &&
                replay.branch.includes('["aria-expanded","false"]') && await target.getAttribute("aria-controls");
              policy.followMockData();
              if (action.inputAction === "image") await measure("click", () => target.setInputFiles({
                name: "storyboard-fixture.png", mimeType: "image/png", buffer: syntheticImage(),
              }, { timeout: timeout(2000) }));
              else if (action.inputAction === "search") await measure("click", () => target.fill("storyboard-test", { timeout: timeout(2000) }));
              else await observedClick(action.token, () => (scrolled?.handle ?? target).click({ position, timeout: timeout(2000) }), click);
              if (scrolled && action.dataAction === "state" && page.url() === before.href) await scrolled.restore();
              if (action.dataAction === "route") {
                await measure("navigationWait", () => page.waitForURL((address) => address.origin === startUrl.origin && address.href !== before.href &&
                  (action.probe === "link" || Boolean(environment.matchesRoute?.(address))) && (!targetUrl || atDestination(targetUrl, address)), { timeout: timeout(2500) }));
              }
              const followUp = () => {
                const observation = policy.followUpReads();
                return [...required(), ...(observation.pending ? ["A follow-up fixture is pending."] : []),
                  ...observation.blocked.map(({ url, operation, reason }) => `${operation ?? new URL(url).pathname}: ${reason}`),
                  ...observation.failed.map(({ url, operation, outcome }) => `${operation ?? new URL(url).pathname}: ${outcome}`)];
              };
              ready = await waitReady(page, readiness, errors, deadline, undefined, followUp, false,
                action.dataAction === "state" ? action.before : undefined, before.href,
                menuId ? {id: menuId, token: action.token, attribute: sourceAttribute} : undefined);
              const after = new URL(page.url());
              // 위젯의 실제 도착 화면은 같은 출처에서 구체적으로 등록된 경로일 때만 인정한다.
              if (action.probe === "widget") widgetUrl = after.href;
              const observedRoute = widgetUrl && environment.isolatedExploration && environment.matchesRoute?.(after, true);
              if (after.origin !== before.origin || action.dataAction === "state" &&
                  locationOf(after).pathname !== locationOf(before).pathname && !observedRoute) {
                throw new Error("The action left its source-confirmed destination.");
              }
              lastActionElementId = action.id;
              const observed = policy.followUpReads();
              dataRead = observed.completed;
              missingFollowUp = observed.blocked.filter(({ method, operation, reason }) => method === "GET" ||
                method === "POST" && operation && /not registered|matches the request variables|No GraphQL test read rule|no matching mock read/.test(reason))
                .map(({ url, operation }) => operation ?? new URL(url).pathname);
              continue;
            }
            policy.lockData();
            if (replay?.token !== action.token || replay.blocked || !replay.nativeButton || (!replay.candidate && !action.expectedUrl)) {
              throw new Error("The action could not be reproduced safely.");
            }
            if (await target.getAttribute(sourceAttribute) !== action.token) throw new Error("The action element changed.");
            const scrolled = await reveal();
            const position = await measure("selector", () => unobstructedPosition(target, timeout(1500), scrolled?.handle));
            if (!position) throw new Error("The action is covered or would click a different control.");
            const actionUrl = page.url();
            await observedClick(action.token, () => (scrolled?.handle ?? target).click({ position, timeout: timeout(2000) }), click);
            if (targetUrl) await measure("navigationWait", () => page.waitForURL(address => atDestination(targetUrl, address), { timeout: timeout(2000) }));
            if (scrolled && !action.expectedUrl && page.url() === actionUrl) await scrolled.restore();
            ready = await waitReady(page, readiness, errors, deadline, undefined, required, false, undefined, actionUrl);
          }
        } finally { finishReplay?.(); }
        const frame = await snapshot();
        if (environment.singleVisit || !environment.isolatedExploration || data || onStep || environment.previewModule || frame.access ||
            frame.readiness.status !== "ready" || frame.network.missingRequired.length || frame.missingFollowUp.length ||
            frame.network.renderFailures?.length || frame.network.simulatedMutations?.length) return frame;
        const stamp = await continuationStamp(page, deadline);
        if (!stamp) return frame;
        const next: BrowserAction | undefined = yield frame;
        if (!next) return frame;
        // 유휴 중 앱이 갱신됐다면 아무 동작도 실행하지 않고 원래 경로를 다시 검증하도록 반환한다.
        if (!next.before || !next.beforeUrl || errors.length || page.isClosed() || context.pages().length !== 1 ||
            page.url() !== frame.url.href || await continuationStamp(page, deadline) !== stamp || policy.followUpReads().pending || required().length ||
            next.beforeUrl !== documentUrl(frame.url, readiness.routeInventory).href ||
            next.before !== frame.fingerprint || await stateFingerprint(page).catch(() => undefined) !== frame.fingerprint) return frame;
        actions = [next];
        stepNumber = 0;
        lastActionElementId = undefined;
        dataRead = false;
        missingFollowUp = [];
      }
    } catch (error) {
      const reason = policy.getDocumentError() ?? error;
      const message = reason instanceof Error ? reason.message : String(reason);
      const code = /^HTTP (401|403)$/.test(message) ? "auth-required" :
        /ECONNREFUSED|ERR_CONNECTION_REFUSED/i.test(message) ? "connection-refused" :
        /^HTTP \d{3}/.test(message) ? "http-error" : "navigation-failed";
      const cause = /covered|control did not match|element changed|locator/i.test(message) ? "selector" as const :
        /starting state|screen was not ready/i.test(message) ? "readiness" as const :
        /timeout|time limit|maxDurationMs/i.test(message) ? "timeout" as const :
        /safely|outside a form/i.test(message) ? "safety" as const : "readiness" as const;
      // 선택자가 실패해도 현재 프리뷰의 실제 컨트롤을 다음 계획에 전달할 수 있다.
      const elements = environment.previewModule && URL.parse(page.url())?.origin === startUrl.origin && Date.now() < deadline
        ? await captureElements(page, mask).catch(() => undefined) : undefined;
      metrics?.failure("visit", /timeout|time limit|maxDurationMs/i.test(message));
      const detail = environment.storageState && code === "navigation-failed" && !sessionDiagnostics.has(message)
        ? "Navigation or a screen condition failed during the test session." : message;
      const failureStage = code === "auth-required" ? "access" as const :
        cause === "selector" || cause === "timeout" || cause === "safety" ? cause :
        interacting && !/screen was not ready|starting state/i.test(message) ? "interaction" as const : "loading" as const;
      return { ok: false, code, cause, failureStage, error: new Error(`Could not capture ${startUrl.origin + locationOf(startUrl).pathname}: ${detail}`),
        network: policy.snapshot(), consoleErrors, elements } as const;
    }
  } finally {
    prepareClose?.();
    await measure("contextClose", () => context.close());
  }
}
