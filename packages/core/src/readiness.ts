import type { Locator, Page } from "playwright";
import type { AnalysisRun, CaptureReadiness, ReadinessSettings } from "./result.js";
import type { CaptureScenario } from "./result.js";
import { stateFingerprint } from "./state-fingerprint.js";
import { activeMatches, withActiveSurface } from "./active-surface.js";
import { routeLocation } from "./router-location.js";

export type PageReadiness = ReadinessSettings & { routeInventory?: AnalysisRun["routeInventory"]; loadingScripts?: () => boolean };

/** 해시 라우터의 명시적인 규칙이 있으면 우선하고, 나머지는 일반 경로 규칙과 공유한다. */
export function screenRuleFor(settings: PageReadiness, url: URL) {
  const route = routeLocation(url, settings.routeInventory);
  const hashRule = route !== url ? settings.screens.find(({ path }) =>
    path === "#" + route.pathname || path === "/#" + route.pathname) : undefined;
  return hashRule ?? settings.screens.find(({ path }) => path === route.pathname);
}

/** 재생 전후에 동일한 기준으로 선택자에 맞는 항목이 하나라도 보이는지 확인한다. */
export async function anyVisible(locator: Locator) {
  return withActiveSurface(locator.page(), async scope => (await activeMatches(locator, scope)).length > 0);
}

/** 마지막 캡처에 남기는 시간은 대기열과 준비 판정에서 동일하게 제외한다. */
export const readinessDeadline = (deadline: number) => deadline - 250;

/** 초기 진입과 클릭 후에 같은 준비 조건과 안정화 기준을 적용한다. */
export async function waitForReadiness(page: Page, settings: PageReadiness, errors: string[], deadline: number,
  expected?: CaptureScenario["steps"][number]["expect"], required: () => string[] = () => [], allowLoading = false,
  changedFrom?: string, actionUrl?: string, expanded?: { id: string; token: string; attribute: string }): Promise<CaptureReadiness> {
  const rule = screenRuleFor(settings, new URL(page.url()));
  let end = Math.min(Date.now() + (rule?.maxWaitMs ?? settings.maxWaitMs), readinessDeadline(deadline));
  let last = "";
  let stableSince = Date.now();
  let failures: string[] = [];
  while (Date.now() < end) {
    if (errors.length) return { status: "render-failed", reasons: [...errors], timedOut: false };
    let waitingForBody = false;
    const tick = Date.now();
    const loadingModule = !rule?.maxWaitMs && !allowLoading && settings.loadingScripts?.();
    try {
      failures = required();
      const layout = await withActiveSurface(page, async surface => {
        const layout = await surface.evaluate(({ visible, modal }, { metric, menu, allowLoading }) => {
          const elements = [...document.body.querySelectorAll("*")];
          // 완료율처럼 현재 값이 있는 진행 표시기는 화면이 준비된 뒤에도 남는다.
          const loading = [...document.querySelectorAll('[aria-busy="true"],progress:not([value])')].some(visible) ||
            [...document.querySelectorAll('[role=progressbar]:not([aria-valuenow]):not(progress[value])')].some(element =>
              visible(element) && !(metric && element.getAttribute("aria-valuetext")?.trim() && element.matches(metric)));
          const rectangles = elements.filter(visible).slice(0, 2000).map((element) => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return [x, y, width, height];
          });
          const chrome = 'nav,[role=navigation],[role=tablist],[role=banner],[role=contentinfo],[aria-hidden=true],[inert]';
          const media = 'img,video,canvas,svg,input,select,textarea,iframe';
          // 본문을 비활성화한 메뉴는 방금 누른 트리거와 실제 활성 메뉴 항목이 모두 있어야 한다.
          // 초기 진입의 빈 내비게이션이나 다른 페이지의 공통 메뉴는 본문으로 인정하지 않는다.
          const panel = menu && document.getElementById(menu.id);
          const openMenu = panel && panel.matches('nav,[role=navigation],[role=menu]') && visible(panel) &&
            elements.some(el => el.getAttribute(menu.attribute) === menu.token && visible(el) &&
              el.getAttribute("aria-expanded") === "true" && el.getAttribute("aria-controls") === menu.id) &&
            [...panel.querySelectorAll('button,a[href],[role=menuitem]')].some(el => visible(el) &&
              !el.matches(':disabled,[aria-disabled=true]') && (el.textContent?.trim() || el.getAttribute("aria-label")?.trim()));
          // 지문에서 제외하는 상태 안내만 보이는 동안은 본문이 아직 준비되지 않았다.
          // 실제 본문과 함께 남은 알림과 명시적으로 요청한 로딩 화면은 허용한다.
          const content = !!openMenu || elements.some((element) => visible(element) && !element.closest(chrome) &&
            (allowLoading || !element.closest('[role="status"]')) &&
            (!element.closest("header,footer") || element.closest("main,article,[role=main],dialog,[role=dialog]")) &&
            (element.matches(media) || [...element.childNodes].some((node) =>
              node.nodeType === Node.TEXT_NODE && node.textContent?.trim())));
          return { loading, rectangles, content, modal: Boolean(modal) };
        }, { allowLoading, metric: rule?.progressMetric, menu: actionUrl === page.url() ? expanded : undefined });
        // 같은 주소에서 준비된 본문 위로 대화상자가 열리면 활성 창의 내용과 도착 조건을 확인한다.
        // 읽기 실패와 로딩 조건은 대화상자에서도 계속 확인한다.
        const base = layout.modal && actionUrl === page.url() && layout.content
          ? undefined : rule;
        const shown = async (locator: Locator) => (await activeMatches(locator, surface)).length > 0;
        if (base?.content && !await shown(page.locator(base.content))) {
          failures.push("Screen content is not visible: " + base.content);
        }
        for (const selector of [...(base?.visible ?? []), ...(expected?.visible ?? [])]) {
          if (!await shown(page.locator(selector))) failures.push("Element is not visible: " + selector);
        }
        for (const selector of [...(rule?.hidden ?? []), ...(expected?.hidden ?? [])]) {
          if (await shown(page.locator(selector))) failures.push("Loading element is still visible: " + selector);
        }
        for (const text of [...(base?.text ?? []), ...(expected?.text ?? [])]) {
          if (!await shown(page.getByText(text, { exact: true }))) failures.push("Text is not visible: " + text);
        }
        return layout;
      });
      if (layout.loading && !allowLoading) failures.push("A loading indicator is visible.");
      if (!layout.content && !rule?.content && !expected?.visible?.length && !expected?.text?.length) {
        waitingForBody = true;
        failures.push("No screen content is visible outside navigation or page chrome.");
      }
      const fingerprint = await stateFingerprint(page);
      if (fingerprint === changedFrom) failures.push("The click did not produce a distinct screen state.");
      const current = fingerprint + JSON.stringify(layout.rectangles);
      // 필수 데이터가 도착하기 전의 정적인 화면은 안정화 시간에 넣지 않는다.
      if (current !== last || failures.length) {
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
    // 초기 문서 탐색 중 본문이 없고 스크립트가 전송 중인 시간만 분리한다.
    // 화면별 명시적 제한과 전체 실행 마감은 유지한다.
    if (loadingModule && waitingForBody && settings.loadingScripts?.()) {
      end = Math.min(end + Date.now() - tick, readinessDeadline(deadline));
    }
  }
  if (errors.length) return { status: "render-failed", reasons: [...errors], timedOut: false };
  return failures.length
    ? { status: "condition-unmet", reasons: failures, timedOut: true }
    : { status: "timeout", reasons: ["DOM and layout did not settle before the configured wait expired."], timedOut: true };
}
