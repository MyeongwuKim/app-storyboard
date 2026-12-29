import type { Browser, Page } from "playwright";
import { withActiveSurface } from "./active-surface.js";
import { elementSelector } from "./capture-elements.js";
import { stateFingerprint } from "./state-fingerprint.js";
import type { ScreenElement } from "./result.js";

type ScrollCapture = { fullImage?: Buffer; scrollRegions?: number; scrollCaptureIssue?: "limit" | "unstable" | "unsupported" };
type Strip = { image: Buffer; y: number; height: number };
const maxShots = 32;
const maxHeight = 16_000;

/** 앱에는 스크린샷을 전달하지 않는다. 로그인 세션이 없는 빈 페이지에서 마스킹된 PNG의 행만 이어 붙인다. */
async function joinStrips(browser: Browser, strips: Strip[], width: number, height: number) {
  const page = await browser.newPage({ serviceWorkers: "block" });
  try {
    const png = await page.evaluate(async ({ parts, width, height }) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d")!;
      let offset = 0;
      for (const part of parts) {
        const image = new Image();
        image.src = "data:image/png;base64," + part.data;
        await image.decode();
        if (image.width !== width || part.y < 0 || part.y + part.height > image.height) throw new Error("Capture bounds changed.");
        ctx.drawImage(image, 0, part.y, width, part.height, 0, offset, width, part.height);
        offset += part.height;
      }
      if (offset !== height) throw new Error("Incomplete scroll capture.");
      return canvas.toDataURL("image/png").split(",")[1];
    }, { parts: strips.map(({ image, y, height }) => ({ data: image.toString("base64"), y, height })), width, height });
    return Buffer.from(png, "base64");
  } finally {
    await page.close();
  }
}

/**
 * 문서 높이와 무관하게 실제 화면 안에서 세로로 스크롤되는 목록을 찾는다.
 * 뷰포트 원본과 클릭 좌표를 유지하고, 겹쳐 찍은 구간의 중앙에서 잘라 전체 캡처 좌표를 따로 만든다.
 */
export async function captureScrollRegions(browser: Browser, page: Page, image: Buffer, elements: ScreenElement[],
  mask: string, fingerprint: string, deadline: number, longPage: boolean, redact: () => Promise<void>): Promise<ScrollCapture> {
  const width = image.readUInt32BE(16);
  const height = image.readUInt32BE(20);
  const session = await withActiveSurface(page, surface => surface.evaluateHandle((scope, { selector, mask }) => {
    const nodes = [...document.body.querySelectorAll<HTMLElement>("*")];
    const candidates = nodes.filter(el => {
      if (el.clientHeight < 2 || el.scrollHeight <= el.clientHeight + 1 || !/^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY) ||
          el.matches("textarea,select,input") || !scope.visible(el) || el.closest(mask)) return false;
      const rect = el.getBoundingClientRect();
      // 포털로 열린 레이어가 뒤의 목록을 덮은 경우 뒷면까지 확장하지 않는다.
      return [.5, .2, .8].some(x => [.5, .12, .88].some(y => el.contains(
        document.elementFromPoint(rect.left + x * rect.width, rect.top + y * rect.height))));
    });
    const controls = [...document.querySelectorAll(selector)];
    const regions = candidates.map(el => {
      const rect = el.getBoundingClientRect();
      const top = Math.round(rect.top + el.clientTop);
      const bottom = top + el.clientHeight;
      const left = rect.left + el.clientLeft;
      const right = left + el.clientWidth;
      const max = el.scrollHeight - el.clientHeight;
      const original = el.scrollTop;
      const sticky = [...el.querySelectorAll("*")].filter(node => getComputedStyle(node).position === "sticky")
        .reduce((sum, node) => sum + node.getBoundingClientRect().height, 0);
      const step = Math.floor(Math.min(el.clientHeight * .75, el.clientHeight - 2 * sticky - 2));
      // 전체 폭의 행을 연결하므로 끝을 덮은 푸터와 같은 높이에 놓인 별도 패널을 검사한다.
      const edgesVisible = [top + 1, bottom - 1].every(y =>
        el.contains(document.elementFromPoint((left + right) / 2, y)));
      const adjacent = nodes.filter(node => {
        if (el.contains(node) || node.contains(el)) return false;
        const box = node.getBoundingClientRect();
        const y = (Math.min(box.bottom, bottom) + Math.max(box.top, top)) / 2;
        if (box.bottom <= top || box.top >= bottom || !box.width || !box.height ||
            !scope.visible(node) || !node.matches(selector + ",img,canvas,svg,video") &&
            ![...node.childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.textContent?.trim())) return false;
        const x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2;
        const hit = document.elementFromPoint(x, y);
        return node.contains(hit) && !el.contains(hit);
      }).map(node => ({node, top: node.getBoundingClientRect().top}));
      const valid = edgesVisible && top >= 0 && bottom <= innerHeight && step > 0 && rect.width >= 1 &&
        Math.abs(rect.height - el.offsetHeight) < 1 && original >= 0 && original <= max;
      return { el, left, right, top, bottom, max, original, step, valid, adjacent };
    }).sort((a,b) => a.top - b.top);
    const settle = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    // 목록 뒤의 항목은 DOM 좌표가 헤더나 배경 위에 놓일 수 있다. 원본 이미지에서 보이는 부분만 선택한다.
    function visiblePart(control: Element) {
      if (!scope.visible(control) || control.closest(mask) || control.querySelector(mask)) return null;
      const rect = control.getBoundingClientRect();
      let left = Math.max(0, rect.left);
      let right = Math.min(innerWidth, rect.right);
      let top = Math.max(0, rect.top);
      let bottom = Math.min(innerHeight, rect.bottom);
      for (const region of regions) {
        if (!region.el.contains(control)) continue;
        left = Math.max(left, region.left);
        right = Math.min(right, region.right);
        top = Math.max(top, region.top);
        bottom = Math.min(bottom, region.bottom);
      }
      if (top >= bottom || left >= right) return null;
      const width = right - left, height = bottom - top;
      const hit = [.1,.5,.9].every(y => [.5,.25,.75].some(x =>
        document.elementFromPoint(left + width * x, top + height * y)?.closest(selector) === control));
      if (!hit) return null;
      return { x: left, y: top, width, height };
    }
    return {
      regions: regions.map(({el, adjacent, ...region}) => region),
      viewport: () => controls.map(visiblePart),
      // 고정 포털의 형제 헤더·푸터만 옮긴다. 가려진 배경 조작을 전면 버튼에 겹치지 않는다.
      outside: controls.flatMap((control, i) => {
        if (regions.some(r => r.el.contains(control)) || !scope.visible(control) || control.closest(mask) || control.querySelector(mask)) return [];
        const { x,y,width,height } = control.getBoundingClientRect();
        return control.contains(document.elementFromPoint(x + width / 2,y + height / 2)) ? ["element-" + (i + 1)] : [];
      }),
      async move(index: number, offset: number) {
        const {el, max, top, bottom, left, right, original, adjacent} = regions[index];
        el.scrollTo({ top: offset, behavior: "instant" });
        await settle();
        if (!el.isConnected || Math.abs(el.scrollTop - offset) > .5 || el.scrollHeight - el.clientHeight !== max ||
            Math.round(el.getBoundingClientRect().top + el.clientTop) !== top || el.clientHeight !== bottom - top) return;
        // 포털 툴팁처럼 목록을 따라 움직인 경우만 허용한다. 고정된 다른 패널은 두 번 그려질 수 있다.
        if (adjacent.some(item => !item.node.isConnected ||
          Math.abs(item.node.getBoundingClientRect().top - item.top + offset - original) > 1)) return false;
        const positions: { id: string; x: number; y: number; width: number; height: number }[] = [];
        for (const [i, control] of controls.entries()) {
          if (!el.contains(control) || !scope.visible(control) || control.closest(mask) || control.querySelector(mask)) continue;
          const {x,y,width,height} = control.getBoundingClientRect();
          const middle = y + height / 2;
          if (middle < top || middle >= bottom || !control.contains(document.elementFromPoint(x + width / 2, middle))) continue;
          const start = Math.max(x, left);
          const end = Math.min(x + width, right);
          if (end > start) positions.push({ id: "element-" + (i + 1), x: start, y, width: end - start, height });
        }
        return positions;
      },
      async restore(index: number) {
        const {el,original} = regions[index];
        el.scrollTo({ top: original, behavior: "instant" });
        await settle();
        return el.isConnected && Math.abs(el.scrollTop - original) <= .5;
      },
    };
  }, {selector: elementSelector, mask}));
  try {
    const regions = await session.evaluate(s => s.regions);
    if (!regions.length) return {};
    const viewport = await session.evaluate(s => s.viewport());
    for (const element of elements) {
      const index = Number(element.id.slice("element-".length)) - 1;
      element.viewportClip = viewport[index] ?? null;
    }
    // 교차하는 스크롤 영역, 가상화로 길이가 변한 목록, 지나치게 긴 화면은 완전한 이미지로 저장하지 않는다.
    if (longPage || regions.some((region, i) => !region.valid || i > 0 && regions[i-1].bottom > region.top)) {
      return { scrollCaptureIssue: "unsupported" };
    }
    const total = height + regions.reduce((sum, region) => sum + region.max, 0);
    const shots = regions.reduce((sum, region) => sum + Math.ceil(region.max / region.step) + 1, 0);
    if (shots > maxShots || total > maxHeight || total * width > 24_000_000) return { scrollCaptureIssue: "limit" };
    const positions = new Map<string, NonNullable<ScreenElement["bounds"]>>();
    const fixed = new Set(await session.evaluate(s => s.outside));
    const strips: Strip[] = [];
    const locator = page.locator(mask);
    let priorBottom = 0;
    let extra = 0;
    for (const [index, { top, bottom, max, step }] of regions.entries()) {
      if (top > priorBottom) strips.push({image, y: priorBottom, height: top - priorBottom});
      const count = Math.ceil(max / step);
      const offsets = Array.from({ length: count + 1 }, (_, i) => Math.round(max * i / count));
      let restored = false;
      try {
        for (const [i, offset] of offsets.entries()) {
          if (deadline - Date.now() < 500) return { scrollCaptureIssue: "limit" };
          const measured = await session.evaluate((s, args) => s.move(args.index, args.offset), {index, offset});
          if (measured === false) return { scrollCaptureIssue: "unsupported" };
          if (!measured || await stateFingerprint(page) !== fingerprint) return {scrollCaptureIssue: "unstable"};
          await redact();
          const tile = await page.screenshot({type:"png", scale:"css", animations:"disabled", mask:[locator],
            maskColor:"#d8d8e2", timeout: Math.max(1, Math.min(5000, deadline - Date.now()))});
          const cut = (a: number, b: number) => Math.round((top + bottom + a + b) / 2);
          const start = i ? cut(offsets[i-1], offset) - offset : top;
          const end = i < count ? cut(offset, offsets[i+1]) - offset : bottom;
          strips.push({image: tile, y: start, height: end - start});
          for (const {id, x, y, width, height} of measured) {
            if (y + height / 2 >= start && y + height / 2 < end) positions.set(id, {x,y:y + offset + extra,width,height});
          }
        }
      } finally {
        restored = await session.evaluate((s, index) => s.restore(index), index);
      }
      if (!restored || await stateFingerprint(page) !== fingerprint) return {scrollCaptureIssue: "unstable"};
      priorBottom = bottom;
      extra += max;
    }
    if (height > priorBottom) strips.push({image, y: priorBottom, height: height - priorBottom});
    const fullImage = await joinStrips(browser, strips, width, total);
    for (const element of elements) {
      const rect = element.bounds;
      if (!rect) continue;
      const measured = positions.get(element.id);
      const outside = regions.every(r => rect.y + rect.height <= r.top || rect.y >= r.bottom);
      const delta = regions.reduce((sum,r) => sum + (r.bottom <= rect.y ? r.max : 0), 0);
      element.fullBounds = measured ?? (outside && fixed.has(element.id) ? { ...rect, y: rect.y + delta } : undefined);
      element.fullPositionReason = element.fullBounds ? undefined : "A fixed, sticky, or clipped position cannot be mapped to the full page.";
    }
    return { fullImage, scrollRegions: regions.length };
  } catch {
    return {scrollCaptureIssue: Date.now() >= deadline ? "limit" : "unstable"};
  } finally {
    await session.dispose();
  }
}
