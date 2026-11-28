import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { Storyboard } from "./storyboard.js";
import "@xyflow/react/dist/style.css";
import "./styles.css";

const root = createRoot(document.getElementById("root")!);

type SavedRun = { id: string; session?: AnalysisRun["session"] };
const sessionLabels = { guest: "비로그인", "storage-state": "로그인 (테스트)" };

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** 선택한 실행의 결과를 받은 뒤 캔버스를 교체한다. 새 결과를 읽지 못하면 현재 실행을 유지한다. */
function SavedStoryboard({ runs, first }: { runs: SavedRun[]; first: AnalysisRun }) {
  const [active, setActive] = useState({ id: runs[0].id, run: first, focusPicker: false });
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
      if (!controller.signal.aborted) setActive({ id, run, focusPicker: document.activeElement === picker });
    } catch (error) {
      if (!controller.signal.aborted) setError(`캡처를 열 수 없습니다. ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (!controller.signal.aborted) setPendingId(undefined);
    }
  }

  const sessionControl = runs.length > 1 && <>
    <label className="session-picker">
      <span>캡처 세션</span>
      <select value={pendingId ?? active.id} autoFocus={active.focusPicker}
        onChange={(event) => void switchRun(event.currentTarget.value, event.currentTarget)}>
        {runs.map(({ id, session }) => {
          const repeated = runs.filter((run) => run.session === session).length > 1;
          const label = session ? sessionLabels[session] + (repeated ? ` · ${id}` : "") : `실행 ${id}`;
          return <option key={id} value={id}>{label}</option>;
        })}
      </select>
    </label>
    {pendingId && <span className="session-status" role="status">캡처 불러오는 중…</span>}
    {error && <span className="session-status capture-warning" role="alert">{error}</span>}
  </>;

  return <Storyboard key={active.id} run={active.run} captureBase={`/runs/${active.id}`} sessionControl={sessionControl} />;
}

/** 뷰어가 제공하는 실행 목록과 첫 결과를 열고, 읽기 실패를 표시한다. */
async function openResult() {
  root.render(<p role="status" className="message">Opening saved capture…</p>);
  try {
    const [runs, first] = await Promise.all([fetchJson<SavedRun[]>("/runs.json"), fetchJson<AnalysisRun>("/result.json")]);
    if (!runs.length) throw new Error("No saved captures.");
    root.render(<SavedStoryboard runs={runs} first={first} />);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    root.render(<p role="alert" className="message">Could not open saved capture. {reason}</p>);
  }
}

void openResult();
