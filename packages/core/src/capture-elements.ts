import type { Page } from "playwright";
import type { ScreenElement } from "./result.js";
import { sourceAttribute } from "./source-id.js";

/** 캡처의 요소 인스턴스를 DOM 순서대로 수집한다. JSX 검증은 분석 프로세스에서 수행한다. */
export async function captureElements(page: Page): Promise<(ScreenElement & { token?: string })[]> {
  return page.locator('a[href],button,input[type=submit],input[type=button],summary,[role=button],[role=tab]').evaluateAll((nodes, attribute) =>
    nodes.map((element, index) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      const visible = width > 0 && height > 0 && getComputedStyle(element).visibility === "visible";
      return {
        id: "element-" + (index + 1),
        name: (element.getAttribute("aria-label") || element.textContent || element.getAttribute("value") || element.localName).trim().replace(/\s+/g, " "),
        token: element.getAttribute(attribute) || undefined,
        href: element instanceof HTMLAnchorElement ? URL.parse(element.href)?.href : undefined,
        bounds: visible ? { x, y, width, height } : undefined,
      };
    }), sourceAttribute);
}
