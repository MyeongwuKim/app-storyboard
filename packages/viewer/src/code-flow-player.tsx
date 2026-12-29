import { useText } from "./language.js";
import { useEffect, useRef, useState } from "react";
import { relationText, type CodeGraph } from "./code-flow-diagram.js";
import type { FlowStep } from "./code-flow-playback.js";

const stepMilliseconds = 1500;

/** Moves through dependency steps and retains the fraction of a step already played on pause or speed changes. */
export function useCodeFlowPlayer(total: number) {
  const [cursor, setCursor] = useState(-1);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [run, setRun] = useState(0);
  const elapsed = useRef({ cursor: -1, run: 0, fraction: 0 });
  const duration = stepMilliseconds / speed;
  useEffect(() => {
    if (!playing || cursor < 0 || cursor >= total) return;
    const start = performance.now();
    const fraction = elapsed.current.cursor === cursor && elapsed.current.run === run ? elapsed.current.fraction : 0;
    let completed = false;
    const timer = window.setTimeout(() => {
      completed = true;
      if (cursor === total - 1) setPlaying(false);
      else setCursor(cursor + 1);
    }, duration * (1 - fraction));
    return () => {
      window.clearTimeout(timer);
      elapsed.current = { cursor, run, fraction: completed ? 1 : Math.min(1, fraction + (performance.now() - start) / duration) };
    };
  }, [cursor, duration, playing, run, total]);

  function restart() {
    setCursor(0);
    setRun((current) => current + 1);
    setPlaying(true);
  }
  function toggle() {
    if (playing) setPlaying(false);
    else if (cursor < 0 || (cursor === total - 1 && elapsed.current.fraction >= 1)) restart();
    else setPlaying(true);
  }
  function seek(index: number) {
    setPlaying(false);
    setCursor(Math.max(-1, Math.min(total - 1, index)));
    setRun((current) => current + 1);
  }

  return { cursor, playing, speed, duration, run, setSpeed, restart, toggle, seek };
}

function stepNames(t: ReturnType<typeof useText>) {
  return {
    entry: t("Screen entry", "화면 진입"),
    action: t("User action", "사용자 동작"),
    dependency: t("Dependency", "의존 관계"),
    parallel: t("Independent paths", "독립 경로"),
    condition: t("Conditional paths", "조건별 경로"),
    cycle: t("Recursive paths", "재귀 경로"),
  };
}

/** Playback controls describe the current evidence and allow scrubbing without changing the selected code node. */
export function CodeFlowPlayer({ graph, steps, player }: {
  graph: CodeGraph; steps: FlowStep[]; player: ReturnType<typeof useCodeFlowPlayer>;
}) {
  const t = useText();
  const { cursor, playing, speed, setSpeed, restart, toggle, seek } = player;
  const step = steps[cursor];
  const sources = [...new Set(step?.edges.map(({ provenance }) => provenance) ?? [])];
  const labels = [...new Set(step?.edges.map(edge => relationText(t, edge)) ?? [])];
  const names = step?.nodes.map((id) => graph.nodes.get(id)?.name).filter(Boolean) ?? [];
  return <section className="code-flow-player" aria-label={t("Code flow playback", "코드 흐름 재생")}>
    <div className="code-playback-controls">
      <button type="button" className="code-play-toggle" disabled={!steps.length} onClick={toggle}>{playing ? t("Pause", "일시 정지") : t("Play", "재생")}</button>
      <button type="button" aria-label={t("Restart playback", "처음부터 재생")} title={t("Restart", "다시 재생")} disabled={!steps.length} onClick={restart}>↻</button>
      <button type="button" aria-label={t("Previous step", "이전 단계")} title={t("Previous step", "이전 단계")} disabled={cursor <= 0} onClick={() => seek(cursor - 1)}>‹</button>
      <button type="button" aria-label={t("Next step", "다음 단계")} title={t("Next step", "다음 단계")} disabled={cursor >= steps.length - 1} onClick={() => seek(cursor + 1)}>›</button>
      <select aria-label={t("Playback speed", "재생 속도")} value={speed} onChange={(event) => setSpeed(Number(event.currentTarget.value))}>
        <option value={0.5}>0.5×</option><option value={1}>1×</option><option value={2}>2×</option>
      </select>
      <output aria-label={t("Playback progress", "재생 진행률")}>{Math.max(0, cursor + 1)} / {steps.length}</output>
    </div>
    <input className="code-playback-timeline" type="range" aria-label={t("Playback timeline", "재생 위치")} min={0} max={steps.length} value={cursor + 1}
      disabled={!steps.length} onChange={(event) => {
        const position = Number(event.currentTarget.value);
        seek(position - 1);
      }} />
    <div className="code-current-step" aria-live="polite" data-kind={step?.kind}>
      <strong>{step ? stepNames(t)[step.kind] : t("Relationship playback", "코드 관계 재생")}</strong>
      {step && <span className="code-step-evidence">{sources.map((source) =>
        <span key={source} data-origin={source}>{source === "observed" ? t("Observed evidence", "실행 기록") :
          source === "source" ? t("Source", "소스") : t("Inferred", "추론")}</span>)}</span>}
      <p title={[...names, ...labels].join(" · ")}>{step ?
        [names.slice(0, 2).join(" · ") + (names.length > 2 ? ` +${names.length - 2}` : ""), labels.slice(0, 2).join(" · ")].filter(Boolean).join(" — ") :
        t("Follows code relationships. Runtime timing is not recorded.", "코드의 연결 관계를 따라 재생합니다. 실제 실행 시간은 기록하지 않습니다.")}</p>
      {step?.kind === "parallel" && <small>{t("These paths have no recorded order.", "이 경로들의 실행 순서는 기록되지 않았습니다.")}</small>}
      {step?.kind === "condition" && <small>{t("Conditional relationships show possible paths.", "조건에 따라 실행될 수 있는 경로를 표시합니다.")}</small>}
    </div>
  </section>;
}
