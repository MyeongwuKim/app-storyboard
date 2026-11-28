import type { Page } from "playwright";

/** 본문 밖 내비게이션에서 표시된 링크를 DOM 순서대로 읽는다. 지정된 랜드마크나 화면 아래에 고정된 내비게이션을 우선한다. */
export async function captureNavigation(page: Page, origin: string, elementSelector: string, mask: string, selector?: string) {
  return page.evaluate(({ origin, elementSelector, mask, selector }) => {
    const elements = Array.from(document.querySelectorAll(elementSelector));
    const landmarks = Array.from(document.querySelectorAll(selector ?? 'nav,[role="navigation"],[role="tablist"]'));
    const candidates = landmarks.flatMap((landmark) => {
      if ((!selector && landmark.closest("main,article,aside,footer,dialog,[role=dialog]")) || landmark.closest("[inert], [aria-hidden=true]")) return [];
      const bounds = landmark.getBoundingClientRect();
      if (!bounds.width || !bounds.height || getComputedStyle(landmark).visibility !== "visible") return [];
      const links = [...landmark.querySelectorAll("a[href]")].flatMap((anchor) => {
        if (!(anchor instanceof HTMLAnchorElement) || anchor.closest(mask) || anchor.querySelector(mask) ||
            !anchor.getClientRects().length || getComputedStyle(anchor).visibility !== "visible" ||
            anchor.hasAttribute("download") || anchor.target && anchor.target !== "_self") return [];
        const url = URL.parse(anchor.href);
        if (!url || url.origin !== origin || url.username || url.password) return [];
        const label = (anchor.getAttribute("aria-label") || anchor.innerText).trim().replace(/\s+/g, " ");
        return label ? [{ url: url.href, label, elementId: "element-" + (elements.indexOf(anchor) + 1) }] : [];
      });
      if (!links.length) return [];
      const bottom = bounds.bottom >= innerHeight - 12 && ["fixed", "sticky"].includes(getComputedStyle(landmark).position);
      return [{ links, priority: bottom ? 2 : 1 }];
    });
    const best = candidates.sort((a, b) => b.priority - a.priority || b.links.length - a.links.length)[0];
    return best ?? { links: [], priority: 0 };
  }, { origin, elementSelector, mask, selector });
}
