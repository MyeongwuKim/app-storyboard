import type { Browser, Page } from "playwright";
import { restrictCaptureRequests } from "./request-policy.js";
import { captureElements, elementSelector, partialCollection } from "./capture-elements.js";
import { sourceAttribute } from "./source-id.js";
import { stateFingerprint } from "./state-fingerprint.js";
import type { NetworkSettings, ReadinessSettings, Viewport } from "./result.js";
import { waitForReadiness } from "./readiness.js";

const pageTimeout = 15_000;
export type BrowserAction = { id: string; token: string; expectedUrl?: string; before?: string };

/** 문서 중복 비교에는 앵커 위치와 서로 다른 쿼리 키의 순서를 반영하지 않는다. */
export function documentUrl(url: URL) {
  const document = new URL(url);
  document.hash = "";
  document.searchParams.sort();
  return document;
}

async function internalLinks(page: Page, origin: string, current: URL): Promise<URL[]> {
  const hrefs = await page.locator("a[href]:not([download]):visible").evaluateAll((anchors) =>
    anchors.filter((anchor) => anchor instanceof HTMLAnchorElement).map((anchor) => anchor.href)
  );
  const links = new Map<string, URL>();
  const currentHref = documentUrl(current).href;
  for (const href of hrefs) {
    const url = URL.parse(href);
    if (!url || !["http:", "https:"].includes(url.protocol) ||
        url.origin !== origin || url.username || url.password) continue;

    const target = documentUrl(url).href;
    if (target !== currentHref && !links.has(target)) links.set(target, url);
  }
  return [...links.values()];
}

/** 격리된 브라우저 컨텍스트로 화면을 열고 캡처한다. 링크는 실행 없이 DOM에서 읽는다. */
export async function capturePage(browser: Browser, startUrl: URL, projectPath: string, network: NetworkSettings,
  viewport: Viewport, readiness: ReadinessSettings, actions: BrowserAction[] = [], deadline = Infinity) {
  const timeout = (cap: number) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("maxDurationMs reached.");
    return Math.min(cap, remaining);
  };
  const context = await browser.newContext({ viewport, serviceWorkers: "block", acceptDownloads: false });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const policy = await restrictCaptureRequests(context, page, startUrl, projectPath, network);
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
      if (actions.length) policy.lockData();
      let ready = await waitForReadiness(page, readiness, errors, deadline);
      for (const action of actions) {
        if (ready.status !== "ready") throw new Error("The previous screen was not ready for an action.");
        if (action.before && await stateFingerprint(page) !== action.before) {
          throw new Error("The action's starting state could not be reproduced.");
        }
        const replay = (await captureElements(page)).find((element) => element.id === action.id);
        if (replay?.token !== action.token || replay.blocked || !replay.nativeButton || (!replay.candidate && !action.expectedUrl)) {
          throw new Error("The action could not be reproduced safely.");
        }
        const target = page.locator(elementSelector).nth(Number(action.id.slice("element-".length)) - 1);
        if (await target.getAttribute(sourceAttribute) !== action.token) throw new Error("The action element changed.");
        const originalScroll = replay.offscreen ? await page.evaluate(() => [scrollX, scrollY] as const) : undefined;
        if (originalScroll) {
          await target.scrollIntoViewIfNeeded({ timeout: timeout(2000) });
          const revealed = (await captureElements(page)).find((element) => element.id === action.id);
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
        ready = await waitForReadiness(page, readiness, errors, deadline);
      }
      const image = await page.screenshot({ type: "png", timeout: timeout(pageTimeout) });
      const capturedAt = new Date().toISOString();
      const url = new URL(page.url());
      const title = (await page.title()).trim();
      const links = await internalLinks(page, startUrl.origin, url);
      const elements = await captureElements(page);
      const fingerprint = await stateFingerprint(page);
      const longPage = await page.evaluate(() => document.documentElement.scrollHeight > innerHeight);
      const fullImage = longPage ? await page.screenshot({ type: "png", fullPage: true, scale: "css", timeout: timeout(pageTimeout) }) : undefined;
      return { ok: true, url, title, image, fullImage, links, elements, fingerprint, capturedAt,
        readiness: ready, redirects,
        partialCollection: await partialCollection(page), network: policy.snapshot() } as const;
    } catch (error) {
      const reason = policy.getDocumentError() ?? error;
      const message = reason instanceof Error ? reason.message : String(reason);
      const code = /ECONNREFUSED|ERR_CONNECTION_REFUSED/i.test(message) ? "connection-refused" :
        /^HTTP \d{3}/.test(message) ? "http-error" : "navigation-failed";
      return { ok: false, code, error: new Error(`Could not capture ${startUrl.href}: ${message}`, { cause: reason }) } as const;
    }
  } finally {
    await context.close();
  }
}
