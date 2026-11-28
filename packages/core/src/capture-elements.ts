import type { Locator, Page } from "playwright";
import type { ScreenElement } from "./result.js";
import { sourceAttribute } from "./source-id.js";
export const elementSelector = 'a[href],button,input[type=submit],input[type=button],summary,[role=button],[role=tab],' +
  `tr[${sourceAttribute}],[role=row][${sourceAttribute}]`;

type BrowserElement = ScreenElement & { token?: string; candidate?: "tab" | "dialog" | "accordion"; nativeButton: boolean;
  offscreen: boolean; blocked?: string; dataControl: boolean; branch: string; ancestors: string[] };

/** 목록 카드에서 자식 버튼을 누르지 않는 클릭 좌표를 확인한다. 덮인 컨트롤은 건너뛴다. */
export function unobstructedPosition(target: Locator, timeout: number) {
  return target.evaluate((element, selector) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    for (const [across, down] of [[.5, .5], [.25, .3], [.75, .3], [.25, .7], [.75, .7]]) {
      const point = { x: width * across, y: height * down };
      const hit = document.elementFromPoint(x + point.x, y + point.y);
      if (hit?.closest(selector) === element) return point;
    }
    return undefined;
  }, elementSelector, { timeout });
}

/** DOM이 일부만 노출한 목록이 확인되면 그 근거를 수집한다. 목록 전체를 스크롤해 추측하지 않는다. */
export async function partialCollection(page: Page) {
  return page.evaluate(() => [...document.querySelectorAll("[aria-rowcount],[aria-setsize]")].some((element) => {
    if (element.hasAttribute("aria-rowcount")) {
      return Number(element.getAttribute("aria-rowcount")) > element.querySelectorAll('[role="row"],tr').length;
    }
    return Number(element.getAttribute("aria-setsize")) > (element.parentElement?.children.length ?? 0);
  }));
}

/** 캡처의 요소 인스턴스를 DOM 순서대로 수집한다. JSX 검증은 분석 프로세스에서 수행한다. */
export async function captureElements(page: Page, mask: string): Promise<BrowserElement[]> {
  return page.locator(elementSelector).evaluateAll((nodes, { attribute, mask }) => {
    // Vite React의 알려진 루트 Fast Refresh 모듈만 인라인 런타임으로 허용한다.
    const refresh = /^import\s*\{\s*injectIntoGlobalHook\s*\}\s*from\s*["']\/@react-refresh["'];\s*injectIntoGlobalHook\(window\);\s*window\.\$RefreshReg\$\s*=\s*\(\)\s*=>\s*\{\s*\};\s*window\.\$RefreshSig\$\s*=\s*\(\)\s*=>\s*\(type\)\s*=>\s*type;\s*$/;
    const unverifiedScript = [...document.scripts].some((script) =>
      !script.src && ["", "module", "text/javascript"].includes(script.type) &&
      !(script.type === "module" && refresh.test(script.textContent?.trim() ?? "")));
    const nativeListener = (item: Element) => [...item.attributes].some(({ name }) => /^on/i.test(name));
    return nodes.map((element, index) => {
      const redacted = Boolean(element.closest(mask) || element.querySelector(mask));
      const { x, y, width, height } = element.getBoundingClientRect();
      const visible = width > 0 && height > 0 && getComputedStyle(element).visibility === "visible";
      const offscreen = visible && (x < 0 || y < 0 || x + width > innerWidth || y + height > innerHeight);
      const nativeButton = element instanceof HTMLButtonElement && !element.disabled && !element.form;
      const dataControl = !redacted && visible && !offscreen && !unverifiedScript && !element.closest(
        'a,form,[inert],[aria-disabled="true"],[aria-hidden="true"],[disabled]') &&
        (nativeButton || element.matches('[role=button],[role=tab],tr,[role=row]'));
      const ancestors: string[] = [];
      const branch = new Map<string, string>();
      const candidate = nativeButton && element.getAttribute("role") === "tab" ? "tab" as const :
        nativeButton && element.getAttribute("aria-haspopup") === "dialog" ? "dialog" as const :
          nativeButton && element.hasAttribute("aria-expanded") && element.hasAttribute("aria-controls") ? "accordion" as const : undefined;
      let blocked: string | undefined;
      let fullPositionReason: string | undefined = visible ? undefined : "The element is not visible in the captured document.";
      for (let parent: Element | null = element; parent && parent !== document.body; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (["sticky", "fixed"].includes(style.position) ||
            (/auto|scroll|hidden|clip/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight)) {
          fullPositionReason = "A fixed, sticky, or clipped position cannot be mapped to the full page.";
          break;
        }
      }
      let ancestorListener = false;
      for (let parent: Element | null = element; parent && parent !== document.body; parent = parent.parentElement) {
        const token = parent.getAttribute(attribute);
        if (parent !== element && token) ancestors.push(token);
        if (nativeListener(parent)) ancestorListener = true;
        for (const key of ["data-state", "data-status", "data-variant", "aria-expanded", "aria-checked", "aria-pressed", "aria-selected"]) {
          const value = parent.getAttribute(key);
          if (!branch.has(key) && value && value.length <= 32) branch.set(key, value);
        }
      }
      if (nativeButton && (!visible || (offscreen && (fullPositionReason || width > innerWidth || height > innerHeight ||
          element.closest("[aria-rowcount],[aria-setsize]"))))) {
        blocked = "The action cannot be reached by bounded document scrolling.";
      }
      if (nativeButton && unverifiedScript) {
        blocked = "An inline script cannot be verified.";
      }
      if (nativeButton) {
        for (let parent: Element | null = element; parent; parent = parent.parentElement) {
          if (parent.matches("a,form,[inert]") || nativeListener(parent)) blocked = "An enclosing interaction cannot be verified.";
        }
      }
      return {
        id: "element-" + (index + 1),
        name: redacted ? "Redacted element" :
          (element.getAttribute("aria-label") || element.textContent || element.getAttribute("value") || element.localName).trim().replace(/\s+/g, " "),
        token: redacted ? undefined : element.getAttribute(attribute) || undefined,
        href: !redacted && element instanceof HTMLAnchorElement ? URL.parse(element.href)?.href : undefined,
        directBlocked: element instanceof HTMLAnchorElement && nativeListener(element) || undefined,
        bounds: visible ? { x, y, width, height } : undefined,
        fullBounds: fullPositionReason ? undefined : { x: x + scrollX, y: y + scrollY, width, height },
        fullPositionReason,
        candidate,
        nativeButton,
        offscreen,
        blocked,
        dataControl: dataControl && !ancestorListener,
        ancestors,
        branch: JSON.stringify([...branch].sort(([a], [b]) => a.localeCompare(b))),
      };
    });
  }, { attribute: sourceAttribute, mask });
}
