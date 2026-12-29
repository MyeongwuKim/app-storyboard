import type { JSHandle, Locator, Page } from "playwright";

/** DOM은 그대로 두고, 같은 시점의 활성 영역 판정을 브라우저 안에서 공유한다. */
function activeSurface() {
  const enabled = (element: Element) => !element.closest('[inert],[aria-hidden="true" i],[hidden]');
  const rendered = (element: Element) =>
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && element.getClientRects().length > 0;
  const dialogs = [...document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]')]
    .filter(element => enabled(element) && rendered(element)).reverse();
  // showModal로 열린 최상위 레이어를 우선하고 그 안에 중첩된 대화상자까지 좁힌다.
  const topLayer = dialogs.find(element => element.matches(":modal"));
  // role=dialog만 있는 비모달 창은 다른 활성 컨트롤을 차단하지 않는다.
  const modal = dialogs.find(element => (!topLayer || topLayer.contains(element)) &&
    element.matches(':modal,[aria-modal="true"]'));
  const dialog = dialogs.find(element => !modal || modal.contains(element));
  const active = (element: Element) => (!modal || modal.contains(element)) && enabled(element);
  const visible = (element: Element) => active(element) && rendered(element);
  return { active, visible, dialog, modal };
}

type Surface = JSHandle<ReturnType<typeof activeSurface>>;

export async function withActiveSurface<T>(page: Page, read: (surface: Surface) => Promise<T>) {
  const surface = await page.evaluateHandle(activeSurface);
  try {
    return await read(surface);
  } finally {
    await surface.dispose();
  }
}

/** 필터 적용 전의 순번을 유지해 선택자가 같은 두 컨트롤을 바꿔 누르지 않는다. */
export async function activeMatches(locator: Locator, surface: Surface) {
  const visible = locator.filter({ visible: true });
  const indexes = await visible.evaluateAll((matches, scope) =>
    matches.flatMap((element, index) => scope.visible(element) ? [index] : []), surface);
  return indexes.map(index => visible.nth(index));
}

/** 늦게 활성화되는 컨트롤은 기다리되, 여러 개가 활성화되면 임의로 고르지 않는다. */
export async function activeControl(page: Page, selector: string, timeout: number) {
  const locator = page.locator(selector);
  const end = Date.now() + timeout;
  for (;;) {
    const matches = await withActiveSurface(page, surface => activeMatches(locator, surface));
    if (matches.length === 1) return matches[0];
    const remaining = end - Date.now();
    if (matches.length > 1 || remaining <= 0) {
      // 계획 복구에 필요한 선택자만 남기고 브라우저에서 읽은 요소 내용은 포함하지 않는다.
      throw new Error(`The scenario locator ${selector} matched ${matches.length} active controls. Expected exactly one.`);
    }
    await page.waitForTimeout(Math.min(50, remaining));
  }
}
