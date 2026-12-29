import type { CombinedRoutes } from "@app-storyboard/core/exploration-stats";
import { routeLocation } from "@app-storyboard/core/router-location";
import { useEffect, useMemo, useRef, useState } from "react";
import { coverageReport, eligibleEvent, interactionRows } from "@app-storyboard/core/exploration-stats";
import type { ReactNode } from "react";
import { Background, BackgroundVariant, Controls, MiniMap, ReactFlow, ReactFlowProvider, useReactFlow } from "@xyflow/react";
import type { AnalysisRun, ScreenElement, WireframeElement } from "@app-storyboard/core/result";
import { CandidateDetail, CaptureDetail, WireframeDetail } from "./capture-detail.js";
import { LanguagePicker, roleLabel, useText } from "./language.js";
import { DataComparison, dataPairs } from "./data-comparison.js";
import { CoveragePanel } from "./coverage-panel.js";
import { DiscoveryDetails } from "./discovery-details.js";
import { ActionEdge, BoardSections, CandidateFrame, ScreenFrame, sectionTitle, variantName } from "./flow-elements.js";
import type { StoryboardNode } from "./flow-elements.js";
import { boardNodeHeight, frameWidth, buildBoard, initialSection, isIncomplete, isSupportingTransition, layoutBoard, makeEdges, routeCanvasEdges } from "./flow-graph.js";
import { useBoardDetailPanel } from "./board-detail-panel.js";
import type { BoardTransition, TransitionEdge } from "./flow-graph.js";
import { isReturn } from "./flow-graph.js";
import { layoutPages, pageGroups } from "./flow-pages.js";
import type { PageMode } from "./flow-pages.js";
import { ActionChoices, FlowViewControls } from "./flow-view-controls.js";
import { buildOverview, layoutOverview } from "./overview.js";

const nodeTypes = { frame: ScreenFrame, candidate: CandidateFrame };
const edgeTypes = { storyboard: ActionEdge };
const fitOptions = { padding: 0.16, maxZoom: 1 };

type StoryboardProps = { run: AnalysisRun; captureBase: string; sessionControl?: ReactNode; combined?: CombinedRoutes };

/** 분석된 화면의 자동 배치를 보여준다. 캔버스의 확대, 선택, 표시 필터만 관리한다. */
function StoryboardCanvas({ run, captureBase, sessionControl, combined }: StoryboardProps) {
  const t = useText();
  const board = useMemo(() => buildBoard(run), [run]);
  const report = useMemo(() => coverageReport(run), [run]);
  const events = useMemo(() => interactionRows(run), [run]);
  const stats = report.activity;
  const pairs = useMemo(() => dataPairs(run, board), [run, board]);
  const [selection, setSelection] = useState<{ id: string; edge?: BoardTransition; full?: { file: string; request: number } }>();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [showDirect, setShowDirect] = useState(board.restoredTabs);
  const [showUnverified, setShowUnverified] = useState(() => board.frames.every(({ state }) => isIncomplete(state)));
  const [showSupporting, setShowSupporting] = useState(false);
  const [feature, setFeature] = useState("");
  const [query, setQuery] = useState("");
  const [captureMode, setCaptureMode] = useState<"view" | "inspect" | "flow">("view");
  const [focusedElement, setFocusedElement] = useState<ScreenElement>();
  const [focusedWireframe, setFocusedWireframe] = useState<WireframeElement>();
  const reactFlow = useReactFlow<StoryboardNode, TransitionEdge>();
  const discovery = run.discovery;
  const pages = useMemo(() => pageGroups(board), [board]);
  // 작은 단일 흐름은 열어 두고 여러 상태가 반복되는 캡처는 대표 화면부터 보여 준다.
  const [mode, setMode] = useState<PageMode>(() => discovery?.structure || board.frames.filter(frame => !frame.isInitial).length > 1 ? "flow" : "detail");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [focus, setFocus] = useState("");
  const [choices, setChoices] = useState<BoardTransition[]>();
  const overview = useMemo(() => {
    if (mode !== "flow" || focus) return;
    const representation = discovery?.structure && buildOverview(board, discovery, run, showUnverified);
    return representation && representation.groups.length ? representation : undefined;
  }, [board, discovery, run, showUnverified, mode, focus]);
  const compact = mode !== "detail" && !overview && !!board.frames.length && !discovery?.wireframes;
  const missing = useMemo<typeof board.candidates>(() => (report.routes?.missing ?? []).map(path => ({
    id: "missing:" + path, label: path, discovered: true,
    reason: t("Found in source. No matching capture.", "소스에 선언됐지만 일치하는 캡처가 없습니다."),
  })), [report, t]);
  const candidates = compact && mode === "structure" ? [...board.candidates, ...missing] : board.candidates;
  const layout = useMemo(() => compact ?
    layoutPages(board, pages, mode, expanded, showSupporting, showDirect, focus, missing) :
    overview ? layoutOverview(board, overview, feature, query) :
    layoutBoard(board, collapsed, showDirect, showUnverified, showSupporting, feature),
    [overview, board, collapsed, showDirect, showUnverified, showSupporting, feature, query, compact, pages, mode, expanded, focus, missing]);
  const activeNode = selection && (overview?.canonical(selection.id) ?? selection.id);
  const entrySection = layout.sections.find(({ root }) => root && layout.positions.has(root));
  const grouped = !compact && !overview && (board.restoredTabs || board.routeSections) && layout.sections.length > 1;
  // 연결이나 하위 상태가 없는 독립 진입점은 매개변수별 화면을 함께 비교할 수 있게 전체로 연다.
  const [sectionId, setSectionId] = useState(() => grouped && layout.sections.some(section => section.ids.length > 1) ?
    initialSection(layout)?.id : undefined);
  const focused = grouped && sectionId ? layout.sections.find(section => section.id === sectionId) : undefined;
  const visible = focused && new Set(focused.ids);
  const shortcut = useRef<HTMLButtonElement>(null);
  // 비교나 미검증 화면에서 섹션을 이동해도 모바일 탭 목록에 현재 위치가 보이도록 한다.
  useEffect(() => {
    shortcut.current?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [focused?.id]);
  const tallBoard = !!overview && !!entrySection && entrySection.height > entrySection.width * 1.7;
  const rootFocus = entrySection?.root && (() => {
    const root = entrySection.root!;
    const at = layout.positions.get(root)!;
    const child = entrySection.ids.filter((id) => overview?.parents.get(id) === root)
      .sort((a, b) => Math.abs(layout.positions.get(a)!.y - at.y) - Math.abs(layout.positions.get(b)!.y - at.y))[0];
    return [root, ...(child ? [child] : [])].map((id) => ({ id }));
  })();
  // 첫 진입은 전체 축소 대신 실제 시작 카드와 다음 단계가 읽히는 배율로 연다.
  // 명시적으로 선택한 공유 링크 및 전체 보기, 사용자 확대·축소 동작은 유지한다.
  const entryId = entrySection?.root;
  const origin = entryId ? layout.positions.get(entryId) : undefined;
  function fitEntry() {
    if (!compact || mode !== "flow" || !origin || !entryId || selection || expanded.size && !focus) return;
    const mobile = matchMedia("(max-width: 700px)").matches;
    const height = boardNodeHeight(board.byId.get(entryId));
    const bounds = { x: origin.x - 36, y: origin.y - (mobile ? 28 : height * 0.42), width: mobile ? frameWidth + 72 : 1820,
      height: mobile ? height + 64 : height * 1.84 };
    void reactFlow.fitBounds(bounds, { padding: 0.08 });
  }
  useEffect(() => {
    const ticket = requestAnimationFrame(fitEntry);
    return () => cancelAnimationFrame(ticket);
  }, [mode, compact, focus, entryId, origin?.x, origin?.y]);
  const routes = useMemo(() => routeCanvasEdges(layout, compact || showSupporting, activeNode), [layout, compact, showSupporting, activeNode]);
  const selected = selection && board.byId.get(selection.id);
  const selectedCandidate = selection && candidates.find(({ id }) => id === selection.id);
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

  function changeView(next: PageMode) {
    setMode(next);
    setFocus("");
    setSelection(undefined);
    setSectionId(undefined);
    setExpanded(new Set());
    setCollapsed(new Set());
    setShowSupporting(next === "detail");
    setShowDirect(next === "detail");
    setShowUnverified(next !== "flow");
    setFeature("");
    setQuery("");
    if (next !== "flow" || discovery?.structure) fitCanvas();
  }

  // 한 상태에서 관측한 연결만 확인할 때 다른 상태의 동작을 섞지 않는다.
  function inspectConnections(id: string) {
    setSelection(undefined);
    if (id) {
      setMode("flow");
      const root = pages.rootOf.get(id)!;
      setExpanded(new Set([root]));
    } else setExpanded(new Set());
    setFocus(id);
    if (!id && discovery?.structure) fitCanvas();
  }

  function open(id: string, edge?: BoardTransition, { preserveMode, fullFile }: { preserveMode?: boolean; fullFile?: string } = {}) {
    const frame = board.byId.get(id);
    if (!frame && !candidates.some((candidate) => candidate.id === id)) return;
    // 현황이나 비교 창에서 숨겨진 프레임으로 이동할 때도 캔버스와 상세 패널의 대상을 맞춘다.
    if (compact && !layout.positions.has(id)) {
      setFocus("");
      if (frame) setExpanded(current => new Set(current).add(pages.rootOf.get(id)!));
      else setMode("structure");
    }
    if (grouped && focused && !visible?.has(id)) setSectionId(board.groups.find(group => group.ids.includes(id))?.id);
    if (board.unverifiedFrameIds.has(id)) setShowUnverified(true);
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
    if (compact || grouped || !selection || panel.collapsed) {
      const visibleId = overview?.canonical(id) ?? id;
      const section = layout.sections.find(({ ids }) => ids.includes(visibleId));
      if (section || grouped || compact) requestAnimationFrame(() => requestAnimationFrame(() => {
        const mobile = matchMedia("(max-width: 700px)").matches;
        const parent = overview?.parents.get(visibleId);
        const nearby = !compact && !overview && !grouped && section && !fullFile && new URLSearchParams(location.search).get("panel") !== "props" ? section.ids :
          [visibleId, ...(parent && section?.ids.includes(parent) ? [parent] : [])];
        void reactFlow.fitView({ ...fitOptions, duration: 180, padding: mobile ? 0.12 : 0.24,
          nodes: (mobile ? [visibleId] : nearby).map((member) => ({ id: member })) });
      }));
    }
    // 같은 화면에서 뷰포트나 다른 탭으로 바꾼 뒤에도 전체 페이지를 다시 열 수 있다.
    setSelection(current => ({ id, edge, full: fullFile ? { file: fullFile, request: (current?.full?.request ?? 0) + 1 } : undefined }));
    panel.expand();
  }

  // 공유 링크의 탭과 검색 조건은 링크가 가리킨 캡처에만 적용한다.
  const linkedFrame = useMemo(() => {
    const query = new URLSearchParams(location.search);
    return board.frames.find(f => f.state.capture.file === "captures/" + query.get("frame") + ".png") ??
      board.frames.find(f => f.isInitial && f.screen.pathname === query.get("screen"));
  }, [board]);
  const linked = useRef(false);
  useEffect(() => {
    if (linked.current || !linkedFrame) return;
    linked.current = true;
    const fullFile = new URLSearchParams(location.search).get("panel") === "full" ? linkedFrame.state.capture.file : undefined;
    open(linkedFrame.id, undefined, { fullFile });
  }, [linkedFrame]);

  function updateCollapsed(next: ReadonlySet<string>) {
    if (selected && !selected.isInitial && next.has(selected.rootId)) setSelection({ id: selected.rootId });
    setCollapsed(next);
    fitCanvas();
  }

  function fitCanvas() {
    requestAnimationFrame(() => void reactFlow.fitView({ ...fitOptions, padding: 0.29, duration: 220 }));
  }

  function focusSection(id: string, member?: string) {
    const section = layout.sections.find(item => item.id === id);
    if (!section) return;
    if (grouped) {
      setSelection(undefined);
      setSectionId(id);
    }
    const target = member ?? (grouped && matchMedia("(max-width: 700px)").matches && section.ids.length > 2 ? section.root : undefined);
    requestAnimationFrame(() => void reactFlow.fitView({ ...fitOptions, padding: grouped ? 0.28 : fitOptions.padding,
      duration: 220, nodes: (target ? [target] : section.ids).map(id => ({ id })) }));
  }

  function fitBoard() {
    if (grouped) setSectionId(undefined);
    if (!layout.tabs.length) return fitCanvas();
    const width = Math.max(...layout.tabs.map((tab) => tab.x + tab.width));
    const height = Math.max(...layout.tabs.map((tab) => tab.y + tab.height));
    void reactFlow.fitBounds({ x: 0, y: 0, width, height }, { padding: 0.12, duration: 220 });
  }

  function toggleUnverified() {
    setShowUnverified(!showUnverified);
    if (grouped && !showUnverified && board.unverifiedFrameIds.size) {
      const id = [...board.unverifiedFrameIds][0];
      const root = board.byId.get(id)?.rootId;
      if (root && collapsed.has(root)) setCollapsed(new Set([...collapsed].filter(member => member !== root)));
      setSectionId(board.groups.find(group => group.ids.includes(id))?.id);
      setSelection(undefined);
      requestAnimationFrame(() => void reactFlow.fitView({ ...fitOptions, padding: 0.28, duration: 220, nodes: [{ id }] }));
      return;
    }
    if (showUnverified && selection && board.unverifiedFrameIds.has(selection.id)) setSelection(undefined);
    fitCanvas();
  }

  function toggle(rootId: string) {
    if (compact) {
      const next = new Set(expanded);
      if (next.has(rootId)) {
        next.delete(rootId);
        if (selected && pages.rootOf.get(selected.id) === rootId) setSelection({ id: rootId });
      } else next.add(rootId);
      setExpanded(next);
      setFocus("");
      const visibleStates = matchMedia("(max-width: 700px)").matches ? 1 : 3;
      const ids = [rootId, ...(next.has(rootId) ? pages.children.get(rootId)?.slice(0,visibleStates).map(item => item.id) ?? [] : [])];
      requestAnimationFrame(() => void reactFlow.fitView({ ...fitOptions, nodes: ids.map(id => ({id})), duration: 180 }));
      return;
    }
    const next = new Set(collapsed);
    if (next.has(rootId)) next.delete(rootId);
    else next.add(rootId);
    updateCollapsed(next);
  }

  function openConnection(connection: BoardTransition) {
    setChoices(undefined);
    const from = connection.actualFrom ?? connection.from, to = connection.actualTo ?? connection.to;
    open(to, { ...connection, from, to });
  }

  const shownRoutes = visible ? routes.filter(({ connection }) => visible.has(connection.from) && visible.has(connection.to)) : routes;
  const edges = makeEdges(shownRoutes, activeNode, selection?.edge?.id, t).map((edge): TransitionEdge => {
    const data = edge.data!;
    const openEdge = () => {
      const connection = data.connection;
      if (connection.actions && connection.actions.length > 1) setChoices(connection.actions);
      else openConnection(connection);
    };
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
  const pendingByScreen = new Map<string, Set<string>>();
  for (const event of events) {
    if (event.outcome || !["discovered", "deferred", "failed", "blocked"].includes(event.status) || !eligibleEvent(event)) continue;
    const from = JSON.stringify([event.from.screenId, event.from.instanceId, event.from.stateId]);
    const group = compact && pages.rootOf.get(from);
    const id = group && !expanded.has(group) ? group : overview?.canonical(from) ?? from;
    const frame = board.byId.get(from);
    const source = frame?.state.elements?.find(({ id }) => id === event.elementId)?.source;
    const list = pendingByScreen.get(id) ?? new Set<string>();
    list.add(source ? JSON.stringify([source.file, source.line, source.column, event.cause]) : event.elementId);
    pendingByScreen.set(id, list);
  }
  const nodes: StoryboardNode[] = layout.frames.filter(frame => !visible || visible.has(frame.id)).map((frame) => {
    const variant = frame.state.dataVariant;
    const name = variant && frame.state.heading ?
      frame.state.heading + " · " + variantName(variant, t) :
      frame.isInitial && !frame.preview?.frame ? frame.screen.title : frame.title;
    const instances = overview?.members.get(frame.id)?.length ?? 1;
    const suffix = frame.isInitial && (titleCounts.get(name) ?? 0) > 1 ? " · " + frame.path : "";
    const children = compact && pages.children.get(frame.id);
    const display = compact ? { ...frame, variations: children ? children.length : 0 } : frame;
    return { id: frame.id, type: "frame", position: layout.positions.get(frame.id)!,
      initialWidth: frameWidth, initialHeight: boardNodeHeight(frame),
      data: { frame: display, captureBase, active: activeNode === frame.id, accessibleName: t("Open screen ", "화면 열기 · ") + name + suffix,
        collapsed: compact ? !expanded.has(frame.id) : collapsed.has(frame.id),
        childKind: compact && !children ? frame.state.overlay ? "overlay" : "state" : undefined,
        section: sectionFor.get(frame.id)?.title ?? "", root: overview ? overview.roots.has(frame.id) : sectionFor.get(frame.id)?.root === frame.id,
        open: () => open(frame.id), openFull: fullFile => open(frame.id, undefined, { fullFile }),
        toggle: () => toggle(frame.id), inspect: (element) => { if (selection?.id !== frame.id) open(frame.id); setFocusedElement(element); panel.expand(); },
        focusedElement: selected?.id === frame.id ? focusedElement?.id : undefined,
        semanticScreen: overview?.semantic.has(frame.id), instanceCount: instances,
        partial: overview?.members.get(frame.id)?.some(({ state }) => isIncomplete(state)),
        pendingCount: pendingByScreen.get(frame.id)?.size,
        overviewStateCount: overview ? (overview.children.get(frame.id) ?? []).filter(({ id }) => !overview.members.get(frame.id)?.some((member) => member.id === id)).length : undefined } };
  });
  for (const candidate of layout.candidates) {
    if (visible && !visible.has(candidate.id)) continue;
    const section = sectionFor.get(candidate.id);
    nodes.push({ id: candidate.id, type: "candidate", position: layout.positions.get(candidate.id)!,
      initialWidth: frameWidth, initialHeight: boardNodeHeight(undefined, candidate),
      draggable: false, data: { ...candidate, section: section?.title ?? "", root: overview ? overview.roots.has(candidate.id) : section?.root === candidate.id,
        active: selection?.id === candidate.id, open: () => open(candidate.id),
        focusedElement: selection?.id === candidate.id ? focusedWireframe?.id : undefined,
        inspect: (item) => { open(candidate.id); setFocusedWireframe(item); } } });
  }
  const unverified = board.unverifiedFrameIds.size + board.candidates.filter(({ discovered }) => discovered).length;
  const pageRoot = !overview && activeNode ? pages.rootOf.get(activeNode) : undefined;
  const selectedParent = pageRoot && pageRoot !== activeNode ? pageRoot : activeNode && overview?.parents.get(activeNode);
  const selectedTarget = selection && (board.targetByNode.get(selection.id) ??
    (selectedParent ? board.targetByNode.get(selectedParent) : undefined));
  const stateOwner = activeNode && overview?.displayBoard.byId.get(activeNode);
  const states = overview && activeNode ? [...(overview.children.get(activeNode) ?? [])] : pageRoot ? [...(pages.children.get(pageRoot) ?? [])] : [];
  if (selection && stateOwner && activeNode !== selection.id) {
    const original = board.byId.get(activeNode!);
    if (original) states.unshift({ id: original.id, title: original.title, kind: original.isInitial ? "instance" : "overlay",
      status: original.state.readiness?.status ?? "captured" });
  }
  const context = selection ? {
    observedActions: events.flatMap(e => e.outcome && JSON.stringify([e.from.screenId, e.from.instanceId, e.from.stateId]) === selection.id
      ? [{ name: e.name, heading: e.outcome.heading, url: e.outcome.url }] : []),
    unverifiedEvents: [...new Map(events
      .filter((event) => JSON.stringify([event.from.screenId, event.from.instanceId, event.from.stateId]) === selection.id &&
        ["blocked", "failed", "discovered", "deferred"].includes(event.status) && !event.outcome && eligibleEvent(event))
      .map((event) => [JSON.stringify([event.name, event.reason, event.cause]), { name: event.name, status: event.status, reason: event.reason, cause: event.cause }])).values()],
    states: states.filter(({ id }) => id !== selection.id),
    features: overview?.featureNames.get(activeNode ?? selection.id),
    dataProfiles: discovery?.dataProfiles?.filter(({ targetId }) => targetId === selectedTarget?.id),
    dataDiagnostics: selectedTarget ? [...new Set(discovery?.diagnostics.filter((message) => message.startsWith(selectedTarget.id + ": ")))] : undefined,
    parent: selectedParent ? { id: selectedParent, title: overview?.displayBoard.byId.get(selectedParent)?.title ?? board.byId.get(selectedParent)?.title ??
      board.candidates.find(({ id }) => id === selectedParent)?.label ?? t("Parent", "상위 화면") } : undefined,
    openState: (id: string) => open(id, undefined, { preserveMode: true }) } : undefined;
  const outgoing = selection ? board.transitions.filter((edge) => edge.role !== "hierarchy" && edge.from === selection.id &&
    (edge.observed || edge.inferred || showDirect)) : [];

  return (
    <main className="workspace">
      <header className="workspace-header">
        <div className="workspace-name">
          <span className="workspace-mark" aria-hidden="true"><i /><i /><i /></span>
          <div><h1>{t("Storyboard", "스토리보드")}</h1><p>{run.projectPath.split(/[\\/]/).filter(Boolean).slice(-2).join(" / ")}</p></div>
        </div>
        <div className="workspace-summary">
          <CoveragePanel combined={combined} pairs={pairs} run={run} report={report} board={board} open={open} />
          {!!pairs.length && <DataComparison pairs={pairs} captureBase={captureBase} open={open} />}
          {report.visual.partial > 0 && <span className="capture-warning">{t(`${report.visual.partial} frames missing images`, `이미지 누락 ${report.visual.partial}개`)}</span>}
          {run.session && !sessionControl && <span>{run.session === "guest" ? t("Guest run", "비로그인") :
            run.sessionRole ? roleLabel(t, run.sessionRole) : t("Test session run", "테스트 로그인")}</span>}
        </div>
        <LanguagePicker />
        <div className="board-tools" aria-label={t("Board controls", "보드 도구")}>
          {sessionControl}
          {overview && <input type="search" aria-label={t("Search screens", "화면 검색")} placeholder={t("Search screens", "화면 검색")} value={query} onChange={(event) => {
            setQuery(event.currentTarget.value);
            setSelection(undefined);
            fitCanvas();
          }} />}
          {!!overview?.features.length && <select value={feature} aria-label={t("Filter by feature", "기능별 필터")} onChange={(event) => {
            setFeature(event.currentTarget.value);
            setSelection(undefined);
            fitCanvas();
          }}><option value="">{t("All features", "전체 기능")}</option>
            {overview.features.map(({ id, title }) => <option key={id} value={id}>{title === "Shared/Common" ? t(title, "공통 화면") : title}</option>)}
          </select>}
          {!overview && !compact && !discovery?.wireframes && <>{!grouped && <select aria-label={t("Jump to section", "섹션 이동")} defaultValue="" onChange={(event) => {
            focusSection(event.currentTarget.value);
            event.currentTarget.value = "";
          }}>
            <option value="">{t("Jump to section", "섹션 이동")}</option>
            {layout.sections.map(item => <option key={item.id} value={item.id}>{sectionTitle(t, item)}</option>)}
          </select>}
          {rootsWithStates.length > 0 && <button type="button" onClick={() => updateCollapsed(allCollapsed ? new Set() : new Set(rootsWithStates.map(({ id }) => id)))}>
            {allCollapsed ? t("Expand states", "상태 펼치기") : t("Collapse states", "상태 접기")}
          </button>}
          <button type="button" aria-pressed={showDirect} onClick={() => setShowDirect(!showDirect)}>{t("URL discovery", "URL 연결")}</button>
          </>}
          {compact && mode === "flow" && <button type="button" aria-pressed={showDirect}
            onClick={() => setShowDirect(!showDirect)}>{t("URL discovery", "URL 연결")}</button>}
          {!compact && unverified > 0 && <button type="button" aria-pressed={showUnverified} onClick={toggleUnverified}>
            {t("Unverified screens", "미검증 화면")}
          </button>}
          {(!compact || mode === "flow") && board.transitions.some((edge) => edge.role !== "hierarchy" && isSupportingTransition(edge)) &&
            <button type="button" aria-pressed={showSupporting} onClick={() => setShowSupporting(!showSupporting)}>{t("Supporting actions", "보조 동작")}</button>}
          {rootFocus && overview && <button type="button" onClick={() => void reactFlow.fitView({ ...fitOptions, duration: 220, nodes: rootFocus })}>{t("Focus root", "첫 화면 보기")}</button>}
          <button type="button" onClick={fitBoard}>{t("Fit board", "전체 보기")}</button>
          {run.discovery && <DiscoveryDetails discovery={run.discovery} open={open} />}
          {(run.exploration || !!run.diagnostics?.length) && <details className="run-diagnostics">
            <summary>{t("Exploration diagnostics", "탐색 진단")}</summary>
            <ul>
              {run.exploration && <li>
                <strong>{t(`${run.exploration.usedNodes} of ${run.exploration.maxNodes} frames used`, `프레임 ${run.exploration.usedNodes}/${run.exploration.maxNodes}개 사용`)}</strong>
                {t(` · ${run.exploration.remainingNodes} remaining · ${run.exploration.skippedScreens} screens skipped · ${run.exploration.skippedActions} actions skipped`,
                  ` · 남은 프레임 ${run.exploration.remainingNodes}개 · 건너뛴 화면 ${run.exploration.skippedScreens}개 · 건너뛴 동작 ${run.exploration.skippedActions}개`)}
              </li>}
              {run.exploration && <li>
                <strong>{t(`${stats.totalEvents} discovered events · ${stats.uniqueEvents} unique events`, `발견 이벤트 ${stats.totalEvents}건 · 고유 이벤트 ${stats.uniqueEvents}건`)}</strong>
                <br />{t(`${stats.uniqueJourneys} unique verified journeys · ${stats.verifiedTransitions} verified transitions · ${stats.uiStateChanges} UI state changes`, `검증 경로 ${stats.uniqueJourneys}개 · 화면 전환 ${stats.verifiedTransitions}건 · 화면 내 변화 ${stats.uiStateChanges}건`)}
                <br />{t(`${stats.pendingBranches} pending branches · ${stats.safetyBlocked} safety blocked · ${stats.budgetDeferred} budget deferred`, `미검증 분기 ${stats.pendingBranches}개 · 안전상 차단 ${stats.safetyBlocked}개 · 한도 초과 ${stats.budgetDeferred}개`)}
              </li>}
              {run.diagnostics?.map(({ url, destination, message }, index) =>
                <li key={index}><strong>{routeLocation(new URL(url)).pathname}</strong> {message}{destination ? " → " + routeLocation(new URL(destination)).pathname : ""}</li>)}
            </ul>
          </details>}
        </div>
        {!!board.frames.length && !discovery?.wireframes && <FlowViewControls mode={mode} change={changeView} focus={focus}
          inspect={inspectConnections} frames={board.frames} />}
        {grouped && <nav className="section-shortcuts" aria-label={t("Jump to section", "섹션 이동")}>
          <div className="section-list">
            <button type="button" ref={!focused ? shortcut : undefined} aria-pressed={!focused} onClick={fitBoard}>
              {t("All cards", "전체 카드")} <span>{layout.positions.size}</span>
            </button>
            {layout.sections.map(section => <button key={section.id} type="button" ref={section === focused ? shortcut : undefined} aria-pressed={section === focused}
              onClick={() => focusSection(section.id)}>
              {sectionTitle(t, section)} <span>{section.ids.length}</span>
            </button>)}
          </div>
          <select defaultValue="" aria-label={t("Jump to screen", "화면 이동")} onChange={event => {
            const id = event.currentTarget.value;
            const section = sectionFor.get(id);
            if (section) focusSection(section.id, id);
            event.currentTarget.value = "";
          }}>
            <option value="">{t("Jump to screen", "화면 이동")}</option>
            {layout.sections.map(section => <optgroup key={section.id} label={sectionTitle(t, section)}>
              {section.ids.map(id => {
                const frame = board.byId.get(id);
                return <option key={id} value={id}>
                  {frame?.title ?? layout.candidates.find(candidate => candidate.id === id)?.label}
                  {frame?.state.dataVariant && " · " + variantName(frame.state.dataVariant, t)}
                  {frame && isIncomplete(frame.state) && t(" · Incomplete", " · 미완료")}
                </option>;
              })}
            </optgroup>)}
          </select>
        </nav>}
      </header>
      {choices && <ActionChoices actions={choices} byId={board.byId} close={() => setChoices(undefined)} choose={openConnection} />}
      <section className="flow-canvas" data-panel={selected || selectedCandidate ? panel.collapsed ? "collapsed" : "open" : "none"}
        style={panel.style} aria-label={t("Screen storyboard", "화면 스토리보드")}>
        <ReactFlow<StoryboardNode, TransitionEdge>
          ariaLabelConfig={{
            "controls.ariaLabel": t("Canvas controls", "캔버스 제어"), "controls.zoomIn.ariaLabel": t("Zoom In", "확대"),
            "controls.zoomOut.ariaLabel": t("Zoom Out", "축소"), "controls.fitView.ariaLabel": t("Fit View", "전체 보기"),
          }}
          nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
          onNodeClick={(_, node) => open(node.id)}
          onEdgeClick={(_, edge) => edge.data?.open?.()}
          nodesDraggable={false} edgesReconnectable={false} deleteKeyCode={null} nodesConnectable={false} nodesFocusable={false}
          onInit={fitEntry} fitView={!compact} fitViewOptions={focused ? { ...fitOptions, padding: 0.28,
            nodes: focused.root && (focused.ids.length > 8 || focused.ids.length > 2 && matchMedia("(max-width: 700px)").matches) ? [{ id: focused.root }] : undefined } :
            (tallBoard || !overview && layout.positions.size > 8) && rootFocus ? { ...fitOptions, nodes: rootFocus } :
            overview && layout.sections.length > 1 ? { ...fitOptions, padding: 0.29,
            nodes: layout.sections[0].ids.map((id) => ({ id })) } : fitOptions}
          minZoom={0.035} maxZoom={2}
        >
          <Background variant={BackgroundVariant.Dots} gap={21} size={1.5} color="#dcdbea" />
          {!compact && <BoardSections sections={focused ? [focused] : layout.sections} tabs={layout.tabs} />}
          {!!shownRoutes.length && <aside className="edge-legend" aria-label={t("Connection legend", "연결선 범례")}>
            {shownRoutes.some(({ connection: edge }) => edge.observed && edge.transition?.from.screenId !== edge.transition?.to.screenId) &&
              <span><i /> {t("Verified move", "검증된 이동")}</span>}
            {shownRoutes.some(({ connection: edge }) => edge.observed && edge.transition?.from.screenId === edge.transition?.to.screenId) &&
              <span><i className="legend-state" /> {t("UI state", "화면 상태")}</span>}
            {shownRoutes.some(({ connection }) => !connection.observed) &&
              <span><i className="legend-inferred" /> {t("Source / URL", "소스·URL 근거")}</span>}
            {shownRoutes.some(({ connection }) => connection.observed && isReturn(connection)) &&
              <span><i className="legend-back" /> {t("Back / close", "뒤로 · 닫기")}</span>}
            {shownRoutes.some(({ connection }) => connection.observed && !isReturn(connection) && (connection.alternate || isSupportingTransition(connection))) &&
              <span><i className="legend-return" /> {t("Alternate", "보조 경로")}</span>}
          </aside>}
          {tallBoard && <MiniMap position="top-right" pannable zoomable nodeColor="#b5a6de" maskColor="#ede9f7b0"
            style={{ width: 134, height: 158, border: "1px solid #ded8e9", borderRadius: 8 }} />}
          <Controls showInteractive={false} position="bottom-left" />
        </ReactFlow>
        {overview && !layout.sections.length && <p className="board-empty" role="status">{t("No matching screens.", "일치하는 화면이 없습니다.")}</p>}
        {(selected || selectedCandidate) && panel.render(<>
        {selected && <CaptureDetail key={selected.id + ":" + (selection?.full?.request ?? 0)} frame={selected} captureBase={captureBase} incoming={selection?.edge}
          initialFullFile={selection?.full?.file}
          components={run.componentGraph} showProps={linkedFrame?.id === selected.id && new URLSearchParams(location.search).get("panel") === "props"}
          outgoing={outgoing} context={context}
          structure={structure} target={board.targetByNode.get(selected.id)} byId={board.byId}
          mode={captureMode} setMode={setCaptureMode} element={focusedElement} setElement={setFocusedElement}
          open={(id, edge) => open(id, edge, { preserveMode: true })} close={() => setSelection(undefined)} />}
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
