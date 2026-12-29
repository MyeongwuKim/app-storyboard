import type { Page } from "playwright";
import { withActiveSurface } from "./active-surface.js";

/** 본문 밖 내비게이션에서 표시된 링크를 DOM 순서대로 읽는다. 지정된 랜드마크나 화면 아래에 고정된 내비게이션을 우선한다. */
export async function captureNavigation(page: Page, origin: string, elementSelector: string, mask: string, selector?: string) {
  return withActiveSurface(page, surface => page.evaluate(({ origin, elementSelector, mask, selector, scope }) => {
    const elements = Array.from(document.querySelectorAll(elementSelector));
    const landmarks = Array.from(document.querySelectorAll(selector ?? 'nav,[role="navigation"],[role="tablist"]'));
    const candidates = landmarks.flatMap((landmark) => {
      if ((!selector && landmark.closest("main,article,footer,dialog,[role=dialog]")) || !scope.visible(landmark)) return [];
      const bounds = landmark.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return [];
      const links = [...landmark.querySelectorAll("a[href]")].flatMap((anchor) => {
        if (!(anchor instanceof HTMLAnchorElement) || anchor.closest(mask) || anchor.querySelector(mask) ||
            !scope.visible(anchor) ||
            anchor.hasAttribute("download") || anchor.target && anchor.target !== "_self") return [];
        const url = URL.parse(anchor.href);
        if (!url || url.origin !== origin || url.username || url.password) return [];
        const label = (anchor.getAttribute("aria-label") || anchor.innerText).trim().replace(/\s+/g, " ");
        const rect = anchor.getBoundingClientRect();
        let reachable = !anchor.closest('form,[aria-disabled="true" i],[disabled]') &&
          document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest(elementSelector) === anchor;
        for (let node: Element | null = anchor; node && reachable; node = node.parentElement) {
          if ([...node.attributes].some(({ name }) => /^on/i.test(name))) reachable = false;
        }
        const active = anchor.getAttribute("aria-current") === "page";
        return label ? [{ url: url.href, label, reachable, active, elementId: "element-" + (elements.indexOf(anchor) + 1) }] : [];
      });
      if (!links.length) return [];
      const bottom = bounds.bottom >= innerHeight - 12 && ["fixed", "sticky"].includes(getComputedStyle(landmark).position);
      return [{ links, priority: bottom ? 2 : 1 }];
    });
    const best = candidates.sort((a, b) => b.priority - a.priority || b.links.length - a.links.length)[0];
    return best ?? { links: [], priority: 0 };
  }, { origin, elementSelector, mask, selector, scope: surface }));
}
