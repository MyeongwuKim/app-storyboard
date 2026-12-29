import { routeLocation } from "@app-storyboard/core/router-location";
import { useText } from "./language.js";
import { useMemo, useState } from "react";
import type { AnalysisRun, PreviewReport, ScreenElement, WireframeElement } from "@app-storyboard/core/result";
import type { ApplicationStructure } from "@app-storyboard/core/structure";
import { CaptureInspector, detailMessage } from "./element-details.js";
import { ComponentProps } from "./component-props.js";
import { isIncomplete } from "./flow-graph.js";
import type { BoardCandidate, BoardFrame, BoardTarget, BoardTransition } from "./flow-graph.js";
import { buildCodeFlow, dataSourceLabel, ScreenCodeFlow, SourceExcerpt } from "./screen-code-flow.js";
import { dataStateTitle, type ScreenStateItem } from "./overview.js";
import { WireframePreview, wireframeElementName } from "./wireframe-preview.js";

const tabNames = { Information: "정보", "Code flow": "코드 흐름", Props: "자식 Props", States: "상태", Source: "소스", Wireframe: "와이어프레임" };
const details: Record<string, string> = {
  "Source wireframe": "소스 와이어프레임", "capture unavailable": "캡처 없음", "Populated data": "항목 있음",
  "Empty data": "빈 상태", Loading: "로딩 중", "Data error": "데이터 오류", "Permission state": "권한 상태",
  "Test API comparison": "테스트 API 비교", "Mock data": "모의 데이터", "Generated mock": "생성된 모의 데이터", "Test API": "테스트 API",
  captured: "캡처 완료", ready: "준비 완료", "condition-unmet": "조건 미충족", "render-failed": "렌더링 실패",
  rendered: "렌더링 완료", failed: "실패", blocked: "차단", incomplete: "미완료", unattempted: "미시도", verified: "검증 완료",
  discovered: "발견", deferred: "보류", unchanged: "변화 없음", analysis: "분석", data: "데이터", selector: "선택자",
  readiness: "준비 조건", timeout: "시간 초과", safety: "안전 정책", duplicate: "중복", scope: "범위", budget: "탐색 한도",
  unsupported: "지원하지 않음", ok: "성공", "http-error": "HTTP 오류", "graphql-error": "GraphQL 오류", "auth-error": "인증 오류",
  image: "이미지", background: "배경", font: "글꼴", svg: "SVG", document: "문서", "test-api": "테스트 API",
  "generated-mock": "생성된 모의 데이터", loaded: "로드 완료", pending: "대기 중", "server-error": "서버 오류",
  "invalid-image": "유효하지 않은 이미지", missing: "누락", placeholder: "자리 표시 이미지",
};

function detailLabel(t: ReturnType<typeof useText>, value: string, display = value) {
  return t(display, Object.hasOwn(details, value) ? details[value] : display);
}

const detailTabs = ["Information", "Code flow", "Props", "States", "Source"] as const;
type DetailTab = typeof detailTabs[number] | "Wireframe";

function DetailTabs({ tab, select, count = 0, wireframe = false, props = false }: {
  tab: DetailTab; select: (value: DetailTab) => void; count?: number; wireframe?: boolean; props?: boolean;
}) {
  const t = useText();
  const tabs: readonly DetailTab[] = wireframe ? ["Wireframe", "Code flow", "States", "Source", "Information"] : detailTabs;
  return <nav className="detail-tabs" aria-label={t("Screen detail views", "화면 상세 탭")}>
    {tabs.filter((value) => (value !== "States" || count > 0) && (value !== "Props" || props)).map((value) => <button type="button" key={value}
      aria-pressed={tab === value} onClick={() => select(value)}>{t(value, tabNames[value])}{value === "States" && ` (${count})`}</button>)}
  </nav>;
}

function StateList({ items, open }: { items: ScreenStateItem[]; open: (id: string) => void }) {
  const t = useText();
  return <ul className="screen-state-list">
    {items.map(({ id, title, status, kind, reason }) => <li key={id}>
      <button type="button" onClick={() => open(id)}><strong>{kind === "state" && [...Object.values(dataStateTitle), "Test API comparison"].includes(title) ? detailLabel(t, title) : title}</strong>
        <span>{kind === "overlay" ? t("Overlay", "오버레이") : kind === "instance" ? t("Route instance", "경로별 화면") : t("Screen state", "화면 상태")} · {status === "ready" ? t("Captured", "캡처 완료") : detailLabel(t, status, status.replaceAll("-", " "))}</span>
        {reason && <small>{detailMessage(t, reason)}</small>}</button>
    </li>)}
  </ul>;
}

type DataProfiles = NonNullable<AnalysisRun["discovery"]>["dataProfiles"];
type DetailsContext = { states: ScreenStateItem[]; dataProfiles?: DataProfiles; dataDiagnostics?: string[];
  observedActions?: { name: string; heading?: string; url: string }[];
  unverifiedEvents?: { name: string; status: string; reason?: string; cause?: string }[];
  features?: string[]; parent?: { id: string; title: string }; openState: (id: string) => void };

function FeatureNames({ features = [] }: { features?: string[] }) {
  const t = useText();
  return features.length > 0 && <p aria-label={t("Features", "기능")}><strong>{t("Features", "기능")}</strong> · {features.join(" · ")}</p>;
}

function DataEvidence({ profiles = [], diagnostics = [] }: { profiles?: DataProfiles; diagnostics?: string[] }) {
  const t = useText();
  if (!profiles.length && !diagnostics.length) return null;
  return <details className="detail-disclosure">
    <summary>{t("Data dependencies and states", "데이터 의존 관계 및 상태")}</summary>
    <ul>{profiles.map(({ variant, status, reason, operations, failure, evidence }) => <li key={variant}>
      <strong>{detailLabel(t, dataStateTitle[variant])} · {detailLabel(t, status)}</strong>
      <p>{detailMessage(t, reason)}</p>
      <p>{operations.join(" → ")}</p>
      {failure && <p>{detailMessage(t, failure)}</p>}
      {evidence.map(({ file, line, quote }) => <p key={file + line + quote}><code>{file}:{line}</code> · {quote}</p>)}
    </li>)}{diagnostics.map((message) => <li key={message}>{detailMessage(t, message)}</li>)}</ul>
  </details>;
}

/** 프리뷰의 준비 결과와 실제 앱 진입 결과를 화면 상세에서 각각 표시한다. */
function PreviewEvidence({ report, target }: { report?: PreviewReport; target?: BoardTarget }) {
  const t = useText();
  if (!report) return null;
  return <details className="detail-disclosure">
    <summary>{t("Preview", "미리보기")} {detailLabel(t, report.status)} · {t("App", "앱")} {detailLabel(t, target?.status ?? "unattempted")}</summary>
    {report.component && <p><code>{report.component.file}</code> · {report.component.exportName}</p>}
    {!!report.attempts.length && <ol>{report.attempts.map(({ reason, evidence }, index) => <li key={index}>
      <p>{detailMessage(t, reason)}</p>{evidence.map((line, index) => <p key={index}>{line}</p>)}
    </li>)}</ol>}
    {target?.reason && <p>{detailMessage(t, target.reason)}</p>}
  </details>;
}

/** 선택한 프레임의 실제 캡처, 관찰된 다음 단계와 진단을 보여준다. 원본 코드는 요소를 선택한 후 열 수 있다. */
export function CaptureDetail({ frame, captureBase, incoming, outgoing, byId, open, close, structure, target, mode, setMode, element, setElement, context, components, showProps, initialFullFile }: {
  frame: BoardFrame;
  components?: AnalysisRun["componentGraph"];
  showProps?: boolean;
  initialFullFile?: string;
  captureBase: string;
  incoming?: BoardTransition;
  outgoing: BoardTransition[];
  byId: ReadonlyMap<string, BoardFrame>;
  open: (id: string, edge?: BoardTransition) => void;
  close: () => void;
  structure?: ApplicationStructure;
  target?: BoardTarget;
  mode: "view" | "inspect" | "flow";
  setMode: (mode: "view" | "inspect" | "flow") => void;
  element?: ScreenElement;
  setElement: (element: ScreenElement | undefined) => void;
  context?: DetailsContext;
}) {
  const t = useText();
  // 전체 페이지 요청은 정보 탭으로 연결하고 일반 화면 선택은 기존 코드 흐름과 Props 진입을 유지한다.
  const [view, setView] = useState<{ tab: DetailTab; elementId?: string }>({
    tab: initialFullFile ? "Information" :
      showProps && (frame.state.renderedComponents || components?.roots[frame.screen.id]?.length) ? "Props" :
      frame.state.dataVariant && !structure && !target ? "Information" : "Code flow",
  });
  const tab = view.elementId === element?.id ? view.tab : "Code flow";
  const setTab = (tab: DetailTab) => setView({ tab, elementId: element?.id });
  const [codeNode, setCodeNode] = useState<string>();
  // 카드가 가리키는 프리뷰와 공유 링크가 가리키는 앱 캡처가 같은 노드에 있을 수 있다.
  const [preferApp, setPreferApp] = useState(!frame.previewOnly && initialFullFile === frame.state.capture.file);
  const { screen } = frame;
  const appState = frame.previewOnly ? frame.appState : frame.state;
  const usingPreview = Boolean(frame.preview?.frame && !preferApp);
  const state = (usingPreview ? frame.preview?.frame : appState) ?? frame.state;
  const incomplete = isIncomplete(state);
  const dataProfile = context?.dataProfiles?.find(({ variant }) => variant === "populated");
  const graph = useMemo(() => buildCodeFlow({ title: frame.title, structure, target, frame, element, incoming, outgoing, dataProfile }, t),
    [frame, structure, target, element, incoming, outgoing, dataProfile, t]);
  const selectedCodeNode = codeNode && graph.nodes.has(codeNode) ? codeNode : undefined;

  function destination(element: ScreenElement) {
    if (usingPreview) return;
    return outgoing.find(({ transition }) => transition &&
      (transition.elementId ? transition.elementId === element.id : Boolean(element.href && !element.directBlocked && transition.href === element.href)));
  }
  const itemDestination = element && destination(element);
  const requestedFull = initialFullFile === state.capture.file;
  const captureFirst = Boolean(state.fullCapture || state.scrollCaptureIssue || requestedFull);
  const inspector = tab === "Information" && <CaptureInspector key={state.capture.file} title={screen.title} captureBase={captureBase}
    capture={state.capture} fullCapture={state.fullCapture} initialFull={requestedFull || Boolean(state.fullCapture?.scrollRegions)}
    elements={state.elements ?? []} canFollow={(element) => Boolean(destination(element))}
    follow={(element) => { const next = destination(element); if (next) open(next.to, next); }}
    mode={mode} setMode={setMode} focusedId={element?.id} />;

  return (
    <aside className="capture-detail" aria-label={t("Screen details", "화면 상세")}>
      <header className="detail-header">
        <div><h2>{frame.title}</h2><p className="capture-url">{frame.path}</p>
          {!!state.simulations?.length && <p className="capture-warning">{t("Simulated", "모의 실행")} · {state.simulations.join(" · ").toUpperCase()}</p>}
          {!!state.network?.simulatedMutations?.length && <p className="capture-warning">
            {t("Simulated write, no server request", "저장 모의 실행 · 서버 전송 없음")} · {state.network.simulatedMutations.join(", ")}
          </p>}
        </div>
        <button type="button" className="close-detail" aria-label={t("Close screen details", "화면 상세 닫기")} onClick={close}>×</button>
      </header>
      <DetailTabs tab={tab} select={setTab} count={context?.states.length} props={!!state.renderedComponents || !!components?.roots[screen.id]?.length} />
      <div className="detail-scroll" key={frame.id + tab} data-flow={tab === "Code flow"}>
        {tab === "Props" && <ComponentProps graph={components} screenId={screen.id} tree={state.renderedComponents} element={element}
          initialFilter={showProps ? new URLSearchParams(location.search).get("component") ?? undefined : undefined}
          elements={state.elements ?? []} inspect={item => { setElement(item); setView({ tab: "Code flow", elementId: item.id }); setCodeNode(undefined); }} />}
        {tab === "Information" && frame.preview?.frame && appState && <nav className="detail-tabs" aria-label={t("Capture source", "캡처 출처")}>
          <button type="button" aria-pressed={usingPreview} onClick={() => { setPreferApp(false); setElement(undefined); }}>{t("Component preview", "컴포넌트 미리보기")}</button>
          <button type="button" aria-pressed={!usingPreview} onClick={() => { setPreferApp(true); setElement(undefined); }}>{t("App capture", "앱 캡처")}</button>
        </nav>}
        {tab === "Information" && state.scrollCaptureIssue && <div role="status" className="detail-warning">
          <strong>{t("Incomplete scroll capture", "스크롤 캡처 미완료")}</strong>
          <p>{state.scrollCaptureIssue === "limit" ?
            t("The scroll area exceeded the capture limit.", "스크롤 영역이 캡처 한도를 초과했습니다.") :
            state.scrollCaptureIssue === "unstable" ?
            t("Content changed during capture.", "캡처 중에 화면 내용이 바뀌었습니다.") :
            t("This scroll layout is unsupported.", "이 화면의 스크롤 구조는 아직 지원하지 않습니다.")}</p>
        </div>}
        {captureFirst && inspector}
        {tab !== "Code flow" && <PreviewEvidence report={frame.preview} target={target} />}
        {tab !== "Code flow" && context?.parent && <button type="button" className="parent-screen" onClick={() => context.openState(context.parent!.id)}>{t("Parent screen", "상위 화면")} · {context.parent.title}</button>}
        {tab === "Information" && incomplete && <div role="status" className="detail-warning">
          <strong>{t("Incomplete capture", "캡처 미완료")}</strong>
          {state.readiness?.status !== "ready" && state.readiness && <p>
            {detailLabel(t, state.readiness.status)}{state.readiness.timedOut ? t(" · Wait expired", " · 대기 시간 초과") : ""}{t(": ", " · ")}
            {state.readiness.reasons.map(reason => detailMessage(t, reason)).join(" ")}
          </p>}
          {!!state.network?.missingRequired.length && <p>{t("Required test reads could not be loaded.", "필수 테스트 데이터를 불러오지 못했습니다.")}</p>}
        </div>}
        {tab === "Information" && state.visual && <details className="detail-disclosure" open={state.visual.status==="partial"}>
          <summary>{t("Visual resources", "이미지 리소스")} · {t(`${state.visual.loaded}/${state.visual.visible} visible loaded`, `화면 내 ${state.visual.loaded}/${state.visual.visible}개 로드 완료`)}</summary>
          <p>{state.visual.succeeded}/{state.visual.requested} {t("image requests successful", "이미지 요청 성공")} · {t(`${state.visual.synthetic} synthetic`, `합성 이미지 ${state.visual.synthetic}개`)} · {state.visual.elapsedMs} ms</p>
          <p>{state.visual.retry ? t("Visual revalidation required.", "이미지 재확인이 필요합니다.") :
            t("Visible image preparation complete.", "화면에 보이는 이미지가 준비됐습니다.")} {t("Interaction verification is separate.", "상호작용은 별도로 검증합니다.")}</p>
          <ul className="unverified-actions">{state.visual.resources.filter(r=>r.visible||r.status!=="loaded").map((r,i)=><li key={r.key+i}>
            <strong>{detailLabel(t, r.type)} · {detailLabel(t, r.status)} · {detailLabel(t, r.source)}</strong><span>{r.origin}{r.httpStatus? " · HTTP "+r.httpStatus:""}{r.visible ? t(" · visible", " · 화면에 표시됨") : ""}</span>
            {r.reason&&<small>{detailMessage(t, r.reason)}</small>}
          </li>)}</ul>
        </details>}
        {tab === "Information" && state.access && <p className="capture-url">{state.access === "role-required" ?
          t("Role required", "권한 필요") : t("Login required", "로그인 필요")}</p>}
        {tab === "Information" && state.dataVariant && <p className="capture-url">{detailLabel(t, dataStateTitle[state.dataVariant])}</p>}
        {tab === "Information" && Object.entries(frame.params ?? {}).map(([name, value]) => <p className="capture-url" key={name}>{name} = {value}</p>)}
        {tab === "Code flow" && <>
          {element && <button type="button" className="logic-toggle" onClick={() => { setElement(undefined); setCodeNode(undefined); }}>{t("Show screen code flow", "화면 전체 코드 흐름 보기")}</button>}
          <ScreenCodeFlow key={graph.root} graph={graph} selected={selectedCodeNode} select={setCodeNode} focused={Boolean(element)} />
        </>}
        {tab === "Source" && <SourceExcerpt node={graph.nodes.get(selectedCodeNode ?? graph.root)} />}
        {tab === "States" && context && <StateList items={context.states} open={context.openState} />}
        {tab === "Information" && <>
          <FeatureNames features={context?.features} />
          {incoming && <p className="arrival-action"><span>{incoming.observed ? t("Observed action", "관찰한 동작") : incoming.inferred ? t("Source plan", "소스 분석 계획") : t("URL discovery", "URL 탐색")}</span>{incoming.label}{incoming.evidenceReason && <small>{detailMessage(t, incoming.evidenceReason)}</small>}</p>}
          {target?.preconditions.map((condition) => <p key={condition}>{condition}</p>)}
          {itemDestination?.observed && <section className="next-actions" aria-label={t("Observed item destination", "실행으로 확인한 항목의 목적지")}>
            <h3>{t("Observed destination", "실행으로 확인한 목적지")}</h3>
            <ul><li><button type="button" onClick={() => open(itemDestination.to, itemDestination)}>
              <strong>{byId.get(itemDestination.to)?.title}</strong><span>{itemDestination.label}</span>
            </button></li></ul>
          </section>}
          <DataEvidence profiles={context?.dataProfiles} diagnostics={context?.dataDiagnostics} />
          {!!context?.observedActions?.length && <details className="detail-disclosure">
            <summary>{t(`Observed without images (${context.observedActions.length})`, `도착 이미지 없이 확인한 동작 ${context.observedActions.length}개`)}</summary>
            <ul className="unverified-actions">{context.observedActions.map((event, index) => <li key={index}>
              <strong>{event.name}</strong><span>{event.heading}</span><small>{event.url}</small>
            </li>)}</ul>
          </details>}
          {!!context?.unverifiedEvents?.length && <details className="detail-disclosure">
            <summary>{t(`${context.unverifiedEvents.length} unverified actions`, `미검증 동작 ${context.unverifiedEvents.length}개`)}</summary>
            <ul className="unverified-actions">{context.unverifiedEvents.map((event, index) => <li key={index}>
              <strong>{event.name}</strong><span>{detailLabel(t, event.status)}{event.cause ? " · " + detailLabel(t, event.cause) : ""}</span>
              {event.reason && <small>{detailMessage(t, event.reason)}</small>}
            </li>)}</ul>
          </details>}
        </>}
        {!captureFirst && state.dataVariant && inspector}
        {!!outgoing.length && tab === "Information" && <section className="next-actions" aria-label={t("Next screens", "다음 화면")}>
          <h3>{t("Next screens", "다음 화면")}</h3>
          <ul>{outgoing.map((edge) => <li key={edge.id}>
            <button type="button" onClick={() => open(edge.to, edge)}>
              <strong>{edge.label}</strong>
              <span>{byId.get(edge.to)?.title} {edge.observed ? "" : edge.inferred ? t("· Source plan", "· 소스 분석 계획") : t("· URL discovery", "· URL 탐색")}</span>
              {!edge.observed && (edge.evidenceReason || edge.graph?.execution?.reason) && <span>{detailMessage(t, edge.evidenceReason || edge.graph?.execution?.reason || "")}</span>}
            </button>
          </li>)}</ul>
        </section>}
        {!captureFirst && !state.dataVariant && inspector}
        {tab === "Information" && screen.routing?.status === "unknown" && <details className="detail-disclosure">
          <summary>{t("Route matching", "경로 일치 여부")}</summary><p>{detailMessage(t, screen.routing.reason)}</p>
        </details>}
        {tab === "Information" && Boolean(state.network?.responses?.length || state.network?.blocked.length || state.network?.renderFailures?.length) && <details className="detail-disclosure">
          <summary>{t("API and browser requests", "API 및 브라우저 요청")}</summary>
          <ul>{state.network?.responses?.map(({ url, method, operation, source, status, outcome }, index) => <li key={"response-" + index}>
            {method} {new URL(url).pathname}{operation && " · " + operation} · {detailLabel(t, dataSourceLabel[source])} · HTTP {status} · {detailLabel(t, outcome)}
          </li>)}
          {state.network?.blocked.map(({ url, method, operation, reason }, index) => <li key={index}>
            {method} {new URL(url).pathname}{operation && " · " + operation} · {detailMessage(t, reason)}
          </li>)}
          {state.network?.renderFailures?.map((failure) => <li key={failure}>{detailMessage(t, failure)}</li>)}</ul>
        </details>}
      </div>
    </aside>
  );
}

/** 캡처가 없는 화면도 계획의 진입 조건과 연결된 코드를 열 수 있다. */
export function CandidateDetail({ candidate, structure, close, context, outgoing }: {
  candidate: BoardCandidate; structure?: ApplicationStructure; close: () => void; context?: DetailsContext; outgoing?: BoardTransition[];
}) {
  const t = useText();
  const [tab, setTab] = useState<DetailTab>("Information");
  const [selected, setSelected] = useState<string>();
  const graph = buildCodeFlow({ title: candidate.label, target: candidate.target, structure, outgoing,
    dataProfile: context?.dataProfiles?.find(({ variant }) => variant === "populated") }, t);
  const path = candidate.target?.path ?? (candidate.url && routeLocation(new URL(candidate.url)).pathname);
  return <aside className="capture-detail" aria-label={t("Screen details", "화면 상세")}>
    <header className="detail-header"><div><h2>{candidate.label}</h2>{path && <p className="capture-url">{path}</p>}</div>
      <button type="button" className="close-detail" aria-label={t("Close screen details", "화면 상세 닫기")} onClick={close}>×</button></header>
    <DetailTabs tab={tab} select={setTab} count={context?.states.length} />
    <div className="detail-scroll" data-flow={tab === "Code flow"}>
      {context?.parent && <button type="button" className="parent-screen" onClick={() => context.openState(context.parent!.id)}>{t("Parent screen", "상위 화면")} · {context.parent.title}</button>}
      {tab === "Information" && <CaptureFailure candidate={candidate} structure={structure} />}
      {tab === "Information" && <PreviewEvidence report={candidate.preview} target={candidate.target} />}
      {tab === "Code flow" && <ScreenCodeFlow graph={graph} selected={selected} select={setSelected} focused={false} />}
      {tab === "Information" && <><FeatureNames features={context?.features} />
        <DataEvidence profiles={context?.dataProfiles} diagnostics={context?.dataDiagnostics} /></>}
      {tab === "Source" && <SourceExcerpt node={graph.nodes.get(selected ?? graph.root)} />}
      {tab === "States" && context && <StateList items={context.states} open={context.openState} />}
    </div>
  </aside>;
}

/** 보드의 미렌더링 상태에 실제 실패와 소스에서 확인한 진입 정보를 덧붙인다. */
function CaptureFailure({ candidate, structure }: { candidate: BoardCandidate; structure?: ApplicationStructure }) {
  const t = useText();
  const target = candidate.target;
  const reason = candidate.reason.replace(/\x1b\[[\d;]*m/g, "").split(/\nCall log:/i, 1)[0].trim();
  const summary = /session|auth|login gate/i.test(reason) ? t("A test session is required.", "테스트 세션이 필요합니다.") :
    /maxDurationMs|maxNodes|budget/i.test(reason) ? t("The capture budget was reached.", "캡처 한도에 도달했습니다.") :
    /fixture|required read|read unavailable/i.test(reason) ? t("Required test data was unavailable.", "필요한 테스트 데이터를 불러올 수 없습니다.") :
    /no executable entry|verification condition was found/i.test(reason)
      ? t("A verified entry or click sequence is unavailable.", "검증된 진입 경로나 클릭 순서가 없습니다.") :
      target?.status === "incomplete" ? t("The screen did not meet its capture conditions.", "화면이 캡처 조건을 충족하지 못했습니다.") : t("A verified capture is pending.", "아직 검증된 캡처가 없습니다.");
  const edges = target && structure?.transitions.filter(({ to, role }) => to === target.id && role !== "hierarchy") || [];
  const replays = new Map((structure?.transitions ?? []).flatMap(({ replay }) => (replay ?? []).flatMap((item) => {
    const end = item.steps.findIndex(({ targetId }) => targetId === target?.id);
    return end < 0 ? [] : [[item.id, { startUrl: item.startUrl, steps: item.steps.slice(0, end + 1) }] as const];
  })));
  const operations = [...new Set(edges.flatMap(({ operations }) => operations ?? []))];
  return <>
    <div className="detail-warning" role="status"><strong>{t("Capture unavailable", "캡처 없음")}</strong><p>{summary}</p></div>
    {reason && <details className="detail-disclosure"><summary>{t("Failure details", "실패 세부 정보")}</summary><p>{detailMessage(t, reason)}</p></details>}
    {target && <details className="detail-disclosure"><summary>{t("Entry conditions", "진입 조건")}</summary>
      {target.requiresAuth && <p>{t("Test session required", "테스트 세션 필요")}</p>}
      {target.path && <p><code>{target.path}</code></p>}
      {target.preconditions.map((condition, index) => <p key={index}>{condition}</p>)}
      {operations.length > 0 && <p>{t("Required reads", "필수 조회")} · {operations.join(", ")}</p>}
      {Array.from(replays, ([id, { startUrl, steps }]) => <section key={id}>
        <p>{t("Start at", "시작 경로")} <code>{startUrl}</code></p>
        <ol>{steps.map(({ label, selector }, index) => <li key={index}>{label} · <code>{selector}</code></li>)}</ol>
      </section>)}
      {target.expect.visible.length > 0 && <p>{t("Expected elements", "예상 요소")} · <code>{target.expect.visible.join(", ")}</code></p>}
      {target.expect.text.length > 0 && <p>{t("Expected text", "예상 문구")} · {target.expect.text.join(", ")}</p>}
    </details>}
  </>;
}

/** 소스 와이어프레임의 JSX 선택을 기존 코드 그래프와 소스 패널로 연결한다. */
export function WireframeDetail({ candidate, structure, element, inspect, close, outgoing, open, states = [], features }: {
  candidate: BoardCandidate; structure?: ApplicationStructure; element?: WireframeElement;
  inspect: (element: WireframeElement | undefined) => void; close: () => void;
  outgoing: BoardTransition[]; open: (id: string, edge?: BoardTransition) => void; states?: ScreenStateItem[]; features?: string[];
}) {
  const t = useText();
  const defaultTab = element ? "Code flow" : "Wireframe";
  const [view, setView] = useState<{ tab: DetailTab; elementId?: string }>({ tab: defaultTab, elementId: element?.id });
  const tab = view.elementId === element?.id ? view.tab : defaultTab;
  const setTab = (tab: DetailTab) => setView({ tab, elementId: element?.id });
  const [selected, setSelected] = useState<string>();
  const [eventId, setEventId] = useState<string>();
  const event = element?.events.find(({ id }) => id === eventId) ?? element?.events[0];
  const graph = buildCodeFlow({ title: candidate.label, target: candidate.target, structure, outgoing,
    element: element ? { id: event?.id ?? element.id, name: wireframeElementName(element), source: element.source,
      handler: event?.handler, callGraph: event?.callGraph } : undefined, sourceTransitions: event?.transitions }, t);
  const focus = selected && graph.nodes.has(selected) ? selected : undefined;
  const links = element ? outgoing.filter(({ graph }) => graph && event?.transitions.includes(graph.id)) : outgoing;
  function choose(item: WireframeElement | undefined) {
    inspect(item);
    setEventId(undefined);
    setSelected(undefined);
    setView({ tab: "Code flow", elementId: item?.id });
  }
  return <aside className="capture-detail" aria-label={t("Screen details", "화면 상세")}>
    <header className="detail-header"><div><h2>{candidate.label}</h2>{candidate.path && <p className="capture-url">{candidate.path}</p>}</div>
      <button type="button" className="close-detail" aria-label={t("Close screen details", "화면 상세 닫기")} onClick={close}>×</button></header>
    <DetailTabs tab={tab} select={setTab} count={states.length} wireframe />
    <div className="detail-scroll" key={tab} data-flow={tab === "Code flow"}>
      {tab === "Wireframe" && <WireframePreview wireframe={candidate.wireframe!} inspect={choose} path={candidate.path} selected={element?.id} full />}
      {tab === "Code flow" && <>
        {element && <button type="button" className="logic-toggle" onClick={() => choose(undefined)}>{t("Show screen code flow", "화면 전체 코드 흐름 보기")}</button>}
        {element?.events && element.events.length > 1 && <label>{t("Event", "이벤트")} <select value={event?.id} onChange={(change) => {
          setEventId(change.currentTarget.value); setSelected(undefined);
        }}>{element.events.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select></label>}
        <ScreenCodeFlow key={graph.root} graph={graph} selected={focus} select={setSelected} focused={Boolean(element)} />
        {element && (element.binding || element.repeat || element.condition) && <dl className="wireframe-bindings">
          {element.binding && <><dt>{t("Value", "값")}</dt><dd><code>{element.binding}</code></dd></>}
          {element.repeat && <><dt>{t("Repeated data", "반복 데이터")}</dt><dd><code>{element.repeat}</code></dd></>}
          {element.condition && <><dt>{t("Render condition", "렌더링 조건")}</dt><dd><code>{element.condition}</code></dd></>}
        </dl>}
      </>}
      {tab === "Source" && <SourceExcerpt node={graph.nodes.get(focus ?? graph.root)} />}
      {tab === "States" && <StateList items={states} open={open} />}
      {!!links.length && (tab === "Wireframe" || tab === "Code flow" && element) && <section className="next-actions" aria-label={t("Next screens", "다음 화면")}>
        <h3>{t("Next screens", "다음 화면")}</h3><ul>{links.map((edge) => <li key={edge.id}><button type="button" onClick={() => open(edge.to, edge)}>
          <strong>{edge.destinationTitle ?? edge.label}</strong><span>{edge.graph?.provenance === "source" ? t("Source", "소스") : t("Inferred", "추론")}</span>
        </button></li>)}</ul>
      </section>}
      {tab === "Information" && <>
        <FeatureNames features={features} />
        {candidate.target?.preconditions.map((condition) => <p key={condition}>{condition}</p>)}
        {!!candidate.wireframe?.unresolved.length && <details className="detail-disclosure">
          <summary>{t("Unresolved JSX", "분석하지 못한 JSX")} ({candidate.wireframe.unresolved.length})</summary>
          <ul>{candidate.wireframe.unresolved.map(({ source, reason }) => <li key={`${source.file}:${source.line}:${source.column}`}>
            <code>{source.file}:{source.line}</code> {detailMessage(t, reason)}
          </li>)}</ul>
        </details>}
      </>}
    </div>
  </aside>;
}
