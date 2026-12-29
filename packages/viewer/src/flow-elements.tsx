import { routeLocation } from "@app-storyboard/core/router-location";
import { useText } from "./language.js";
import { BaseEdge, EdgeLabelRenderer, Handle, Position, ViewportPortal } from "@xyflow/react";
import type { EdgeProps, Node, NodeProps } from "@xyflow/react";
import type { ScreenElement, WireframeElement } from "@app-storyboard/core/result";
import { hotspotStyle, viewportPosition } from "./capture-hotspots.js";
import { frameWidth, isIncomplete, wireframeCardHeight } from "./flow-graph.js";
import type { BoardCandidate, BoardFrame, BoardSection, TransitionEdge } from "./flow-graph.js";
import { presentationLabel, presentationKo, WireframePreview } from "./wireframe-preview.js";

export type FrameNode = Node<{
  frame: BoardFrame;
  captureBase: string;
  active: boolean;
  collapsed: boolean;
  accessibleName: string;
  section: string;
  root: boolean;
  open: () => void;
  openFull: (captureFile: string) => void;
  toggle: () => void;
  inspect: (element: ScreenElement) => void;
  focusedElement?: string;
  semanticScreen?: boolean;
  overviewStateCount?: number;
  instanceCount?: number;
  partial?: boolean;
  pendingCount?: number;
  childKind?: "state" | "overlay";
}, "frame">;

export type CandidateNode = Node<BoardCandidate & { section: string; root: boolean; active: boolean; open: () => void;
  inspect: (item: WireframeElement) => void; focusedElement?: string }, "candidate">;
export type StoryboardNode = FrameNode | CandidateNode;

/** 앱에서 읽은 탭 이름은 유지하고 분류용으로 붙인 이름만 번역한다. */
export function sectionTitle(t: ReturnType<typeof useText>, { kind, title }: Pick<BoardSection, "kind" | "title">) {
  const sectionLabels: Record<string, string> = {
    "Shared/Common": "공통 화면", External: "외부 진입", Unclassified: "미분류", "Unassigned screens": "미분류 화면",
  };
  return kind === "root" || !Object.hasOwn(sectionLabels, title) ? title : t(title, sectionLabels[title]);
}

/** 같은 제목의 데이터 상태를 화면 이동 목록과 카드에서 구분한다. */
export function variantName(variant: NonNullable<BoardFrame["state"]["dataVariant"]>, t: ReturnType<typeof useText>) {
  return {
    populated: t("Populated", "항목 있음"), empty: t("Empty", "빈 상태"), loading: t("Loading", "로딩 중"),
    error: t("Error", "오류 상태"), permission: t("Permission", "권한 상태"),
  }[variant];
}

/** 화면이 속한 내비게이션 영역에 하나의 배경을 그리고, 탐색 결과만 있는 보드는 기존 섹션을 사용한다. */
export function BoardSections({ sections, tabs = [] }: { sections: BoardSection[]; tabs?: BoardSection[] }) {
  const t = useText();
  return <ViewportPortal><div className="board-sections">
    {(tabs.length ? tabs : sections).map(({ id, kind, title, x, y, width, height }) => {
      const label = sectionTitle(t, { kind, title });
      return <section key={id}
        className={tabs.length ? "board-tab" : "board-section"} data-kind={kind} aria-label={label}
        style={{ left: x, top: y, width, height }}>
        {tabs.length ? <h2>{label}</h2> : <h3>{label}</h3>}
      </section>;
    })}
  </div></ViewportPortal>;
}

/** 캡처가 없는 후보는 상태만 표시하고 실패 원인은 상세 패널에서 확인한다. */
export function CandidateFrame({ data }: NodeProps<CandidateNode>) {
  const t = useText();
  const presentation = data.wireframe?.presentation;
  const kindLabel = presentation && t(presentationLabel[presentation], presentationKo[presentation]);
  const path = data.path ?? (data.url && routeLocation(new URL(data.url)).pathname);
  return <article className={data.wireframe ? "screen-frame wireframe-frame" : "candidate-frame"} data-section={data.section} data-root={data.root}
    data-active={data.active} style={{ width: frameWidth, height: data.wireframe ? wireframeCardHeight : undefined }}>
    <Handle type="source" position={Position.Left} id="left-out" className="frame-port port-out" />
    <Handle type="target" position={Position.Left} id="left-in" className="frame-port port-in" />
    <Handle type="source" position={Position.Right} id="right-out" className="frame-port port-out" />
    <Handle type="target" position={Position.Right} id="right-in" className="frame-port port-in" />
    {data.wireframe ? <>
      <button type="button" className="wireframe-open nopan nodrag" aria-label={t(`Open screen ${data.label}`, `화면 열기 · ${data.label}`)} aria-pressed={data.active}
        onClick={(event) => { event.stopPropagation(); data.open(); }}>
        <strong title={data.label}>{data.label}</strong>
        <span className="frame-path" title={data.path}>{data.path ?? kindLabel}</span>
      </button>
      <WireframePreview wireframe={data.wireframe} inspect={data.inspect} path={data.path} selected={data.focusedElement} />
      <span className="wireframe-kind">{kindLabel}</span>
    </> : <button type="button" className="candidate-open nopan" aria-pressed={data.active} onClick={data.open}>
      <strong>{data.label}</strong>{path && <span className="frame-path" title={path}>{path}</span>}
      <span className="candidate-status">{data.discovered ? t("Source only · unverified", "소스만 확인 · 실행 미검증") : t("Capture unavailable", "캡처 없음")}</span>
    </button>}
  </article>;
}

/** 보드와 클릭 영역은 뷰포트 비율을 유지하고 긴 캡처는 헤더에서 상세 패널로 연다. */
export function ScreenFrame({ data }: NodeProps<FrameNode>) {
  const t = useText();
  const { frame, active, collapsed, accessibleName, open, toggle } = data;
  const state = frame.preview?.frame ?? frame.state;
  const { capture } = state;
  const incomplete = isIncomplete(state);
  const sources = new Set(state.network?.responses?.map(({ source }) => source));
  const emptyData = state.network?.responses?.some(({ collection }) => collection === "empty") &&
    !state.network.responses.some(({ collection }) => collection === "populated");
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
        {state.dataVariant ? <span className="variant-caption" data-kind={state.dataVariant}>
          {(incomplete || state.access) && t("Target · ", "목표 · ")}{variantName(state.dataVariant, t)}
        </span> :
          data.childKind ? <span className="root-caption">{data.childKind === "overlay" ? t("Overlay", "오버레이") : t("State", "상태")}</span> :
          data.root && <span className="root-caption">{t("Root", "루트")}</span>}
        {state.fullCapture && <button type="button" className="open-full-capture nopan nodrag"
          aria-label={t("Open full page · ", "전체 페이지 열기 · ") + frame.title}
          onClick={(event) => { event.stopPropagation(); data.openFull(capture.file); }}>
          {t("Full page", "전체 페이지")}
        </button>}
      </header>
      <div className="frame-preview">
        <button type="button" className="screen-card nopan" aria-label={accessibleName} aria-pressed={active} onClick={open}>
          <img width={capture.width} height={capture.height} src={`${data.captureBase}/${capture.file}`} alt="" draggable={false} />
        </button>
        {active && state.elements?.filter(({ source, handler }) => source || handler).map((element) => {
          const style = hotspotStyle(capture, viewportPosition(element));
          return style && <button type="button" key={element.id} className="board-hotspot nopan" aria-label={t(`Inspect board element: ${element.name}`, `보드 요소 살펴보기 · ${element.name}`)}
            title={element.name} style={style} aria-pressed={data.focusedElement === element.id} onClick={(event) => {
              event.stopPropagation();
              data.inspect(element);
            }} />;
        })}
      </div>
      <footer className="frame-footer">
        {!!state.simulations?.length && <span className="frame-status">{t("Simulated", "모의 실행")} · {state.simulations.join(" · ").toUpperCase()}</span>}
        {!!state.network?.simulatedMutations?.length && <span className="frame-status">{t("Simulated write", "저장 모의 실행")}</span>}
        {state.scrollCaptureIssue && <span className="capture-warning">{t("Incomplete scroll capture", "스크롤 캡처 미완료")}</span>}
        {state.access ? <span className="capture-warning">{state.access === "role-required" ? t("Role required", "권한 필요") : t("Login required", "로그인 필요")}</span> :
          incomplete ? <span className="capture-warning">{t("Incomplete capture", "캡처 미완료")}</span> :
          emptyData && !state.dataVariant ? <span className="capture-warning">{t("Empty response", "빈 응답")}</span> :
          data.partial ? <span className="capture-warning">{t("Partial verification", "일부 검증")}</span> :
          !state.scrollCaptureIssue && <span className="frame-verified">{state.visual?.status === "partial" ? t("UI ready", "화면 준비 완료") : t("Capture ready", "캡처 완료")}</span>}
        {state.visual?.status==="partial" && <span className="capture-warning" title={t("Some images did not load", "일부 이미지가 준비되지 않았습니다.")}>{t("Images incomplete", "이미지 미완료")}</span>}
        {!state.visual && state.network?.blocked.some(item=>item.resourceType==="image" || !item.resourceType && item.method==="GET" && !item.operation && item.reason==="The origin or resource is outside the capture policy.") &&
          <span className="capture-warning">{t("Assets unverified", "리소스 미검증")}</span>}
        {!!state.visual?.synthetic && <span className="frame-status">{t("Synthetic images", "합성 이미지")}</span>}
        {Boolean(data.pendingCount) && <span className="capture-warning">{t(`${data.pendingCount} unverified actions`, `미검증 동작 ${data.pendingCount}개`)}</span>}
        {frame.preview && <span className="frame-status">{frame.preview.frame ? t("Component preview", "컴포넌트 미리보기") : t("App capture", "앱 캡처")}</span>}
        {(sources.has("mock") || sources.has("generated-mock")) && <span className="frame-status">
          {sources.has("generated-mock") && !sources.has("mock") ? t("Generated mock", "생성된 모의 데이터") : t("Mock data", "모의 데이터")}
        </span>}
        {sources.has("test-api") && <span className="frame-status">{t("Test API", "테스트 API")}</span>}
        {(data.instanceCount ?? 0) > 1 && <span className="frame-status">{t(`${data.instanceCount} data states`, `데이터 상태 ${data.instanceCount}개`)}</span>}
        {data.overviewStateCount !== undefined && data.overviewStateCount > 0 && <span className="frame-status">
          {t(`${data.overviewStateCount} ${data.overviewStateCount === 1 ? "state" : "states"}`, `상태 ${data.overviewStateCount}개`)}
        </span>}
        {data.overviewStateCount === undefined && frame.isInitial && frame.variations > 0 &&
          <button type="button" className="nodrag nopan" aria-expanded={!collapsed}
            aria-label={t((collapsed ? "Expand states for " : "Collapse states for ") + frame.path, frame.path + (collapsed ? " 상태 펼치기" : " 상태 접기"))} onClick={event => { event.stopPropagation(); toggle(); }}>
            {t(`${frame.variations} ${frame.variations === 1 ? "state" : "states"}`, `상태 ${frame.variations}개`)} <span aria-hidden="true">{collapsed ? "+" : "−"}</span>
          </button>}
      </footer>
    </article>
  );
}

function shortAction(label: string) {
  const first = label.split(/\r?\n/).map((line) => line.trim()).find((line) => /[\p{L}\p{N}]/u.test(line)) ?? label.trim();
  const text = first.replace(/^[^\p{L}\p{N}]+/u, "").replace(/\s+/g, " ");
  return text;
}

/** 계산한 경로를 실제 핸들 좌표에 붙이고 짧은 라벨로 전체 동작을 열 수 있게 한다. */
export function ActionEdge({ id, sourceX, sourceY, targetX, targetY, data, markerEnd, style }: EdgeProps<TransitionEdge>) {
  if (!data?.geometry) return null;
  const { connection, emphasis, geometry } = data;
  const { points, label } = geometry;
  const bends = points.slice(1, -1);
  const first = bends[0]?.x ?? (sourceX + targetX) / 2;
  const path = `M ${sourceX},${sourceY} H ${first}${bends.length ? bends.map(({ x, y }) => ` L ${x},${y}`).join("") : ""} V ${targetY} H ${targetX}`;
  const count = connection.actions?.length ?? 1;
  const message = connection.label.replace(/\s+/g, " ").trim();
  return (
    <>
      <title>{message}</title>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} interactionWidth={16} />
      {label && <EdgeLabelRenderer>
        <div className="edge-annotation" data-emphasis={emphasis} data-beside={label.beside}
          style={{ left: label.x, top: label.y }}>
          <button type="button" tabIndex={-1} aria-hidden="true" onClick={data.open} className="edge-label nodrag nopan"
            data-observed={connection.observed} title={message} style={{ maxWidth: label.maxWidth }}>{count > 1 && `×${count} · `}{shortAction(connection.label)}</button>
          <span className="edge-description" aria-hidden="true">{message}</span>
        </div>
      </EdgeLabelRenderer>}
    </>
  );
}
