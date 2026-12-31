import { useMemo, useRef, useState } from "react";
import type { BoardPage, SourceBoard } from "@app-storyboard/core/board-model";
import { LanguagePicker, useText } from "./language.js";
import { at, pageIndex, sharedLinks } from "./source-board-index.js";
import { SourceMap } from "./source-board-map.js";
import { PageDetails } from "./source-board-details.js";
import "./source-board.css";

function AnalysisInfo({ board }: { board: SourceBoard }) {
  const t = useText();
  const ref = useRef<HTMLDialogElement>(null);
  const { usage } = board;
  return <>
    <button className="sb-info" onClick={() => ref.current?.showModal()}>
      {t("Analysis", "분석 정보")} · AI {board.insights.length}
    </button>
    <dialog ref={ref} className="coverage-panel sb-report">
      <header><h2>{t("Analysis", "분석 정보")}</h2>
        <button type="button" aria-label={t("Close","닫기")} onClick={() => ref.current?.close()}>×</button>
      </header>
      <div className="coverage-body">
        <p>{t("Source relationships and AI interpretations are not browser-verified.",
          "소스 관계와 AI 해석은 브라우저에서 실행 검증되지 않았습니다.")}</p>
        {usage && <section>
          <h3>AI</h3>
          <p>{t("Calls","호출")} {usage.calls} · {t("Cache hits","캐시 사용")} {usage.cached}</p>
          <p>{t("Input tokens","입력 토큰")} {usage.input?.toLocaleString() ?? "—"} · {t("Output tokens","출력 토큰")} {usage.output?.toLocaleString() ?? "—"}</p>
        </section>}
        {board.graph.truncated && <p>{t("Component graph truncated", "컴포넌트 분석 한도 도달")}</p>}
        {board.notes.map((note, i) => <p key={i}>{note}</p>)}
        {board.images.length > 0 && <section><h3>{t("Screens & previews", "화면과 미리보기")}</h3>
          {board.images.map((img,i) => <p key={i}>
            {img.file ? <a href={"/" + img.file} target="_blank" rel="noreferrer">{img.title}</a> : img.title} · {img.kind} {img.variant} {img.reason}
          </p>)}
        </section>}
      </div>
    </dialog>
  </>;
}

/** 전체 구조는 라우터 경로 단위로 유지한다. 직접 선택한 페이지의 조건과 내부 상태는 상세 패널에서만 펼친다. */
export function SourceBoardView({ board }: { board: SourceBoard }) {
  const t = useText();
  const links = useMemo(() => sharedLinks(board), [board]);
  const [query, setQuery] = useState("");
  const [selected, select] = useState(links[0]?.page ?? board.pages.find(page => !page.redirect) ?? board.pages[0]);
  const [detail, setDetail] = useState(false);
  const group = useMemo(() => selected && pageIndex(board, selected), [board, selected]);
  const matching = board.pages.filter(page => (page.name + " " + page.path).toLowerCase().includes(query.trim().toLowerCase()));
  function open(next: BoardPage) {
    select(next);
    setDetail(true);
  }
  const count = board.pages.filter(page => !page.redirect).length;
  const redirects = matching.filter(page => page.redirect);
  const item = (page: BoardPage) => <button key={page.id} aria-current={detail && page.id === selected.id ? "page" : undefined}
    onClick={() => open(page)}><strong>{page.name}</strong><code>{page.path}{page.redirect && " → " + page.redirect}</code></button>;
  return <main className="workspace sb">
    <header className="workspace-header">
      <div className="workspace-name">
        <span className="workspace-mark" aria-hidden="true"><i /><i /><i /></span>
        <div><h1>{t("Source storyboard", "소스 스토리보드")}</h1><p>{board.name}</p></div>
      </div>
      <div className="workspace-summary">
        <span>{t("Pages", "페이지")} {count}</span>
        {count < board.pages.length && <span>{t("Redirects", "리디렉션")} {board.pages.length - count}</span>}
        <span>{t("Components", "컴포넌트")} {board.graph.components.length}</span>
        <span>{t("Actions","동작")} {board.actions.length}</span>
      </div>
      <AnalysisInfo board={board} />
      <LanguagePicker />
    </header>
    {group ? <div className="sb-work">
      <div className="sb-tools">
        <nav className="sb-switch">
          <button aria-pressed={!detail} onClick={() => setDetail(false)}>{t("Map", "전체 구조")}</button>
          <button aria-pressed={detail} onClick={() => setDetail(true)}>{t("Details", "화면 상세")}</button>
        </nav>
        <select className="sb-mobile" aria-label={t("Page", "페이지")} value={selected.id}
          onChange={e => open(board.pages.find(page => page.id === e.target.value)!)}>
          {board.pages.map(page => <option value={page.id} key={page.id}>{page.name} · {page.path}{page.redirect && " → " + page.redirect}</option>)}
        </select>
        {links.length > 0 && <nav className="sb-tabs" aria-label={t("Shared navigation", "공통 내비게이션")}>
          <small>{t("Shared", "공통 메뉴")}</small>
          {links.map(({action, page}) => <button key={action.id} title={page.path + " · " + at(action.source)}
            aria-current={detail && page.id === selected.id ? "page" : undefined} onClick={() => open(page)}>{action.label}</button>)}
        </nav>}
      </div>
      <aside className="sb-pages">
        <input type="search" placeholder={t("Find a page or path", "페이지·경로 검색")}
          aria-label={t("Page search", "페이지 검색")} value={query} onChange={e => setQuery(e.target.value)} />
        {!matching.length && <small>{t("No matching pages", "일치하는 페이지가 없습니다")}</small>}
        {matching.filter(page => !page.redirect).map(item)}
        {!!redirects.length && <details open={!!query || !count}>
          <summary>{t("Redirects", "리디렉션")} · {redirects.length}</summary>
          {redirects.map(item)}
        </details>}
      </aside>
      {detail ? <PageDetails group={group} key={selected.id} open={open} /> : <SourceMap board={board} selected={selected} open={open} />}
    </div> : <p className="sb-empty">{t("No registered pages found.", "등록 페이지를 확인하지 못했습니다.")} {board.notes.join(" ")}</p>}
  </main>;
}
