import { useState } from "react";
import { Background, Controls, ReactFlow } from "@xyflow/react";
import type { Node, NodeProps } from "@xyflow/react";
import type { AnalysisRun, Capture, Screen } from "@app-storyboard/core/result";

type ScreenNode = Node<{
  title: string;
  pathname: string;
  capture: Capture;
  active: boolean;
  open: () => void;
}, "screen">;

/** 초기 State 캡처를 노드 안에 표시하고 클릭 및 키보드 선택을 상세 패널에 전달한다. */
function ScreenCard({ data }: NodeProps<ScreenNode>) {
  return (
    <button
      type="button"
      className="screen-card nodrag nopan"
      aria-label={`Open screen ${data.title}`}
      aria-pressed={data.active}
      onClick={data.open}
    >
      <img src={`/${data.capture.file}`} width={data.capture.width} height={data.capture.height} alt="" />
      <span className="screen-title">{data.title}</span>
      <span className="screen-path">{data.pathname}</span>
    </button>
  );
}

const nodeTypes = { screen: ScreenCard };

function initialState(screen: Screen) {
  const instance = screen.instances[0];
  // 결과 스키마에서 초기 상태 참조가 존재하는지 확인한다.
  return instance.states.find((state) => state.id === instance.initialStateId)!;
}

function CaptureDetail({ screen }: { screen?: Screen }) {
  if (!screen) {
    return (
      <aside className="capture-detail" aria-label="Screen details">
        <h2>Screen details</h2>
        <p className="empty-detail">Select a screen to open its capture.</p>
      </aside>
    );
  }
  const { capture, url } = initialState(screen);
  return (
    <aside className="capture-detail" aria-label="Screen details">
      <h2>{screen.title}</h2>
      <p className="capture-url">{url}</p>
      <img
        src={`/${capture.file}`}
        width={capture.width}
        height={capture.height}
        alt={`Full capture of ${screen.title}`}
      />
      <dl className="capture-meta">
        <div><dt>State</dt><dd>Initial</dd></div>
        <div><dt>Viewport</dt><dd>{capture.width} × {capture.height}</dd></div>
      </dl>
    </aside>
  );
}

/** 저장된 Screen을 React Flow 노드로 표시하고 선택한 캡처를 옆에서 연다. */
export function Storyboard({ run }: { run: AnalysisRun }) {
  const [selectedId, setSelectedId] = useState<string>();
  const selected = run.screens.find((screen) => screen.id === selectedId);
  const nodes: ScreenNode[] = run.screens.map((screen, index) => ({
    id: screen.id,
    type: "screen",
    position: { x: index * 344, y: 0 },
    data: {
      title: screen.title,
      pathname: screen.pathname,
      capture: initialState(screen).capture,
      active: screen.id === selectedId,
      open: () => setSelectedId(screen.id),
    },
  }));

  return (
    <main className="workspace">
      <header className="workspace-header">
        <p>App Storyboard Explorer</p>
        <h1>Storyboard</h1>
      </header>
      <div className="workspace-content">
        <section className="flow-canvas" aria-label="Screen storyboard">
          <ReactFlow
            nodes={nodes}
            nodeTypes={nodeTypes}
            nodesConnectable={false}
            nodesDraggable={false}
            nodesFocusable={false}
            fitView
            fitViewOptions={{ maxZoom: 1, padding: 0.16 }}
          >
            <Background gap={24} size={1.1} color="#c0c8bb" />
            <Controls showInteractive={false} />
          </ReactFlow>
        </section>
        <CaptureDetail screen={selected} />
      </div>
    </main>
  );
}
