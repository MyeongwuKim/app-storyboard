import { useState } from "react";
import type { Capture, ScreenElement, SourceLocation } from "@app-storyboard/core/result";
import { CallRelations } from "./call-graph.js";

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

/** 캡처 위 선택 영역과 요소 목록을 동기화한다. Flow 모드는 관찰된 결과만 연다. */
export function CaptureInspector({ capture: viewport, fullCapture, title, elements, canFollow, follow, mode, setMode }: {
  capture: Capture;
  fullCapture?: Capture;
  title: string;
  elements: ScreenElement[];
  canFollow: (element: ScreenElement) => boolean;
  follow: (element: ScreenElement) => void;
  mode: "inspect" | "flow";
  setMode: (mode: "inspect" | "flow") => void;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const [zoom, setZoom] = useState(100);
  const [full, setFull] = useState(false);
  const capture = full && fullCapture ? fullCapture : viewport;
  const selected = elements.find((element) => element.id === selectedId);
  const enabled = (element: ScreenElement) => mode === "inspect" || canFollow(element);
  const activate = (element: ScreenElement) => {
    if (mode === "flow") follow(element);
    else setSelectedId(element.id);
  };
  return (
    <>
      {(!!elements.length || fullCapture) && (
        <div className="capture-tools">
          {fullCapture && <>
            <button type="button" aria-pressed={!full} onClick={() => setFull(false)}>Viewport</button>
            <button type="button" aria-pressed={full} onClick={() => setFull(true)}>Full page</button>
          </>}
          <button type="button" aria-pressed={mode === "inspect"} onClick={() => setMode("inspect")}>Elements</button>
          <button type="button" aria-pressed={mode === "flow"} onClick={() => setMode("flow")}>Flow</button>
          <label>Zoom <input type="range" min="100" max="200" step="25" value={zoom} onChange={(event) => setZoom(Number(event.target.value))} /></label>
        </div>
      )}
      <div className="image-scroll">
        <div className="capture-image" style={{ width: zoom + "%" }}>
          <img src={"/" + capture.file} width={capture.width} height={capture.height} alt={"Full capture of " + title} />
          {elements.map((element) => {
            const position = full ? element.fullBounds : element.bounds;
            if (!position || !enabled(element)) return null;
            const { x, y, width, height } = position;
            const left = Math.max(0, x);
            const top = Math.max(0, y);
            const right = Math.min(capture.width, x + width);
            const bottom = Math.min(capture.height, y + height);
            if (left >= right || top >= bottom) return null;
            return (
              <button type="button" key={element.id} className="capture-hotspot" aria-label={"Select on image: " + element.name}
                aria-pressed={selectedId === element.id}
                style={{ left: 100 * left / capture.width + "%", top: 100 * top / capture.height + "%",
                  width: 100 * (right - left) / capture.width + "%", height: 100 * (bottom - top) / capture.height + "%" }}
                onClick={() => activate(element)} />
            );
          })}
        </div>
      </div>
    {!!elements.length && <section className="element-details" aria-label="Screen elements">
      <h3>Screen elements</h3>
      <ul className="instance-list">
        {elements.map((element) => (
          <li key={element.id}>
            <button type="button" disabled={!enabled(element)} aria-pressed={selectedId === element.id} onClick={() => activate(element)}>{element.name}</button>
          </li>
        ))}
      </ul>
      {selected && mode === "inspect" && (
        <>
          {selected.reason && <p>{selected.reason}</p>}
          {selected.skip && <p>{selected.skip}</p>}
          {full && selected.fullPositionReason && <p>{selected.fullPositionReason}</p>}
          <CodeExcerpt heading="JSX" location={selected.source} />
          <CodeExcerpt heading="Event handler" location={selected.handler} />
          {selected.callGraph && <CallRelations graph={selected.callGraph} />}
        </>
      )}
    </section>}
    </>
  );
}
