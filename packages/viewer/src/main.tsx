import type { CombinedRoutes } from "@app-storyboard/core/exploration-stats";
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { AnalysisRun } from "@app-storyboard/core/result";
import type { SourceBoard } from "@app-storyboard/core/board-model";
import { SourceBoardView } from "./source-board.js";
import { initialLanguage, LanguageProvider, roleLabel, useText } from "./language.js";
import { AdditionalAnalysis } from "./additional-analysis.js";
import { Storyboard } from "./storyboard.js";
import "@xyflow/react/dist/style.css";
import "./styles.css";

const root = createRoot(document.getElementById("root")!);

type SavedRun = { id: string; session?: AnalysisRun["session"]; sessionRole?: string; combined?: CombinedRoutes };


async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** 선택한 실행의 결과를 받은 뒤 캔버스를 교체한다. 새 결과를 읽지 못하면 현재 실행을 유지한다. */
function SavedStoryboard({ runs, first }: { runs: SavedRun[]; first: AnalysisRun }) {
  const t = useText();
  const sessionLabels = { guest: t("Guest", "비로그인"), "storage-state": t("Test session", "로그인 (테스트)") };
  const [active, setActive] = useState({ id: initialRun(runs).id, run: first, focusPicker: false });
  const [pendingId, setPendingId] = useState<string>();
  const [error, setError] = useState<string>();
  const request = useRef<AbortController>(null);

  async function switchRun(id: string, picker: HTMLSelectElement) {
    request.current?.abort();
    setError(undefined);
    setPendingId(id === active.id ? undefined : id);
    if (id === active.id) return;

    const controller = new AbortController();
    request.current = controller;
    try {
      const run = await fetchJson<AnalysisRun>(`/runs/${id}/result.json`, controller.signal);
      if (!controller.signal.aborted) {
        const url = new URL(location.href);
        if (id === runs[0].id) url.searchParams.delete("run");
        else url.searchParams.set("run", id);
        url.searchParams.delete("frame");
        history.replaceState(history.state, "", url);
        setActive({ id, run, focusPicker: document.activeElement === picker });
      }
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (!controller.signal.aborted) setPendingId(undefined);
    }
  }

  const sessionControl = runs.length > 1 && <>
    <label className="session-picker">
      <span>{t("Capture session", "캡처 세션")}</span>
      <select value={pendingId ?? active.id} autoFocus={active.focusPicker}
        onChange={(event) => void switchRun(event.currentTarget.value, event.currentTarget)}>
        {runs.map(({ id, session, sessionRole }) => {
          const repeated = runs.filter((run) => run.session === session && run.sessionRole === sessionRole).length > 1;
          const name = session === "storage-state" && sessionRole ? roleLabel(t, sessionRole) : session && sessionLabels[session];
          const label = name ? name + (repeated ? ` · ${id}` : "") : t(`Run ${id}`, `실행 ${id}`);
          return <option key={id} value={id}>{label}</option>;
        })}
      </select>
    </label>
    {pendingId && <span className="session-status" role="status">{t("Loading capture…", "캡처 불러오는 중…")}</span>}
    {error && <span className="session-status capture-warning" role="alert">{t("Could not open capture.", "캡처를 열 수 없습니다.")} {error}</span>}
  </>;

  return <Storyboard key={active.id} run={active.run} combined={runs.find(item => item.id === active.id)?.combined} captureBase={`/runs/${active.id}`} sessionControl={active.id==="1" && active.run.isolatedExploration && !active.run.discovery ?
    <>{sessionControl}<AdditionalAnalysis run={active.run}/></> : sessionControl} />;
}

/** 공유 링크의 세션은 현재 뷰어가 제공하는 목록 안에서만 선택한다. */
function initialRun(runs: SavedRun[]) {
  const id = new URLSearchParams(location.search).get("run");
  return runs.find(run => run.id === id) ?? runs[0];
}

/** 뷰어가 제공하는 실행 목록과 선택한 결과를 열고, 읽기 실패를 표시한다. */
async function openResult() {
  const ko = initialLanguage() === "ko";
  root.render(<p role="status" className="message">{ko ? "캡처를 여는 중…" : "Opening saved capture…"}</p>);
  try {
    if (document.documentElement.dataset.sourceBoard === "1") {
      const board = await fetchJson<SourceBoard>("/result.json");
      root.render(<LanguageProvider><SourceBoardView board={board} /></LanguageProvider>);
      return;
    }
    const runs = await fetchJson<SavedRun[]>("/runs.json");
    if (!runs.length) throw new Error(ko ? "저장된 캡처가 없습니다." : "No saved captures.");
    const first = await fetchJson<AnalysisRun>(`/runs/${initialRun(runs).id}/result.json`);
    root.render(<LanguageProvider><SavedStoryboard runs={runs} first={first} /></LanguageProvider>);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    root.render(<p role="alert" className="message">{ko ? "캡처를 열 수 없습니다." : "Could not open saved capture."} {reason}</p>);
  }
}

void openResult();
