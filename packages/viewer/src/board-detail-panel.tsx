import { useText } from "./language.js";
import { useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";

const minWidth = 340;
const initialWidth = 500;

/** 화면 선택을 유지한 채 패널을 접고 펼치며, 넓은 뷰에서는 마우스와 방향키로 너비를 조절한다. */
export function useBoardDetailPanel() {
  const t = useText();
  const [collapsed, setCollapsed] = useState(false);
  const [width, setWidth] = useState(initialWidth);
  const drag = useRef<{ x: number; width: number }>(null);
  function resize(next: number) {
    setWidth(Math.round(Math.max(minWidth, Math.min(window.innerWidth - 310, next))));
  }
  return {
    collapsed,
    expand: () => setCollapsed(false),
    style: { "--detail-width": width + "px" } as CSSProperties,
    render: (content: ReactNode) => <>
      {collapsed ? <button type="button" className="expand-board-detail" aria-label={t("Expand code panel", "상세 패널 펼치기")}
        onClick={() => setCollapsed(false)}>‹</button> : <div className="board-detail-resize" role="separator" tabIndex={0}
        aria-label={t("Resize code panel", "상세 패널 너비 조절")} aria-orientation="vertical" aria-valuemin={minWidth}
        aria-valuemax={Math.max(minWidth, window.innerWidth - 310)} aria-valuenow={Math.min(width, Math.max(minWidth, window.innerWidth - 310))}
        onPointerDown={(event) => {
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { x: event.clientX, width: event.currentTarget.nextElementSibling?.getBoundingClientRect().width ?? width };
        }}
        onPointerMove={(event) => { if (drag.current) resize(drag.current.width + drag.current.x - event.clientX); }}
        onLostPointerCapture={() => { drag.current = null; }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          resize((event.currentTarget.nextElementSibling?.getBoundingClientRect().width ?? width) + (event.key === "ArrowLeft" ? 32 : -32));
        }} />}
      <div className="board-detail-panel" hidden={collapsed}>
        <button type="button" className="collapse-board-detail" aria-label={t("Collapse code panel", "상세 패널 접기")} onClick={() => setCollapsed(true)}>›</button>
        {content}
      </div>
    </>,
  };
}
