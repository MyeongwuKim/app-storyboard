import { useState } from "react";
import type { Capture, ScreenElement, SourceLocation } from "@app-storyboard/core/result";
import { CallRelations } from "./call-graph.js";
import { hotspotStyle } from "./capture-hotspots.js";

function CodeExcerpt({ heading, location }: { heading: string; location?: SourceLocation }) {
  if (!location) return <p>{heading}: Unconfirmed</p>;
  return (
    <section aria-label={heading}>
      <h4>{heading}</h4>
      <p className="capture-url">{location.file}:{location.line}</p>
      <pre>{location.snippet}</pre>
    </section>
  );
}

/** 캡처의 클릭 영역과 요소 목록을 동기화한다. 로직을 열기 전에는 소스를 표시하지 않는다. */
export function CaptureInspector({ capture: viewport, fullCapture, captureBase, title, elements, canFollow, follow, mode, setMode, onInspect, focusedId }: {
  capture: Capture;
  fullCapture?: Capture;
  captureBase: string;
  title: string;
  elements: ScreenElement[];
  canFollow: (element: ScreenElement) => boolean;
  follow: (element: ScreenElement) => void;
  mode: "view" | "inspect" | "flow";
  setMode: (mode: "view" | "inspect" | "flow") => void;
  onInspect?: (element: ScreenElement) => void;
  focusedId?: string;
}) {
  const [localId, setSelectedId] = useState<string>();
  const selectedId = onInspect ? focusedId : localId;
  const [zoom, setZoom] = useState(100);
  const [full, setFull] = useState(false);
  const [showLogic, setShowLogic] = useState(false);
  const capture = full && fullCapture ? fullCapture : viewport;
  const selected = elements.find((element) => element.id === selectedId);
  const enabled = (element: ScreenElement) => mode === "flow" ? canFollow(element) : mode === "inspect" || Boolean(onInspect);
  const activate = (element: ScreenElement) => {
    if (mode === "flow") follow(element);
    else {
      setSelectedId(element.id);
      onInspect?.(element);
    }
  };
  return (
    <>
      {(!!elements.length || fullCapture) && (
        <div className="capture-tools">
          {fullCapture && <>
            <button type="button" aria-pressed={!full} onClick={() => setFull(false)}>Viewport</button>
            <button type="button" aria-pressed={full} onClick={() => setFull(true)}>Full page</button>
          </>}
          <button type="button" aria-pressed={mode === "inspect"} onClick={() => setMode(mode === "inspect" ? "view" : "inspect")}>Elements</button>
          <button type="button" aria-pressed={mode === "flow"} onClick={() => setMode(mode === "flow" ? "view" : "flow")}>Flow</button>
          <label>Zoom <input type="range" min="100" max="200" step="25" value={zoom} onChange={(event) => setZoom(Number(event.target.value))} /></label>
        </div>
      )}
      <div className="image-scroll">
        <div className="capture-image" style={{ width: zoom + "%" }}>
          <img src={`${captureBase}/${capture.file}`} width={capture.width} height={capture.height} alt={"Full capture of " + title} />
          {elements.map((element) => {
            const position = full ? element.fullBounds : element.bounds;
            const style = enabled(element) && hotspotStyle(capture, position);
            if (!style) return null;
            return (
              <button type="button" key={element.id} className="capture-hotspot" aria-label={"Select on image: " + element.name}
                aria-pressed={selectedId === element.id}
                style={style}
                onClick={() => activate(element)} />
            );
          })}
        </div>
      </div>
    {mode !== "view" && !!elements.length && <section className="element-details" aria-label="Screen elements">
      <h3>Screen elements</h3>
      <ul className="instance-list">
        {elements.map((element) => (
          <li key={element.id}>
            <button type="button" disabled={!enabled(element)} aria-pressed={selectedId === element.id} onClick={() => activate(element)}>{element.name}</button>
          </li>
        ))}
      </ul>
      {selected && mode === "inspect" && <>
        <button type="button" className="logic-toggle" aria-expanded={showLogic} onClick={() => setShowLogic(!showLogic)}>
          로직 보기
        </button>
        {showLogic && <section className="logic-panel" aria-label="Source logic">
          {selected.reason && <p>{selected.reason}</p>}
          {selected.skip && <p>{selected.skip}</p>}
          {full && selected.fullPositionReason && <p>{selected.fullPositionReason}</p>}
          <CodeExcerpt heading="Event handler" location={selected.handler} />
          {selected.callGraph && <CallRelations graph={selected.callGraph} />}
          <CodeExcerpt heading="JSX" location={selected.source} />
        </section>}
      </>}
    </section>}
    </>
  );
}
