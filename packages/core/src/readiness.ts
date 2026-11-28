import type { Locator, Page } from "playwright";
import type { CaptureReadiness, ReadinessSettings } from "./result.js";
import type { CaptureScenario } from "./result.js";
import { stateFingerprint } from "./state-fingerprint.js";

async function anyVisible(locator: Locator) {
  for (const match of await locator.all()) if (await match.isVisible()) return true;
  return false;
}

/** 초기 진입과 클릭 후에 같은 준비 조건과 안정화 기준을 적용한다. */
export async function waitForReadiness(page: Page, settings: ReadinessSettings, errors: string[], deadline: number,
  expected?: CaptureScenario["steps"][number]["expect"], required: () => string[] = () => [], allowLoading = false,
  changedFrom?: string): Promise<CaptureReadiness> {
  const path = new URL(page.url()).pathname;
  const rule = settings.screens.find((item) => item.path === path);
  const end = Math.min(Date.now() + (rule?.maxWaitMs ?? settings.maxWaitMs), deadline - 250);
  let last = "";
  let stableSince = Date.now();
  let failures: string[] = [];
  while (Date.now() < end) {
    if (errors.length) return { status: "render-failed", reasons: [...errors], timedOut: false };
    try {
      failures = required();
      if (rule?.content && !await anyVisible(page.locator(rule.content))) {
        failures.push("Screen content is not visible: " + rule.content);
      }
      for (const selector of [...(rule?.visible ?? []), ...(expected?.visible ?? [])]) {
        if (!await anyVisible(page.locator(selector))) failures.push("Element is not visible: " + selector);
      }
      for (const selector of [...(rule?.hidden ?? []), ...(expected?.hidden ?? [])]) {
        if (await anyVisible(page.locator(selector))) failures.push("Loading element is still visible: " + selector);
      }
      for (const text of [...(rule?.text ?? []), ...(expected?.text ?? [])]) {
        if (!await anyVisible(page.getByText(text, { exact: true }))) failures.push("Text is not visible: " + text);
      }
      const layout = await page.evaluate(() => {
        const elements = [...document.body.querySelectorAll("*")];
        const visible = (element: Element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
        // 완료율처럼 현재 값이 있는 진행 표시기는 화면이 준비된 뒤에도 남는다.
        const loading = [...document.querySelectorAll('[aria-busy="true"],[role=progressbar]:not([aria-valuenow]):not(progress[value]),progress:not([value])')].some(visible);
        const rectangles = elements.filter(visible).slice(0, 2000).map((element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return [x, y, width, height];
        });
        const chrome = 'nav,[role=navigation],[role=tablist],[role=banner],[role=contentinfo],[aria-hidden=true],[inert]';
        const media = 'img,video,canvas,svg,input,select,textarea,iframe';
        const content = elements.some((element) => visible(element) && !element.closest(chrome) &&
          (!element.closest("header,footer") || element.closest("main,article,[role=main],dialog,[role=dialog]")) &&
          (element.matches(media) || [...element.childNodes].some((node) =>
            node.nodeType === Node.TEXT_NODE && node.textContent?.trim())));
        return { loading, rectangles, content };
      });
      if (layout.loading && !allowLoading) failures.push("A loading indicator is visible.");
      if (!layout.content && !rule?.content && !expected?.visible?.length && !expected?.text?.length) {
        failures.push("No screen content is visible outside navigation or page chrome.");
      }
      const fingerprint = await stateFingerprint(page);
      if (fingerprint === changedFrom) failures.push("The click did not produce a distinct screen state.");
      const current = fingerprint + JSON.stringify(layout.rectangles);
      if (current !== last) {
        last = current;
        stableSince = Date.now();
      }
      if (!failures.length && Date.now() - stableSince >= settings.stableForMs) {
        return { status: "ready", reasons: [], timedOut: false };
      }
    } catch (error) {
      return { status: "condition-unmet", reasons: [error instanceof Error ? error.message : String(error)], timedOut: false };
    }
    await page.waitForTimeout(Math.min(50, Math.max(1, end - Date.now())));
  }
  if (errors.length) return { status: "render-failed", reasons: [...errors], timedOut: false };
  return failures.length
    ? { status: "condition-unmet", reasons: failures, timedOut: true }
    : { status: "timeout", reasons: ["DOM and layout did not settle before the configured wait expired."], timedOut: true };
}
