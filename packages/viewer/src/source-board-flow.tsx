import type { BoardAction, BoardImage, SourceBoard } from "@app-storyboard/core/board-model";
import { useText } from "./language.js";
import { at, pageIndex, surfaceKey } from "./source-board-index.js";

export function useImageStatus(image?: BoardImage) {
  const t = useText();
  if (image?.kind === "capture") return t("Screen capture", "실제 캡처");
  const status = image?.status ?? (image?.file ? image.kind === "example" ? "example" : "original" : "structure");
  return {
    original: t("Original render", "원본 렌더링"), example: t("Example data", "예시 데이터"),
    partial: t("Partial render", "부분 렌더링"), structure: t("Source only", "소스 구조"),
    prerequisite: t("Missing prerequisites", "전제 조건 부족"), external: t("Unsupported", "외부 기능 미지원"),
    failed: t("Render failed", "렌더링 실패"), unattempted: t("Not attempted", "미시도"),
  }[status];
}

/** 좌표를 관측하지 않은 동작은 소스 라벨을 연결선에 붙인다. 닫기는 해당 대상과 연결된 경우에만 복귀로 그린다. */
export function InternalFlow({ board, id, dismiss }: {board: SourceBoard; id: string; dismiss: () => void}) {
  const t = useText();
  const page = board.pages.find(p => p.id === id)!;
  const group = pageIndex(board, page);
  const surfaces = new Map<string, BoardAction[]>();
  const state: BoardAction[] = [];
  for (const a of group.actions) {
    if (a.target && (a.kind === "open" || a.kind === "close")) {
      const key = surfaceKey(group, a);
      const set = surfaces.get(key) ?? [];
      set.push(a);
      surfaces.set(key, set);
    } else if (["state", "input", "back"].includes(a.kind)) state.push(a);
  }
  const label = (a: BoardAction) => <details key={a.id}>
    <summary>{a.label} {a.condition && <small>{a.condition}</small>}</summary>
    <code>{at(a.source)}</code>
    {a.handler && <code>↳ {at(a.handler)}</code>}
    {a.via?.map((ref,i) => <code key={i}>↳ {at(ref)}</code>)}
  </details>;
  return <aside className="sb-internal nodrag nowheel" aria-label={t("Internal flows","화면 내부 흐름")}>
    <header><div><strong>{page.name}</strong><br/><small>{t("Source · not executed", "소스 근거 · 실제 실행 미검증")}</small></div>
      <button onClick={dismiss}>{t("Collapse","접기")}</button></header>
    <p>{page.layouts.map(k=>group.byId.get(k)?.name).filter(Boolean).join(" › ")}</p>
    {[...surfaces].map(([key, rows]) => {
      const enter = rows.filter(a => a.kind === "open"), exit = rows.filter(a => a.kind === "close");
      return <section key={key}>
        <b>{page.path}</b>
        <div>{enter.length ? enter.map(label) : t("Opening unresolved","열기 미확인")}</div>
        <b>{rows[0].target}</b>
        <div>{exit.length ? exit.map(label) : t("Closing unresolved","닫기 미확인")}</div>
        <b>{exit.length ? page.path : "?"}</b>
      </section>;
    })}
    <h4>{t("Local state and history","내부 상태와 뒤로 가기")} · {state.length}</h4>
    {state.map(a => <article key={a.id}>{label(a)}<b>→ {a.kind === "back" ? t("Previous screen","이전 화면") : a.target ?? t("Unresolved","미확인")}</b></article>)}
    {!!group.insight?.flows.length && <h4>{t("AI inference","AI 추론")}</h4>}
    {group.insight?.flows.map((f,i)=><article key={i}>{f.label} → {f.target ?? "?"}</article>)}
  </aside>;
}
