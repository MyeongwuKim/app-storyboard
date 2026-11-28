import { useEffect, useRef, useState } from "react";
import type { CodeGraph } from "./code-flow-diagram.js";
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

const stepNames = {
  entry: "Screen entry",
  action: "User action",
  dependency: "Dependency",
  parallel: "Independent paths",
  condition: "Conditional paths",
  cycle: "Recursive paths",
};

/** Playback controls describe the current evidence and allow scrubbing without changing the selected code node. */
export function CodeFlowPlayer({ graph, steps, player }: {
  graph: CodeGraph; steps: FlowStep[]; player: ReturnType<typeof useCodeFlowPlayer>;
}) {
  const { cursor, playing, speed, setSpeed, restart, toggle, seek } = player;
  const step = steps[cursor];
  const sources = [...new Set(step?.edges.map(({ provenance }) => provenance) ?? [])];
  const labels = [...new Set(step?.edges.map(({ label }) => label) ?? [])];
  const names = step?.nodes.map((id) => graph.nodes.get(id)?.name).filter(Boolean) ?? [];
  return <section className="code-flow-player" aria-label="Code flow playback">
    <div className="code-playback-controls">
      <button type="button" className="code-play-toggle" disabled={!steps.length} onClick={toggle}>{playing ? "Pause" : "Play"}</button>
      <button type="button" aria-label="Restart playback" title="Restart" disabled={!steps.length} onClick={restart}>↻</button>
      <button type="button" aria-label="Previous step" title="Previous step" disabled={cursor <= 0} onClick={() => seek(cursor - 1)}>‹</button>
      <button type="button" aria-label="Next step" title="Next step" disabled={cursor >= steps.length - 1} onClick={() => seek(cursor + 1)}>›</button>
      <select aria-label="Playback speed" value={speed} onChange={(event) => setSpeed(Number(event.currentTarget.value))}>
        <option value={0.5}>0.5×</option><option value={1}>1×</option><option value={2}>2×</option>
      </select>
      <output aria-label="Playback progress">{Math.max(0, cursor + 1)} / {steps.length}</output>
    </div>
    <input className="code-playback-timeline" type="range" aria-label="Playback timeline" min={0} max={steps.length} value={cursor + 1}
      disabled={!steps.length} onChange={(event) => {
        const position = Number(event.currentTarget.value);
        seek(position - 1);
      }} />
    <div className="code-current-step" aria-live="polite" data-kind={step?.kind}>
      <strong>{step ? stepNames[step.kind] : "Relationship playback"}</strong>
      {step && <span className="code-step-evidence">{sources.map((source) =>
        <span key={source} data-origin={source}>{source === "observed" ? "Observed evidence" : source === "source" ? "Source" : "Inferred"}</span>)}</span>}
      <p title={[...names, ...labels].join(" · ")}>{step ?
        [names.slice(0, 2).join(" · ") + (names.length > 2 ? ` +${names.length - 2}` : ""), labels.slice(0, 2).join(" · ")].filter(Boolean).join(" — ") :
        "Follows code relationships. Runtime timing is not recorded."}</p>
      {step?.kind === "parallel" && <small>These paths have no recorded order.</small>}
      {step?.kind === "condition" && <small>Conditional relationships show possible paths.</small>}
    </div>
  </section>;
}
