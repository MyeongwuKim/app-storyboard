import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { Background, BackgroundVariant, Controls, ReactFlow, ReactFlowProvider, useReactFlow } from "@xyflow/react";
import type { AnalysisRun, ScreenElement, WireframeElement } from "@app-storyboard/core/result";
import { CandidateDetail, CaptureDetail, WireframeDetail } from "./capture-detail.js";
import { DiscoveryDetails } from "./discovery-details.js";
import { ActionEdge, BoardSections, CandidateFrame, ScreenFrame } from "./flow-elements.js";
import type { StoryboardNode } from "./flow-elements.js";
import { buildBoard, isIncomplete, isSupportingTransition, layoutBoard, makeEdges, routeCanvasEdges } from "./flow-graph.js";
import { useBoardDetailPanel } from "./board-detail-panel.js";
import type { BoardTransition, TransitionEdge } from "./flow-graph.js";
import { buildOverview, layoutOverview } from "./overview.js";

const nodeTypes = { frame: ScreenFrame, candidate: CandidateFrame };
const edgeTypes = { storyboard: ActionEdge };
const fitOptions = { padding: 0.16, maxZoom: 1 };

type StoryboardProps = { run: AnalysisRun; captureBase: string; sessionControl?: ReactNode };

/** 분석된 화면의 자동 배치를 보여준다. 캔버스의 확대, 선택, 표시 필터만 관리한다. */
function StoryboardCanvas({ run, captureBase, sessionControl }: StoryboardProps) {
  const board = useMemo(() => buildBoard(run), [run]);
  const [selection, setSelection] = useState<{ id: string; edge?: BoardTransition }>();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [showDirect, setShowDirect] = useState(false);
  const [showUnverified, setShowUnverified] = useState(() => board.frames.every(({ state }) => isIncomplete(state)));
  const [showSupporting, setShowSupporting] = useState(false);
  const [feature, setFeature] = useState("");
  const [query, setQuery] = useState("");
  const [captureMode, setCaptureMode] = useState<"view" | "inspect" | "flow">("view");
  const [focusedElement, setFocusedElement] = useState<ScreenElement>();
  const [focusedWireframe, setFocusedWireframe] = useState<WireframeElement>();
  const reactFlow = useReactFlow<StoryboardNode, TransitionEdge>();
  const discovery = run.discovery;
  const overview = useMemo(() => {
    const representation = discovery?.structure && buildOverview(board, discovery, run);
    return representation && representation.groups.length ? representation : undefined;
  }, [board, discovery, run]);
  const layout = useMemo(() => overview ? layoutOverview(board, overview, feature, query) :
    layoutBoard(board, collapsed, showDirect, showUnverified, showSupporting, feature),
    [overview, board, collapsed, showDirect, showUnverified, showSupporting, feature, query]);
  const routes = useMemo(() => routeCanvasEdges(layout, showSupporting, selection?.id), [layout, showSupporting, selection?.id]);
  const selected = selection && board.byId.get(selection.id);
  const selectedCandidate = selection && board.candidates.find(({ id }) => id === selection.id);
  const panel = useBoardDetailPanel();
  const structure = run.discovery?.structure;
  const rootsWithStates = board.frames.filter(({ isInitial, variations }) => isInitial && variations);
  const allCollapsed = rootsWithStates.length > 0 && rootsWithStates.every(({ id }) => collapsed.has(id));
  const titleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { isInitial, screen, preview, title } of board.frames) {
      if (isInitial) {
        const name = preview?.frame ? title : screen.title;
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    return counts;
  }, [board]);

  function open(id: string, edge?: BoardTransition, preserveMode = false) {
    const frame = board.byId.get(id);
    if (!frame && !board.candidates.some((candidate) => candidate.id === id)) return;
    if (frame && !frame.isInitial && collapsed.has(frame.rootId)) {
      setCollapsed((current) => {
        const next = new Set(current);
        next.delete(frame.rootId);
        return next;
      });
    }
    if (!preserveMode) setCaptureMode("view");
    setFocusedElement(undefined);
    setFocusedWireframe(undefined);
    if (!selection || panel.collapsed) {
      const section = layout.sections.find(({ ids }) => ids.includes(id));
      if (section) requestAnimationFrame(() => requestAnimationFrame(() => {
        const compact = matchMedia("(max-width: 700px)").matches;
        const parent = overview?.parents.get(id);
        const nearby = overview ? [id, ...(parent && section.ids.includes(parent) ? [parent] : [])] : section.ids;
        void reactFlow.fitView({ ...fitOptions, duration: 180, padding: compact ? 0.12 : 0.24,
          nodes: (compact ? [id] : nearby).map((member) => ({ id: member })) });
      }));
    }
    setSelection({ id, edge });
    panel.expand();
  }

  function updateCollapsed(next: ReadonlySet<string>) {
    if (selected && !selected.isInitial && next.has(selected.rootId)) setSelection({ id: selected.rootId });
    setCollapsed(next);
    fitCanvas();
  }

  function fitCanvas() {
    requestAnimationFrame(() => void reactFlow.fitView({ ...fitOptions, padding: 0.29, duration: 220 }));
  }

  function fitBoard() {
    if (!layout.tabs.length) return fitCanvas();
    const width = Math.max(...layout.tabs.map((tab) => tab.x + tab.width));
    const height = Math.max(...layout.tabs.map((tab) => tab.y + tab.height));
    void reactFlow.fitBounds({ x: 0, y: 0, width, height }, { padding: 0.12, duration: 220 });
  }

  function toggleUnverified() {
    setShowUnverified(!showUnverified);
    fitCanvas();
  }

  function toggle(rootId: string) {
    const next = new Set(collapsed);
    if (next.has(rootId)) next.delete(rootId);
    else next.add(rootId);
    updateCollapsed(next);
  }

  const edges = makeEdges(routes, selection?.id, selection?.edge?.id).map((edge): TransitionEdge => {
    const data = edge.data!;
    const openEdge = () => open(data.connection.to, data.connection);
    return {
      ...edge,
      data: { ...data, open: openEdge },
      domAttributes: {
        onKeyDown: (event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          openEdge();
        },
      },
    };
  });
  const sectionFor = new Map(layout.sections.flatMap((section) => section.ids.map((id) => [id, section] as const)));
  const nodes: StoryboardNode[] = layout.frames.map((frame) => {
    const name = frame.isInitial && !frame.preview?.frame ? frame.screen.title : frame.title;
    const suffix = frame.isInitial && (titleCounts.get(name) ?? 0) > 1 ? " · " + frame.path : "";
    return { id: frame.id, type: "frame", position: layout.positions.get(frame.id)!,
      data: { frame, captureBase, active: selected?.id === frame.id, accessibleName: "Open screen " + name + suffix, collapsed: collapsed.has(frame.id),
        section: sectionFor.get(frame.id)?.title ?? "", root: overview ? overview.roots.has(frame.id) : sectionFor.get(frame.id)?.root === frame.id,
        open: () => open(frame.id), toggle: () => toggle(frame.id), inspect: (element) => { setFocusedElement(element); panel.expand(); },
        focusedElement: selected?.id === frame.id ? focusedElement?.id : undefined,
        semanticScreen: overview?.semantic.has(frame.id),
        overviewStateCount: overview ? overview.children.get(frame.id)?.length ?? 0 : undefined } };
  });
  for (const candidate of layout.candidates) {
    const section = sectionFor.get(candidate.id);
    nodes.push({ id: candidate.id, type: "candidate", position: layout.positions.get(candidate.id)!,
      draggable: false, data: { ...candidate, section: section?.title ?? "", root: overview ? overview.roots.has(candidate.id) : section?.root === candidate.id,
        active: selection?.id === candidate.id, open: () => open(candidate.id),
        focusedElement: selection?.id === candidate.id ? focusedWireframe?.id : undefined,
        inspect: (item) => { open(candidate.id); setFocusedWireframe(item); } } });
  }
  const unverified = board.unverifiedFrameIds.size + board.candidates.filter(({ discovered }) => discovered).length;
  const incomplete = board.frames.filter(({ state }) => isIncomplete(state)).length;
  const observed = board.transitions.filter(({ observed }) => observed).length;
  const shown = overview ? overview.overviewNodes.size : board.frames.length;
  const available = overview ? board.frames.filter(({ id, state }) => overview.overviewNodes.has(id) && !isIncomplete(state)).length : undefined;
  const renderedPreviews = discovery?.previews?.filter(({ status }) => status === "rendered").length;
  const selectedParent = selection && overview?.parents.get(selection.id);
  const selectedTarget = selection && (board.targetByNode.get(selection.id) ??
    (selectedParent ? board.targetByNode.get(selectedParent) : undefined));
  const context = overview && selection ? { states: overview.children.get(selection.id) ?? [],
    features: overview.featureNames.get(selection.id),
    dataProfiles: discovery?.dataProfiles?.filter(({ targetId }) => targetId === selectedTarget?.id),
    dataDiagnostics: selectedTarget ? [...new Set(discovery?.diagnostics.filter((message) => message.startsWith(selectedTarget.id + ": ")))] : undefined,
    parent: selectedParent ? { id: selectedParent, title: board.byId.get(selectedParent)?.title ??
      board.candidates.find(({ id }) => id === selectedParent)?.label ?? "Parent" } : undefined,
    openState: (id: string) => open(id, undefined, true) } : undefined;
  const outgoing = selection ? board.transitions.filter((edge) => edge.role !== "hierarchy" && edge.from === selection.id &&
    (edge.observed || edge.inferred || showDirect)) : [];

  return (
    <main className="workspace">
      <header className="workspace-header">
        <div className="workspace-name">
          <span className="workspace-mark" aria-hidden="true"><i /><i /><i /></span>
          <div><h1>Storyboard</h1><p>{run.projectPath.split(/[\\/]/).filter(Boolean).slice(-2).join(" / ")}</p></div>
        </div>
        <div className="workspace-summary">
          {discovery?.wireframes ? <span>{discovery.wireframes.length} source wireframes</span> : overview ? <><span>{renderedPreviews === undefined ? `${available}/${shown} overview captures verified` :
            `${renderedPreviews} component previews · ${observed} app actions`}</span><span>{discovery?.targets.length} source targets</span></> :
            <><span>{board.frames.length} frames</span><span>{observed} observed actions</span></>}
          {run.session && !sessionControl && <span>{run.session === "guest" ? "Guest run" : "Test session run"}</span>}
          {!overview && incomplete > 0 && <span className="capture-warning">{incomplete} incomplete</span>}
        </div>
        <div className="board-tools" aria-label="Board controls">
          {sessionControl}
          {overview && <input type="search" aria-label="Search screens" placeholder="Search screens" value={query} onChange={(event) => {
            setQuery(event.currentTarget.value);
            setSelection(undefined);
            fitCanvas();
          }} />}
          {!!overview?.features.length && <select value={feature} aria-label="Filter by feature" onChange={(event) => {
            setFeature(event.currentTarget.value);
            setSelection(undefined);
            fitCanvas();
          }}><option value="">All features</option>
            {overview.features.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
          </select>}
          {!overview && !discovery?.wireframes && <><select aria-label="Jump to section" defaultValue="" onChange={(event) => {
            const section = layout.sections.find(({ id }) => id === event.currentTarget.value);
            if (section) void reactFlow.fitView({ ...fitOptions, duration: 220, nodes: section.ids.map((id) => ({ id })) });
            event.currentTarget.value = "";
          }}>
            <option value="">Jump to section</option>
            {layout.sections.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
          </select>
          {rootsWithStates.length > 0 && <button type="button" onClick={() => updateCollapsed(allCollapsed ? new Set() : new Set(rootsWithStates.map(({ id }) => id)))}>
            {allCollapsed ? "Expand states" : "Collapse states"}
          </button>}
          <button type="button" aria-pressed={showDirect} onClick={() => setShowDirect(!showDirect)}>URL discovery</button>
          {unverified > 0 && <button type="button" aria-pressed={showUnverified} onClick={toggleUnverified}>
            Unverified screens ({unverified})
          </button>}</>}
          {board.transitions.some((edge) => edge.role !== "hierarchy" && isSupportingTransition(edge)) &&
            <button type="button" aria-pressed={showSupporting} onClick={() => setShowSupporting(!showSupporting)}>Supporting actions</button>}
          <button type="button" onClick={fitBoard}>Fit board</button>
          {run.discovery && <DiscoveryDetails discovery={run.discovery} open={open} />}
          {(run.exploration || !!run.diagnostics?.length) && <details className="run-diagnostics">
            <summary>Exploration diagnostics</summary>
            <ul>
              {run.exploration && <li>
                <strong>{run.exploration.usedNodes} of {run.exploration.maxNodes} frames used</strong>
                {` · ${run.exploration.remainingNodes} remaining · ${run.exploration.skippedScreens} screens skipped · ${run.exploration.skippedActions} actions skipped`}
              </li>}
              {run.diagnostics?.map(({ url, destination, message }, index) =>
                <li key={index}><strong>{new URL(url).pathname}</strong> {message}{destination ? " → " + new URL(destination).pathname : ""}</li>)}
            </ul>
          </details>}
        </div>
      </header>
      <section className="flow-canvas" data-panel={selected || selectedCandidate ? panel.collapsed ? "collapsed" : "open" : "none"}
        style={panel.style} aria-label="Screen storyboard">
        <ReactFlow<StoryboardNode, TransitionEdge>
          nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
          onNodeClick={(_, node) => open(node.id)}
          onEdgeClick={(_, edge) => edge.data?.open?.()}
          nodesDraggable={false} edgesReconnectable={false} deleteKeyCode={null} nodesConnectable={false} nodesFocusable={false}
          fitView fitViewOptions={overview && layout.sections.length > 1 ? { ...fitOptions, padding: 0.29,
            nodes: layout.sections[0].ids.map((id) => ({ id })) } : fitOptions}
          minZoom={0.035} maxZoom={2}
        >
          <Background variant={BackgroundVariant.Dots} gap={21} size={1.5} color="#dcdbea" />
          <BoardSections sections={layout.sections} tabs={layout.tabs} />
          <Controls showInteractive={false} position="bottom-left" />
        </ReactFlow>
        {overview && !layout.sections.length && <p className="board-empty" role="status">No matching screens.</p>}
        {(selected || selectedCandidate) && panel.render(<>
        {selected && <CaptureDetail key={selected.id} frame={selected} captureBase={captureBase} incoming={selection?.edge}
          outgoing={outgoing} context={context}
          structure={structure} target={board.targetByNode.get(selected.id)} byId={board.byId}
          mode={captureMode} setMode={setCaptureMode} element={focusedElement} setElement={setFocusedElement}
          open={(id, edge) => open(id, edge, true)} close={() => setSelection(undefined)} />}
        {selectedCandidate && (selectedCandidate.wireframe ?
          <WireframeDetail key={selectedCandidate.id} candidate={selectedCandidate} structure={structure}
            element={focusedWireframe} inspect={setFocusedWireframe} outgoing={outgoing} open={open} states={context?.states}
            features={context?.features}
            close={() => setSelection(undefined)} /> :
          <CandidateDetail key={selectedCandidate.id} candidate={selectedCandidate} structure={structure} context={context} outgoing={outgoing}
            close={() => setSelection(undefined)} />)}
        </>)}
      </section>
    </main>
  );
}

export function Storyboard(props: StoryboardProps) {
  return <ReactFlowProvider><StoryboardCanvas {...props} /></ReactFlowProvider>;
}
