import type { ElementHandle, Locator, Page } from "playwright";
import type { ScreenElement } from "./result.js";
import { sourceAttribute } from "./source-id.js";
import { withActiveSurface } from "./active-surface.js";
export const elementSelector = 'a[href],button,input[type=submit],input[type=button],summary,select,textarea,[role=button],[role=tab],[role=radio],[role=menuitem],[role=option],' +
  '[data-storyboard-event],' +
  `tr[${sourceAttribute}],[role=row][${sourceAttribute}]`;

type BrowserElement = ScreenElement & { hintRole?: string; probe?: "link" | "widget"; token?: string; maskedParentToken?: string; candidate?: "tab" | "dialog" | "accordion"; nativeButton: boolean;
  offscreen: boolean; menuItem?: "current" | "other"; blocked?: string; dataControl: boolean; inputAction?: "image" | "search"; branch: string; ancestors: string[] };
const clickPoints = [[.5, .5], [.25, .3], [.75, .3], [.25, .7], [.75, .7]];

/** 목록 카드에서 자식 버튼을 누르지 않는 클릭 좌표를 확인한다. 덮인 컨트롤은 건너뛴다. */
export function unobstructedPosition(target: Locator, timeout: number, expected?: ElementHandle<Element>) {
  return target.evaluate((element, { selector, points, expected }) => {
    if (expected && expected !== element) return;
    const { x, y, width, height } = element.getBoundingClientRect();
    for (const [across, down] of points) {
      const point = { x: width * across, y: height * down };
      const hit = document.elementFromPoint(x + point.x, y + point.y);
      if (hit?.closest(selector) === element) return point;
    }
    return undefined;
  }, { selector: elementSelector, points: clickPoints, expected }, { timeout });
}

/** DOM이 일부만 노출한 목록이 확인되면 그 근거를 수집한다. 목록 전체를 스크롤해 추측하지 않는다. */
export async function partialCollection(page: Page) {
  return withActiveSurface(page, surface => surface.evaluate(scope => [...document.querySelectorAll("[aria-rowcount],[aria-setsize]")].some((element) => {
    if (!scope.visible(element)) return false;
    if (element.hasAttribute("aria-rowcount")) {
      return Number(element.getAttribute("aria-rowcount")) > element.querySelectorAll('[role="row"],tr').length;
    }
    return Number(element.getAttribute("aria-setsize")) > (element.parentElement?.children.length ?? 0);
  })));
}

/** 캡처의 요소 인스턴스를 DOM 순서대로 수집한다. JSX 검증은 분석 프로세스에서 수행한다. */
export async function captureElements(page: Page, mask: string): Promise<BrowserElement[]> {
  return withActiveSurface(page, surface => page.locator(elementSelector).evaluateAll((nodes, { attribute, mask, scope, selector, points }) => {
    // Vite React의 알려진 루트 Fast Refresh 모듈만 인라인 런타임으로 허용한다.
    const refresh = /^import\s*\{\s*injectIntoGlobalHook\s*\}\s*from\s*["']\/@react-refresh["'];\s*injectIntoGlobalHook\(window\);\s*window\.\$RefreshReg\$\s*=\s*\(\)\s*=>\s*\{\s*\};\s*window\.\$RefreshSig\$\s*=\s*\(\)\s*=>\s*\(type\)\s*=>\s*type;\s*$/;
    const unverifiedScript = [...document.scripts].some((script) =>
      !script.src && ["", "module", "text/javascript"].includes(script.type) &&
      !(script.type === "module" && refresh.test(script.textContent?.trim() ?? "")));
    // 명시적으로 펼쳐진 탐색 영역의 일반 버튼도 격리 환경에서만 위젯 후보로 쓴다.
    const panels = new Set([...document.querySelectorAll('button[aria-expanded=true][aria-controls]')]
      .filter(el => scope.visible(el) && el.hasAttribute(attribute) && !el.matches(':disabled,[aria-disabled=true]'))
      .map(el => document.getElementById(el.getAttribute("aria-controls")!))
      .filter(el => el && scope.visible(el) && el.matches('nav,[role=navigation],[role=menu]')));
    const nativeListener = (item: Element) => [...item.attributes].some(({ name }) => /^on/i.test(name));
    // 순번은 재생에 쓰는 전체 DOM 기준이다. 활성 영역만 남긴 뒤 다시 번호를 매기지 않는다.
    return nodes.flatMap((element, index) => {
      if (!scope.active(element)) return [];
      const protectedControl = !!element.closest(mask);
      const redacted = protectedControl || !!element.querySelector(mask);
      // 자식만 가려진 버튼은 공개 선언 위치 비교에만 사용한다. 재생용 token은 계속 비운다.
      const maskedParentToken = redacted && !protectedControl && element instanceof HTMLButtonElement
        ? element.getAttribute(attribute) || undefined : undefined;
      const { x, y, width, height } = element.getBoundingClientRect();
      const visible = width > 0 && height > 0 && scope.visible(element);
      let offscreen = visible && (x < 0 || y < 0 || x + width > innerWidth || y + height > innerHeight);
      const input = element instanceof HTMLInputElement ? element : undefined;
      const imageAccept = input?.accept.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean) ?? [];
      // 숨겨진 입력은 실제 표시된 label과 연결될 때만 직접 조작할 수 있다. 카메라는 제외한다.
      const labelled = input?.labels && [...input.labels].some((label) => {
        const rect = label.getBoundingClientRect();
        return rect.width >= 8 && rect.height >= 8 && scope.visible(label);
      });
      const reachableInput = visible && !offscreen && width >= 8 && height >= 8 || labelled;
      const inputAction = input && !input.disabled && !input.readOnly && !redacted && !unverifiedScript &&
        !input.closest('form,[inert],[aria-disabled="true"],[aria-hidden="true"],[disabled]') && reachableInput
        ? input.type === "search" ? "search" as const :
          input.type === "file" && !input.hasAttribute("capture") && imageAccept.length &&
          imageAccept.every((item) => /^(?:image\/(?:\*|png|jpeg|webp)|\.(?:png|jpe?g|webp))$/.test(item)) &&
          imageAccept.some((item) => /^(?:image\/(?:\*|png)|\.png)$/.test(item)) ? "image" as const : undefined
        : undefined;
      if (!visible && !inputAction) return [];
      const nativeButton = element instanceof HTMLButtonElement && !element.disabled && !element.form;
      const dataControl = !redacted && visible && !unverifiedScript && !element.closest(
        'a,form,[inert],[aria-disabled="true"],[aria-hidden="true"],[disabled]') &&
        (nativeButton || element.matches('[role=button],[role=tab],[role=radio],[role=menuitem],[role=option],tr,[role=row],[data-storyboard-event]'));
      const ancestors: string[] = [];
      const branch = new Map<string, string>();
      // 반복 목록은 상태별 대표 하나를 유지하되 같은 JSX로 만든 탭·메뉴·토글은 각각 재생한다.
      if (element.matches('[role=tab],[role=radio],[role=menuitem],[role=option]') ||
          nativeButton && (element.hasAttribute("aria-pressed") || element.closest('nav,[role=navigation],[role=tablist],[role=menu]'))) {
        branch.set("control", String(index));
      }
      const candidate = nativeButton && element.getAttribute("role") === "tab" ? "tab" as const :
        nativeButton && element.getAttribute("aria-haspopup") === "dialog" ? "dialog" as const :
          nativeButton && element.hasAttribute("aria-expanded") && element.hasAttribute("aria-controls") ? "accordion" as const : undefined;
      let blocked: string | undefined;
      let fullPositionReason: string | undefined = visible ? undefined : "The element is not visible in the captured document.";
      let list: Element | undefined;
      let unsafeScroll = false;
      for (let parent: Element | null = element; parent && parent !== document.body; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        const fixed = ["sticky", "fixed"].includes(style.position);
        const clipped = /auto|scroll|overlay|hidden|clip/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight;
        const scrollable = parent !== element && clipped && /^(auto|scroll|overlay)$/.test(style.overflowY);
        if (fixed || clipped) {
          fullPositionReason = "A fixed, sticky, or clipped position cannot be mapped to the full page.";
          if (!list && fixed && !scrollable) unsafeScroll = true;
        }
        // 화면 안 좌표여도 목록 경계에서 잘릴 수 있다. 한 목록의 세로 스크롤로만 드러나는 버튼을 후보로 둔다.
        if (scrollable) {
          const rect = parent.getBoundingClientRect();
          const top = rect.top + parent.clientTop;
          const bottom = top + parent.clientHeight;
          if (list || top < -.5 || bottom > innerHeight + .5 || height > parent.clientHeight ||
              Math.abs(rect.height - (parent as HTMLElement).offsetHeight) >= 1) unsafeScroll = true;
          list = parent;
          if (visible && (y < top - .5 || y + height > bottom + .5)) offscreen = true;
        } else if (!list && clipped && parent !== element) {
          unsafeScroll = true;
        }
      }
      let ancestorListener = nativeListener(document.body) || nativeListener(document.documentElement);
      for (let parent: Element | null = element; parent && parent !== document.body; parent = parent.parentElement) {
        const token = parent.getAttribute(attribute);
        if (parent !== element && token) ancestors.push(token);
        if (nativeListener(parent)) ancestorListener = true;
        for (const key of ["data-state", "data-status", "data-variant", "aria-expanded", "aria-checked", "aria-pressed", "aria-selected"]) {
          const value = parent.getAttribute(key);
          if (!branch.has(key) && value && value.length <= 32) branch.set(key, value);
        }
      }
      const scrollBlocked = offscreen && (unsafeScroll || fullPositionReason && !list || width > innerWidth || height > innerHeight ||
        list && (x < 0 || x + width > innerWidth || document.documentElement.scrollHeight > innerHeight || !dataControl) ||
        element.closest("[aria-rowcount],[aria-setsize]"));
      // 모달 속성이 없는 전체 화면 팝업도 뒤쪽 버튼의 모든 클릭 지점을 가리면 재생 대상에서 뺀다.
      if (dataControl && !offscreen && !points.some(([a, b]) =>
          document.elementFromPoint(x + width * a, y + height * b)?.closest(selector) === element)) {
        blocked = "The interaction cannot be reached through the active surface.";
      }
      if ((nativeButton || dataControl) && (!visible || scrollBlocked)) {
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
      // 실제 클릭 직전에도 같은 활성 영역과 DOM 제약을 다시 확인한다.
      const link = element instanceof HTMLAnchorElement && !unverifiedScript && !redacted && !offscreen &&
        !ancestorListener && !element.closest('form,[inert],[aria-disabled=true i],[aria-hidden=true],[disabled],[contenteditable]') &&
        !element.matches('[download],[ping],[target]:not([target="_self"]),[aria-current=page]') &&
        !document.querySelector("base[target]") && element.origin === location.origin && element.href !== location.href &&
        !element.username && !element.password;
      const widget = dataControl && !blocked && !ancestorListener && !element.closest('[contenteditable],[aria-disabled=true i],label,[form]') &&
        !element.matches('input,textarea,select') && !(element instanceof HTMLButtonElement && element.form) &&
        (element.matches('[role=tab],[role=radio],[aria-expanded],[aria-pressed],[aria-haspopup=dialog],[aria-haspopup=menu]') ||
          nativeButton && panels.has(element.closest('nav,[role=navigation],[role=menu]')));
      return {
        probe: link ? "link" as const : widget ? "widget" as const : undefined,
        id: "element-" + (index + 1),
        name: redacted ? "Redacted element" :
          (element.getAttribute("aria-label") || element.getAttribute("title") || element.querySelector("svg title")?.textContent ||
            element.textContent || element.getAttribute("value") || element.localName).trim().replace(/\s+/g, " "),
        hintRole: redacted ? undefined : element.getAttribute("role") ||
          (element instanceof HTMLAnchorElement ? "link" : nativeButton ? "button" : undefined),
        maskedParentToken,
        token: redacted ? undefined : element.getAttribute(attribute) || undefined,
        href: !redacted && element instanceof HTMLAnchorElement ? URL.parse(element.href)?.href : undefined,
        directBlocked: element instanceof HTMLAnchorElement && nativeListener(element) || undefined,
        bounds: visible ? { x, y, width, height } : undefined,
        fullBounds: fullPositionReason ? undefined : { x: x + scrollX, y: y + scrollY, width, height },
        fullPositionReason,
        menuItem: !branch.has("control") ? undefined :
          element.matches('[aria-selected="true"],[aria-current="page"],[aria-current="step"],[aria-current="true"]')
            ? "current" as const : "other" as const,
        candidate,
        nativeButton,
        offscreen,
        blocked,
        dataControl: dataControl && !ancestorListener && !blocked,
        inputAction: ancestorListener ? undefined : inputAction,
        ancestors,
        branch: JSON.stringify([...branch].sort(([a], [b]) => a.localeCompare(b))),
      };
    });
  }, { attribute: sourceAttribute, mask, scope: surface, selector: elementSelector, points: clickPoints }));
}

/**
 * 자동 탐색 시 원래 DOM 노드를 붙잡고 문서 또는 단일 목록만 움직인다.
 * 같은 순번에 다른 행이 다시 렌더링되면 클릭하지 않는다. 같은 화면의 상태 변경 후에는 기존 목록 위치를 복원한다.
 */
export async function revealControl(page: Page, target: Locator, previous: BrowserElement, mask: string, timeout: number) {
  const handle = await target.elementHandle({ timeout });
  const scroll = await handle.evaluateHandle(async (element, { selector, index }) => {
    const parents: Element[] = [];
    for (let node = element.parentElement; node; node = node.parentElement) parents.push(node);
    const list = parents.find(node => node !== document.body && node.scrollHeight > node.clientHeight &&
      /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY)) ?? document.scrollingElement;
    if (!list || document.querySelectorAll(selector)[index] !== element) throw new Error("The scroll target changed.");
    const left = list.scrollLeft;
    const top = list.scrollTop;
    const height = list.scrollHeight;
    const viewport = list.clientHeight;
    const title = element.getAttribute("title");
    const url = location.href;
    const bounds = element.getBoundingClientRect();
    const doc = list === document.scrollingElement;
    const start = doc ? 0 : list.getBoundingClientRect().top + list.clientTop;
    list.scrollTo({ top: top + bounds.top + bounds.height / 2 - start - viewport / 2,
      left: doc && (bounds.left < 0 || bounds.right > innerWidth) ? left + bounds.left + (bounds.width - innerWidth) / 2 : left,
      behavior: "instant" });
    const settle = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    await settle();
    return {
      matches() {
        return url === location.href && title === element.getAttribute("title") &&
          document.querySelectorAll(selector)[index] === element && list.scrollHeight === height && list.clientHeight === viewport &&
          parents.every((node, i) => node === (i ? parents[i-1] : element).parentElement);
      },
      async restore() {
        if (location.href !== url || !list.isConnected) return;
        list.scrollTo({ left, top, behavior: "instant" });
        await settle();
      },
    };
  }, { selector: elementSelector, index: Number(previous.id.slice("element-".length)) - 1 });
  const current = (await captureElements(page, mask)).find(item => item.id === previous.id);
  if (!current || current.offscreen || current.blocked || current.probe !== previous.probe || current.token !== previous.token || current.branch !== previous.branch ||
      current.name !== previous.name || current.candidate !== previous.candidate || current.nativeButton !== previous.nativeButton ||
      current.dataControl !== previous.dataControl || JSON.stringify(current.ancestors) !== JSON.stringify(previous.ancestors) ||
      !await scroll.evaluate(session => session.matches())) {
    throw new Error("Bounded scrolling changed the control or revealed additional content.");
  }
  return {
    handle,
    restore: () => scroll.evaluate(session => session.restore()),
  };
}
