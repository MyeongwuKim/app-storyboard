import { BaseEdge, EdgeLabelRenderer, Handle, Position, ViewportPortal } from "@xyflow/react";
import type { EdgeProps, Node, NodeProps } from "@xyflow/react";
import type { ScreenElement, WireframeElement } from "@app-storyboard/core/result";
import { hotspotStyle } from "./capture-hotspots.js";
import { frameWidth, isIncomplete, wireframeCardHeight } from "./flow-graph.js";
import type { BoardCandidate, BoardFrame, BoardSection, TransitionEdge } from "./flow-graph.js";
import type { BoardTab } from "./board-layout.js";
import { presentationLabel, WireframePreview } from "./wireframe-preview.js";

export type FrameNode = Node<{
  frame: BoardFrame;
  captureBase: string;
  active: boolean;
  collapsed: boolean;
  accessibleName: string;
  section: string;
  root: boolean;
  open: () => void;
  toggle: () => void;
  inspect: (element: ScreenElement) => void;
  focusedElement?: string;
  semanticScreen?: boolean;
  overviewStateCount?: number;
}, "frame">;

export type CandidateNode = Node<BoardCandidate & { section: string; root: boolean; active: boolean; open: () => void;
  inspect: (item: WireframeElement) => void; focusedElement?: string }, "candidate">;
export type StoryboardNode = FrameNode | CandidateNode;

/** 섹션 배경은 캔버스 좌표를 따르며 프레임이 없어도 실패한 후보의 위치를 유지한다. */
export function BoardSections({ sections, tabs = [] }: { sections: BoardSection[]; tabs?: BoardTab[] }) {
  function feature(section: BoardSection, offset?: BoardTab) {
    return <section key={section.id} className="board-section" data-kind={section.kind}
      aria-label={section.title} style={{ left: section.x - (offset?.x ?? 0), top: section.y - (offset?.y ?? 0),
        width: section.width, height: section.height }}>
      <h3>{section.title}</h3>
    </section>;
  }
  return <ViewportPortal><div className="board-sections">
    {tabs.length ? tabs.map((tab) => <section className="board-tab" key={tab.id} aria-label={tab.title}
      style={{ left: tab.x, top: tab.y, width: tab.width, height: tab.height }}>
      <h2>{tab.title}</h2>
      {tab.sections.map((section) => feature(section, tab))}
    </section>) : sections.map((section) => feature(section))}
  </div></ViewportPortal>;
}

/** 캡처에 실패한 탐색 후보의 경로와 사유를 표시한다. */
export function CandidateFrame({ data }: NodeProps<CandidateNode>) {
  const path = data.url && new URL(data.url).pathname;
  return <article className={data.wireframe ? "screen-frame wireframe-frame" : "candidate-frame"} data-section={data.section} data-root={data.root}
    data-active={data.active} style={{ width: frameWidth, height: data.wireframe ? wireframeCardHeight : undefined }}>
    <Handle type="source" position={Position.Left} id="left-out" className="frame-port port-out" />
    <Handle type="target" position={Position.Left} id="left-in" className="frame-port port-in" />
    <Handle type="source" position={Position.Right} id="right-out" className="frame-port port-out" />
    <Handle type="target" position={Position.Right} id="right-in" className="frame-port port-in" />
    {data.wireframe ? <>
      <button type="button" className="wireframe-open nopan nodrag" aria-label={`Open screen ${data.label}`} aria-pressed={data.active}
        onClick={(event) => { event.stopPropagation(); data.open(); }}>
        <strong title={data.label}>{data.label}</strong>
        <span className="frame-path" title={data.path}>{data.path ?? presentationLabel[data.wireframe.presentation]}</span>
      </button>
      <WireframePreview wireframe={data.wireframe} inspect={data.inspect} path={data.path} selected={data.focusedElement} />
      <span className="wireframe-kind">{presentationLabel[data.wireframe.presentation]}</span>
    </> : <button type="button" className="candidate-open nopan" aria-pressed={data.active} onClick={data.open}>
      <strong>{data.label}</strong>{path && <span className="frame-path" title={path}>{path}</span>}
      <span className="candidate-status">{data.discovered ? `Source ${data.target?.kind ?? "candidate"}` : "Capture unavailable"}</span>
      {data.preview ? <span className="candidate-status">Preview {data.preview.status}</span> :
        <span className="candidate-reason">{data.reason}</span>}
    </button>}
  </article>;
}

/** 실제 캡처 비율을 유지하는 노드다. 제목과 상태 접기 버튼을 이미지 밖에 둔다. */
export function ScreenFrame({ data }: NodeProps<FrameNode>) {
  const { frame, active, collapsed, accessibleName, open, toggle } = data;
  const state = frame.preview?.frame ?? frame.state;
  const { capture } = state;
  const incomplete = isIncomplete(state);
  const sources = new Set(state.network?.responses?.map(({ source }) => source));
  return (
    <article className="screen-frame" style={{ width: frameWidth }} data-active={active} data-variant={!frame.isInitial}
      data-section={data.section} data-root={data.root}>
      <Handle type="source" position={Position.Left} id="left-out" className="frame-port port-out" />
      <Handle type="target" position={Position.Left} id="left-in" className="frame-port port-in" />
      <Handle type="source" position={Position.Right} id="right-out" className="frame-port port-out" />
      <Handle type="target" position={Position.Right} id="right-in" className="frame-port port-in" />
      <header className="frame-heading">
        <div>
          <span className="frame-title" title={frame.title}>{frame.title}</span>
          <span className="frame-path" title={frame.path}>{frame.path}</span>
        </div>
        {data.root && <span className="root-caption">Root</span>}
      </header>
      <div className="frame-preview">
        <button type="button" className="screen-card nopan" aria-label={accessibleName} aria-pressed={active} onClick={open}>
          <img width={capture.width} height={capture.height} src={`${data.captureBase}/${capture.file}`} alt="" draggable={false} />
        </button>
        {active && state.elements?.filter(({ source, handler }) => source || handler).map((element) => {
          const style = hotspotStyle(capture, element.bounds);
          return style && <button type="button" key={element.id} className="board-hotspot nopan" aria-label={`Inspect board element: ${element.name}`}
            title={element.name} style={style} aria-pressed={data.focusedElement === element.id} onClick={(event) => {
              event.stopPropagation();
              data.inspect(element);
            }} />;
        })}
      </div>
      <footer className="frame-footer">
        {incomplete ? <span className="capture-warning">Incomplete</span> :
          !frame.isInitial ? <span>{data.semanticScreen ? "Follow-up screen" : "UI state"}</span> : null}
        {frame.preview && <span className="frame-status">{frame.preview.frame ? "Component preview" : "App capture"}</span>}
        {state.access && <span className="frame-status">Login required</span>}
        {sources.has("generated-mock") && <span className="frame-status">Generated mock</span>}
        {sources.has("mock") && <span className="frame-status">Mock data</span>}
        {sources.has("test-api") && <span className="frame-status">Test API</span>}
        {!state.dataVariant && state.network?.responses?.some(({ collection }) => collection === "empty") &&
          <span className="frame-status">Empty collection response</span>}
        {data.overviewStateCount !== undefined && data.overviewStateCount > 0 && <span className="frame-status">
          {data.overviewStateCount} {data.overviewStateCount === 1 ? "state" : "states"}
        </span>}
        {data.overviewStateCount === undefined && frame.isInitial && frame.variations > 0 &&
          <button type="button" className="nodrag nopan" aria-expanded={!collapsed}
            aria-label={(collapsed ? "Expand states for " : "Collapse states for ") + frame.path} onClick={toggle}>
            {frame.variations} {frame.variations === 1 ? "state" : "states"} <span aria-hidden="true">{collapsed ? "+" : "−"}</span>
          </button>}
      </footer>
    </article>
  );
}

function shortAction(label: string) {
  const first = label.split(/\r?\n/).map((line) => line.trim()).find((line) => /[\p{L}\p{N}]/u.test(line)) ?? label.trim();
  const text = first.replace(/^[^\p{L}\p{N}]+/u, "").replace(/\s+/g, " ");
  const letters = Array.from(text);
  return letters.length <= 24 ? text : letters.slice(0, 23).join("").trimEnd() + "…";
}

/** 계산한 경로를 실제 핸들 좌표에 붙이고 짧은 라벨로 전체 동작을 열 수 있게 한다. */
export function ActionEdge({ id, sourceX, sourceY, targetX, targetY, data, markerEnd, style }: EdgeProps<TransitionEdge>) {
  if (!data?.geometry) return null;
  const { connection, emphasis, geometry } = data;
  const { points, label } = geometry;
  const bends = points.slice(1, -1);
  const first = bends[0]?.x ?? (sourceX + targetX) / 2;
  const path = `M ${sourceX},${sourceY} H ${first}${bends.length ? bends.map(({ x, y }) => ` L ${x},${y}`).join("") : ""} V ${targetY} H ${targetX}`;
  const message = connection.label.replace(/\s+/g, " ").trim();
  return (
    <>
      <title>{message}</title>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} interactionWidth={16} />
      <EdgeLabelRenderer>
        <div className="edge-annotation" data-emphasis={emphasis} data-beside={label.beside}
          style={{ left: label.x, top: label.y }}>
          <button type="button" tabIndex={-1} aria-hidden="true" onClick={data.open} className="edge-label nodrag nopan"
            data-observed={connection.observed} title={message} style={{ maxWidth: label.maxWidth }}>{shortAction(connection.label)}</button>
          <span className="edge-description" aria-hidden="true">{message}</span>
        </div>
      </EdgeLabelRenderer>
    </>
  );
}
