import { useState } from "react";
import { Background, Controls, Handle, Position, ReactFlow } from "@xyflow/react";
import type { Node, NodeProps } from "@xyflow/react";
import type { AnalysisRun, Capture, Screen, ScreenElement } from "@app-storyboard/core/result";
import { buildFlowGraph } from "./flow-graph.js";
import { CaptureInspector } from "./element-details.js";
import type { TransitionEdge, TransitionEndpoint } from "./flow-graph.js";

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
    <>
      <Handle id="left-out" type="source" position={Position.Left} className="screen-port screen-port-upper" />
      <Handle id="right-in" type="target" position={Position.Right} className="screen-port screen-port-upper" />
      <Handle id="right-out" type="source" position={Position.Right} className="screen-port screen-port-lower" />
      <Handle id="left-in" type="target" position={Position.Left} className="screen-port screen-port-lower" />
      <Handle id="top-out" type="source" position={Position.Top} className="screen-port screen-port-offset-left" />
      <Handle id="bottom-in" type="target" position={Position.Bottom} className="screen-port screen-port-offset-left" />
      <Handle id="bottom-out" type="source" position={Position.Bottom} className="screen-port screen-port-offset-right" />
      <Handle id="top-in" type="target" position={Position.Top} className="screen-port screen-port-offset-right" />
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
    </>
  );
}

const nodeTypes = { screen: ScreenCard };

function initialState(screen: Screen) {
  const instance = screen.instances[0];
  // 결과 스키마에서 초기 상태 참조가 존재하는지 확인한다.
  return instance.states.find((state) => state.id === instance.initialStateId)!;
}

type ScreenState = Screen["instances"][number]["states"][number];

function CaptureDetail({ screen, state, instance, open, links, actions, mode, setMode }: {
  screen?: Screen;
  state?: ScreenState;
  instance?: Screen["instances"][number];
  open: (endpoint: TransitionEndpoint) => void;
  links: Map<string, TransitionEndpoint>;
  actions: Map<string, TransitionEndpoint>;
  mode: "inspect" | "flow";
  setMode: (mode: "inspect" | "flow") => void;
}) {
  if (!screen || !state || !instance) {
    return (
      <aside className="capture-detail" aria-label="Screen details">
        <h2>Screen details</h2>
        <p className="empty-detail">Select a screen or an arrow to open a capture.</p>
      </aside>
    );
  }
  const { capture, url } = state;
  const destination = (element: ScreenElement) => {
    const action = actions.get(element.id);
    if (action) return action;
    if (!element.href || element.directBlocked) return;
    const target = new URL(element.href);
    target.hash = "";
    target.searchParams.sort();
    return links.get(target.href);
  };
  return (
    <aside className="capture-detail" aria-label="Screen details">
      <h2>{screen.title}</h2>
      <p className="capture-url">{url}</p>
      {screen.routing?.status === "unknown" && <p className="capture-url">{screen.routing.reason}</p>}
      {screen.instances.length > 1 && (
        <ul className="instance-list" aria-label="Screen instances">
          {screen.instances.map((item) => (
            <li key={item.id}>
              <button type="button" aria-pressed={item.id === instance.id}
                onClick={() => open({ screenId: screen.id, instanceId: item.id, stateId: item.initialStateId })}>
                {new URL(item.url).pathname + new URL(item.url).search}
              </button>
            </li>
          ))}
        </ul>
      )}
      {Object.entries(instance.params ?? {}).map(([name, value]) => <p className="capture-url" key={name}>{name} = {value}</p>)}
      {[...new URL(url).searchParams].map(([name, value], index) => <p className="capture-url" key={index}>{name} = {value}</p>)}
      {!!state.network?.missingRequired.length && <p role="status">Incomplete capture: required test data was unavailable.</p>}
      {state.readiness && state.readiness.status !== "ready" && <p role="status">
        {state.readiness.status}{state.readiness.timedOut ? " · Wait expired" : ""}: {state.readiness.reasons.join(" ")}
      </p>}
      {!!state.network?.blocked.length && <details className="run-diagnostics">
        <summary>Blocked browser requests</summary>
        <ul>{state.network.blocked.map(({ url, method, reason }, index) => <li key={index}>{method} {url} · {reason}</li>)}</ul>
      </details>}
      {instance.states.length > 1 && (
        <ul className="instance-list" aria-label="Instance states">
          {instance.states.map((item) => (
            <li key={item.id}><button type="button" aria-pressed={item.id === state.id}
              onClick={() => open({ screenId: screen.id, instanceId: instance.id, stateId: item.id })}>
              {item.label ?? "Initial"}
            </button></li>
          ))}
        </ul>
      )}
      <CaptureInspector key={state.capture.file} capture={capture} fullCapture={state.fullCapture} title={screen.title} elements={state.elements ?? []}
        mode={mode} setMode={setMode}
        canFollow={(element) => Boolean(destination(element))}
        follow={(element) => { const next = destination(element); if (next) open(next); }} />
      <dl className="capture-meta">
        <div><dt>State</dt><dd>{state.label ?? "Initial"}</dd></div>
        <div><dt>Viewport</dt><dd>{capture.width} × {capture.height}</dd></div>
      </dl>
    </aside>
  );
}

/** 저장된 Screen을 React Flow 노드로 표시하고 선택한 캡처를 옆에서 연다. */
export function Storyboard({ run }: { run: AnalysisRun }) {
  const [destination, setDestination] = useState<TransitionEndpoint>();
  const [mode, setMode] = useState<"inspect" | "flow">("inspect");
  const selected = run.screens.find((screen) => screen.id === destination?.screenId);
  const selectedInstance = selected?.instances.find((instance) => instance.id === destination?.instanceId);
  const selectedState = selectedInstance?.states.find((state) => state.id === destination?.stateId);
  const links = new Map<string, TransitionEndpoint>();
  const actions = new Map<string, TransitionEndpoint>();
  for (const transition of run.transitions) {
    const { from, to, trigger, elementId } = transition;
    if (from.screenId !== destination?.screenId ||
        from.instanceId !== destination.instanceId || from.stateId !== destination.stateId) continue;
    if (trigger === "element-click") {
      if (elementId) actions.set(elementId, to);
      continue;
    }
    const target = run.screens.find(({ id }) => id === to.screenId)?.instances.find(({ id }) => id === to.instanceId);
    const url = transition.href ?? target?.states.find(({ id }) => id === to.stateId)?.url;
    if (url) {
      const address = new URL(url);
      address.hash = "";
      address.searchParams.sort();
      links.set(address.href, to);
    }
  }
  const { positions, edges } = buildFlowGraph(run, setDestination);
  const nodes: ScreenNode[] = run.screens.map((screen) => ({
    id: screen.id,
    type: "screen",
    position: positions.get(screen.id)!,
    data: {
      title: screen.title,
      pathname: screen.pathname,
      capture: initialState(screen).capture,
      active: screen.id === destination?.screenId,
      open: () => setDestination({
        screenId: screen.id,
        instanceId: screen.instances[0].id,
        stateId: screen.instances[0].initialStateId,
      }),
    },
  }));

  return (
    <main className="workspace">
      <header className="workspace-header">
        <p>App Storyboard Explorer</p>
        <h1>Storyboard</h1>
        {!!run.diagnostics?.length && (
          <details className="run-diagnostics">
            <summary>Exploration diagnostics</summary>
            {run.limits && <p>{Object.entries(run.limits).map(([key, value]) => key + " = " + value).join(" · ")}</p>}
            <ul>{run.diagnostics.map(({ url, destination, message }, index) =>
              <li key={index}>{message} {url}{destination ? " → " + destination : ""}</li>)}</ul>
          </details>
        )}
      </header>
      <div className="workspace-content">
        <section className="flow-canvas" aria-label="Screen storyboard">
          <ReactFlow<ScreenNode, TransitionEdge>
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onEdgeClick={(_, edge) => setDestination(edge.data?.destination)}
            edgesReconnectable={false}
            deleteKeyCode={null}
            nodesConnectable={false}
            nodesDraggable={false}
            nodesFocusable={false}
            fitView
            fitViewOptions={{ maxZoom: 1, padding: 0.16 }}
          >
            <Background gap={24} size={1.1} color="#c0c8bb" />
            <Controls showInteractive={false} position="bottom-right" />
          </ReactFlow>
        </section>
        <CaptureDetail screen={selected} state={selectedState} instance={selectedInstance} open={setDestination}
          links={links} actions={actions} mode={mode} setMode={setMode} />
      </div>
    </main>
  );
}
