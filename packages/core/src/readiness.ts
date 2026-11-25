import type { Locator, Page } from "playwright";
import type { CaptureReadiness, ReadinessSettings } from "./result.js";
import { stateFingerprint } from "./state-fingerprint.js";

async function anyVisible(locator: Locator) {
  for (const match of await locator.all()) if (await match.isVisible()) return true;
  return false;
}

/** 초기 진입과 클릭 후에 같은 준비 조건과 안정화 기준을 적용한다. */
export async function waitForReadiness(page: Page, settings: ReadinessSettings, errors: string[], deadline: number): Promise<CaptureReadiness> {
  const path = new URL(page.url()).pathname;
  const rule = settings.screens.find((item) => item.path === path);
  const end = Math.min(Date.now() + (rule?.maxWaitMs ?? settings.maxWaitMs), deadline - 250);
  let last = "";
  let stableSince = Date.now();
  let failures: string[] = [];
  while (Date.now() < end) {
    if (errors.length) return { status: "render-failed", reasons: [...errors], timedOut: false };
    try {
      failures = [];
      for (const selector of rule?.visible ?? []) {
        if (!await anyVisible(page.locator(selector))) failures.push("Element is not visible: " + selector);
      }
      for (const selector of rule?.hidden ?? []) {
        if (await anyVisible(page.locator(selector))) failures.push("Loading element is still visible: " + selector);
      }
      for (const text of rule?.text ?? []) {
        if (!await anyVisible(page.getByText(text, { exact: true }))) failures.push("Text is not visible: " + text);
      }
      const layout = await page.evaluate(() => {
        const elements = [...document.body.querySelectorAll("*")];
        const visible = (element: Element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
        const loading = [...document.querySelectorAll('[aria-busy="true"],[role=progressbar],progress:not([value])')].some(visible);
        const rectangles = elements.filter(visible).slice(0, 2000).map((element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return [x, y, width, height];
        });
        return { loading, rectangles, content: document.body.scrollHeight > 0 && rectangles.length > 0 };
      });
      if (layout.loading) failures.push("A loading indicator is visible.");
      if (!layout.content) failures.push("No rendered content is visible.");
      const current = (await stateFingerprint(page)) + JSON.stringify(layout.rectangles);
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
