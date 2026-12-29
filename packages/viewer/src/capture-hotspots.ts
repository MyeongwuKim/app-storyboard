import type { Capture, ScreenElement } from "@app-storyboard/core/result";

/** 이전 캡처에는 잘림 정보가 없다. 명시적으로 가려진 요소에는 원래 좌표를 사용하지 않는다. */
export function viewportPosition(element: ScreenElement) {
  return element.viewportClip === undefined ? element.bounds : element.viewportClip;
}

/** 같은 PNG 좌표를 보드와 상세 패널의 표시 크기에 맞춰 변환한다. */
export function hotspotStyle(capture: Capture, bounds?: ScreenElement["bounds"] | null) {
  if (!bounds) return;
  const { x, y, width, height } = bounds;
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const right = Math.min(capture.width, x + width);
  const bottom = Math.min(capture.height, y + height);
  if (left >= right || top >= bottom) return;
  return { left: `${100 * left / capture.width}%`, top: `${100 * top / capture.height}%`,
    width: `${100 * (right - left) / capture.width}%`, height: `${100 * (bottom - top) / capture.height}%` };
}
