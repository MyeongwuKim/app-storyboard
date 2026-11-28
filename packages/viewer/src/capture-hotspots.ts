import type { Capture, ScreenElement } from "@app-storyboard/core/result";

/** 같은 PNG 좌표를 보드와 상세 패널의 표시 크기에 맞춰 변환한다. */
export function hotspotStyle(capture: Capture, bounds?: ScreenElement["bounds"]) {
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
