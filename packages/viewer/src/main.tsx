import { createRoot } from "react-dom/client";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { Storyboard } from "./storyboard.js";
import "@xyflow/react/dist/style.css";
import "./styles.css";

const root = createRoot(document.getElementById("root")!);

/** 로컬 뷰어가 저장한 결과를 읽고 스토리보드나 읽기 실패를 표시한다. */
async function openResult() {
  root.render(<p role="status" className="message">Opening saved capture…</p>);
  try {
    const response = await fetch("/result.json");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const run: AnalysisRun = await response.json();
    root.render(<Storyboard run={run} />);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    root.render(<p role="alert" className="message">Could not open saved capture. {reason}</p>);
  }
}

void openResult();
