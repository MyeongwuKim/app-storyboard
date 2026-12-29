import { useEffect, useRef } from "react";
import { isReturn } from "./flow-graph.js";
import type { BoardFrame, BoardTransition } from "./flow-graph.js";
import type { PageMode } from "./flow-pages.js";
import { useText } from "./language.js";
import "./flow-view.css";

/** 전체 카드, 관측 중심 흐름, 상세 전환을 전환하고 선택한 화면과 직접 연결된 동작만 표시한다. */
export function FlowViewControls({ mode, change, focus, inspect, frames }: {
  mode: PageMode; change: (next: PageMode) => void;
  focus: string; inspect: (id: string) => void; frames: BoardFrame[];
}) {
  const t = useText();
  const modes = { structure: t("Structure", "전체 구조"), flow: t("Main flow", "주요 흐름"), detail: t("Details", "상세 상태") };
  return <nav className="flow-view" aria-label={t("Storyboard view", "스토리보드 보기")}>
    <div className="flow-modes">
      {(["structure","flow","detail"] as const).map(key =>
        <button type="button" key={key} aria-pressed={mode === key} onClick={() => change(key)}>{modes[key]}</button>)}
    </div>
    <select aria-label={t("Focus connections", "연결 집중 보기")} value={focus} onChange={event => inspect(event.currentTarget.value)}>
      <option value="">{t("Focus connections", "연결 집중 보기")}</option>
      {frames.map(frame => <option key={frame.id} value={frame.id}>{frame.title} · {frame.path} · {frame.state.id}</option>)}
    </select>
    {focus && <button type="button" className="leave-focus" onClick={() => inspect("")}>{t("Clear focus", "집중 해제")}</button>}
  </nav>;
}

/** 같은 두 카드 사이의 선을 골라도 실제 출발·도착 상태마다 클릭 증거를 따로 확인할 수 있다. */
export function ActionChoices({ actions, byId, choose, close }: {
  actions: BoardTransition[]; byId: Map<string, BoardFrame>; choose: (action: BoardTransition) => void; close: () => void;
}) {
  const t = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  function name(id:string) {
    const frame = byId.get(id);
    return frame ? [frame.title,frame.path,frame.state.id].join(" · ") : id;
  }
  return <dialog className="flow-actions" ref={dialog} onClose={close} aria-label={t("Choose an action", "동작 선택")}>
    <header><strong>{t("Choose an action", "동작 선택")} ({actions.length})</strong>
      <button type="button" onClick={close} aria-label={t("Close actions", "동작 목록 닫기")}>×</button>
    </header>
    {actions.map(edge => <button type="button" key={edge.id} onClick={() => choose(edge)}>
      <strong>{edge.observed ? isReturn(edge) ? t("Return", "복귀") : t("Verified", "검증 완료") : t("Unverified", "미검증")} · {edge.label}</strong>
      <span>{name(edge.actualFrom ?? edge.from)} → {name(edge.actualTo ?? edge.to)}</span>
    </button>)}
  </dialog>;
}
