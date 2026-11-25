import { createHash } from "node:crypto";
import type { Page } from "playwright";

/** 화면에 표시된 의미 있는 구조와 텍스트의 서명이다. 스크롤, 포커스와 로딩 노드는 제외한다. */
export async function stateFingerprint(page: Page) {
  const content = await page.evaluate(() => {
    const result: string[][] = [];
    const transient = '[aria-busy="true"],[aria-live],[role=status],[role=progressbar],progress,script,style';
    const attributes = ["role", "aria-selected", "aria-checked", "aria-pressed", "aria-expanded", "open"];
    for (const element of document.body.querySelectorAll("*")) {
      if (element.closest(transient) || !element.getClientRects().length || getComputedStyle(element).visibility !== "visible") continue;
      const text = [...element.childNodes].filter((child) => child.nodeType === Node.TEXT_NODE)
        .map((child) => child.textContent).join(" ").replace(/\s+/g, " ").trim();
      result.push([element.localName, text, ...attributes.map((name) => element.getAttribute(name) ?? ""),
        element instanceof HTMLInputElement ? String(element.checked) : ""]);
    }
    return JSON.stringify(result);
  });
  return createHash("sha256").update(content).digest("hex");
}
