import { useMemo, useState } from "react";
import type { AnalysisRun, PreviewReport, ScreenElement, WireframeElement } from "@app-storyboard/core/result";
import type { ApplicationStructure } from "@app-storyboard/core/structure";
import { CaptureInspector } from "./element-details.js";
import { isIncomplete } from "./flow-graph.js";
import type { BoardCandidate, BoardFrame, BoardTarget, BoardTransition } from "./flow-graph.js";
import { buildCodeFlow, dataSourceLabel, ScreenCodeFlow, SourceExcerpt } from "./screen-code-flow.js";
import { dataStateTitle, type ScreenStateItem } from "./overview.js";
import { WireframePreview, wireframeElementName } from "./wireframe-preview.js";

const detailTabs = ["Information", "Code flow", "States", "Source"] as const;
type DetailTab = typeof detailTabs[number] | "Wireframe";

function DetailTabs({ tab, select, count = 0, wireframe = false }: {
  tab: DetailTab; select: (value: DetailTab) => void; count?: number; wireframe?: boolean;
}) {
  const tabs: readonly DetailTab[] = wireframe ? ["Wireframe", "Code flow", "States", "Source", "Information"] : detailTabs;
  return <nav className="detail-tabs" aria-label="Screen detail views">
    {tabs.filter((value) => value !== "States" || count > 0).map((value) => <button type="button" key={value}
      aria-pressed={tab === value} onClick={() => select(value)}>{value === "States" ? `States (${count})` : value}</button>)}
  </nav>;
}

function StateList({ items, open }: { items: ScreenStateItem[]; open: (id: string) => void }) {
  return <ul className="screen-state-list">
    {items.map(({ id, title, status, kind, reason }) => <li key={id}>
      <button type="button" onClick={() => open(id)}><strong>{title}</strong>
        <span>{kind === "overlay" ? "Overlay" : kind === "instance" ? "Route instance" : "Screen state"} · {status === "ready" ? "Captured" : status.replaceAll("-", " ")}</span>
        {reason && <small>{reason}</small>}</button>
    </li>)}
  </ul>;
}

type DataProfiles = NonNullable<AnalysisRun["discovery"]>["dataProfiles"];
type DetailsContext = { states: ScreenStateItem[]; dataProfiles?: DataProfiles; dataDiagnostics?: string[];
  features?: string[]; parent?: { id: string; title: string }; openState: (id: string) => void };

function FeatureNames({ features = [] }: { features?: string[] }) {
  return features.length > 0 && <p aria-label="Features"><strong>Features</strong> · {features.join(" · ")}</p>;
}

function DataEvidence({ profiles = [], diagnostics = [] }: { profiles?: DataProfiles; diagnostics?: string[] }) {
  if (!profiles.length && !diagnostics.length) return null;
  return <details className="detail-disclosure">
    <summary>Data dependencies and states</summary>
    <ul>{profiles.map(({ variant, status, reason, operations, failure, evidence }) => <li key={variant}>
      <strong>{dataStateTitle[variant]} · {status}</strong>
      <p>{reason}</p>
      <p>{operations.join(" → ")}</p>
      {failure && <p>{failure}</p>}
      {evidence.map(({ file, line, quote }) => <p key={file + line + quote}><code>{file}:{line}</code> · {quote}</p>)}
    </li>)}{diagnostics.map((message) => <li key={message}>{message}</li>)}</ul>
  </details>;
}

/** 프리뷰의 준비 결과와 실제 앱 진입 결과를 화면 상세에서 각각 표시한다. */
function PreviewEvidence({ report, target }: { report?: PreviewReport; target?: BoardTarget }) {
  if (!report) return null;
  return <details className="detail-disclosure">
    <summary>Preview {report.status} · App {target?.status ?? "unattempted"}</summary>
    {report.component && <p><code>{report.component.file}</code> · {report.component.exportName}</p>}
    {!!report.attempts.length && <ol>{report.attempts.map(({ reason, evidence }, index) => <li key={index}>
      <p>{reason}</p>{evidence.map((line, index) => <p key={index}>{line}</p>)}
    </li>)}</ol>}
    {target?.reason && <p>{target.reason}</p>}
  </details>;
}

/** 선택한 프레임의 실제 캡처, 관찰된 다음 단계와 진단을 보여준다. 원본 코드는 요소를 선택한 후 열 수 있다. */
export function CaptureDetail({ frame, captureBase, incoming, outgoing, byId, open, close, structure, target, mode, setMode, element, setElement, context }: {
  frame: BoardFrame;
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
  const [view, setView] = useState<{ tab: DetailTab; elementId?: string }>({ tab: "Code flow" });
  const tab = view.elementId === element?.id ? view.tab : "Code flow";
  const setTab = (tab: DetailTab) => setView({ tab, elementId: element?.id });
  const [codeNode, setCodeNode] = useState<string>();
  const [preferApp, setPreferApp] = useState(false);
  const { screen } = frame;
  const appState = frame.previewOnly ? frame.appState : frame.state;
  const usingPreview = Boolean(frame.preview?.frame && !preferApp);
  const state = (usingPreview ? frame.preview?.frame : appState) ?? frame.state;
  const incomplete = isIncomplete(state);
  const dataProfile = context?.dataProfiles?.find(({ variant }) => variant === "populated");
  const graph = useMemo(() => buildCodeFlow({ title: frame.title, structure, target, frame, element, incoming, outgoing, dataProfile }),
    [frame, structure, target, element, incoming, outgoing, dataProfile]);
  const selectedCodeNode = codeNode && graph.nodes.has(codeNode) ? codeNode : undefined;

  function destination(element: ScreenElement) {
    if (usingPreview) return;
    return outgoing.find(({ transition }) => transition &&
      (transition.elementId ? transition.elementId === element.id : Boolean(element.href && !element.directBlocked && transition.href === element.href)));
  }
  const itemDestination = element && destination(element);

  return (
    <aside className="capture-detail" aria-label="Screen details">
      <header className="detail-header">
        <div><h2>{frame.title}</h2><p className="capture-url">{frame.path}</p></div>
        <button type="button" className="close-detail" aria-label="Close screen details" onClick={close}>×</button>
      </header>
      <DetailTabs tab={tab} select={setTab} count={context?.states.length} />
      <div className="detail-scroll" key={frame.id} data-flow={tab === "Code flow"}>
        {tab === "Information" && frame.preview?.frame && appState && <nav className="detail-tabs" aria-label="Capture source">
          <button type="button" aria-pressed={usingPreview} onClick={() => { setPreferApp(false); setElement(undefined); }}>Component preview</button>
          <button type="button" aria-pressed={!usingPreview} onClick={() => { setPreferApp(true); setElement(undefined); }}>App capture</button>
        </nav>}
        {tab !== "Code flow" && <PreviewEvidence report={frame.preview} target={target} />}
        {tab !== "Code flow" && context?.parent && <button type="button" className="parent-screen" onClick={() => context.openState(context.parent!.id)}>Parent screen · {context.parent.title}</button>}
        {tab === "Information" && incomplete && <div role="status" className="detail-warning">
          <strong>Incomplete capture</strong>
          {state.readiness?.status !== "ready" && state.readiness && <p>
            {state.readiness.status}{state.readiness.timedOut ? " · Wait expired" : ""}: {state.readiness.reasons.join(" ")}
          </p>}
          {!!state.network?.missingRequired.length && <p>Required test reads could not be loaded.</p>}
        </div>}
        {tab === "Information" && state.access && <p className="capture-url">Login required</p>}
        {tab === "Information" && state.dataVariant && <p className="capture-url">{dataStateTitle[state.dataVariant]}</p>}
        {tab === "Information" && Object.entries(frame.params ?? {}).map(([name, value]) => <p className="capture-url" key={name}>{name} = {value}</p>)}
        {tab === "Code flow" && <>
          {element && <button type="button" className="logic-toggle" onClick={() => { setElement(undefined); setCodeNode(undefined); }}>Show screen code flow</button>}
          <ScreenCodeFlow key={graph.root} graph={graph} selected={selectedCodeNode} select={setCodeNode} focused={Boolean(element)} />
        </>}
        {tab === "Source" && <SourceExcerpt node={graph.nodes.get(selectedCodeNode ?? graph.root)} />}
        {tab === "States" && context && <StateList items={context.states} open={context.openState} />}
        {tab === "Information" && <>
          <FeatureNames features={context?.features} />
          {incoming && <p className="arrival-action"><span>{incoming.observed ? "Observed action" : incoming.inferred ? "Source plan" : "URL discovery"}</span>{incoming.label}</p>}
          {target?.preconditions.map((condition) => <p key={condition}>{condition}</p>)}
          {itemDestination?.observed && <section className="next-actions" aria-label="Observed item destination">
            <h3>Observed destination</h3>
            <ul><li><button type="button" onClick={() => open(itemDestination.to, itemDestination)}>
              <strong>{byId.get(itemDestination.to)?.title}</strong><span>{itemDestination.label}</span>
            </button></li></ul>
          </section>}
          <DataEvidence profiles={context?.dataProfiles} diagnostics={context?.dataDiagnostics} />
        </>}
        {!!outgoing.length && tab === "Information" && <section className="next-actions" aria-label="Next screens">
          <h3>Next screens</h3>
          <ul>{outgoing.map((edge) => <li key={edge.id}>
            <button type="button" onClick={() => open(edge.to, edge)}>
              <strong>{edge.label}</strong>
              <span>{byId.get(edge.to)?.title} {edge.observed ? "" : edge.inferred ? "· Source plan" : "· URL discovery"}</span>
              {!edge.observed && edge.graph?.execution?.reason && <span>{edge.graph.execution.reason}</span>}
            </button>
          </li>)}</ul>
        </section>}
        {tab === "Information" && <CaptureInspector title={screen.title} captureBase={captureBase} capture={state.capture} fullCapture={state.fullCapture}
          elements={state.elements ?? []} canFollow={(element) => Boolean(destination(element))}
          follow={(element) => { const next = destination(element); if (next) open(next.to, next); }}
          mode={mode} setMode={setMode} focusedId={element?.id} />}
        {tab === "Information" && screen.routing?.status === "unknown" && <details className="detail-disclosure">
          <summary>Route matching</summary><p>{screen.routing.reason}</p>
        </details>}
        {tab === "Information" && Boolean(state.network?.responses?.length || state.network?.blocked.length || state.network?.renderFailures?.length) && <details className="detail-disclosure">
          <summary>API and browser requests</summary>
          <ul>{state.network?.responses?.map(({ url, method, operation, source, status, outcome }, index) => <li key={"response-" + index}>
            {method} {new URL(url).pathname}{operation && " · " + operation} · {dataSourceLabel[source]} · HTTP {status} · {outcome}
          </li>)}
          {state.network?.blocked.map(({ url, method, operation, reason }, index) => <li key={index}>
            {method} {new URL(url).pathname}{operation && " · " + operation} · {reason}
          </li>)}
          {state.network?.renderFailures?.map((failure) => <li key={failure}>{failure}</li>)}</ul>
        </details>}
      </div>
    </aside>
  );
}

/** 캡처가 없는 화면도 계획의 진입 조건과 연결된 코드를 열 수 있다. */
export function CandidateDetail({ candidate, structure, close, context, outgoing }: {
  candidate: BoardCandidate; structure?: ApplicationStructure; close: () => void; context?: DetailsContext; outgoing?: BoardTransition[];
}) {
  const [tab, setTab] = useState<DetailTab>("Information");
  const [selected, setSelected] = useState<string>();
  const graph = buildCodeFlow({ title: candidate.label, target: candidate.target, structure, outgoing,
    dataProfile: context?.dataProfiles?.find(({ variant }) => variant === "populated") });
  const path = candidate.target?.path ?? (candidate.url && new URL(candidate.url).pathname);
  return <aside className="capture-detail" aria-label="Screen details">
    <header className="detail-header"><div><h2>{candidate.label}</h2>{path && <p className="capture-url">{path}</p>}</div>
      <button type="button" className="close-detail" aria-label="Close screen details" onClick={close}>×</button></header>
    <DetailTabs tab={tab} select={setTab} count={context?.states.length} />
    <div className="detail-scroll" data-flow={tab === "Code flow"}>
      {context?.parent && <button type="button" className="parent-screen" onClick={() => context.openState(context.parent!.id)}>Parent screen · {context.parent.title}</button>}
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
  const target = candidate.target;
  const reason = candidate.reason.replace(/\x1b\[[\d;]*m/g, "").split(/\nCall log:/i, 1)[0].trim();
  const summary = /session|auth|login gate/i.test(reason) ? "A test session is required." :
    /maxDurationMs|maxNodes|budget/i.test(reason) ? "The capture budget was reached." :
    /fixture|required read|read unavailable/i.test(reason) ? "Required test data was unavailable." :
    /no executable entry|verification condition was found/i.test(reason)
      ? "A verified entry or click sequence is unavailable." :
      target?.status === "incomplete" ? "The screen did not meet its capture conditions." : "A verified capture is pending.";
  const edges = target && structure?.transitions.filter(({ to, role }) => to === target.id && role !== "hierarchy") || [];
  const replays = new Map((structure?.transitions ?? []).flatMap(({ replay }) => (replay ?? []).flatMap((item) => {
    const end = item.steps.findIndex(({ targetId }) => targetId === target?.id);
    return end < 0 ? [] : [[item.id, { startUrl: item.startUrl, steps: item.steps.slice(0, end + 1) }] as const];
  })));
  const operations = [...new Set(edges.flatMap(({ operations }) => operations ?? []))];
  return <>
    <div className="detail-warning" role="status"><strong>Capture unavailable</strong><p>{summary}</p></div>
    {reason && <details className="detail-disclosure"><summary>Failure details</summary><p>{reason}</p></details>}
    {target && <details className="detail-disclosure"><summary>Entry conditions</summary>
      {target.requiresAuth && <p>Test session required</p>}
      {target.path && <p><code>{target.path}</code></p>}
      {target.preconditions.map((condition, index) => <p key={index}>{condition}</p>)}
      {operations.length > 0 && <p>Required reads · {operations.join(", ")}</p>}
      {Array.from(replays, ([id, { startUrl, steps }]) => <section key={id}>
        <p>Start at <code>{startUrl}</code></p>
        <ol>{steps.map(({ label, selector }, index) => <li key={index}>{label} · <code>{selector}</code></li>)}</ol>
      </section>)}
      {target.expect.visible.length > 0 && <p>Expected elements · <code>{target.expect.visible.join(", ")}</code></p>}
      {target.expect.text.length > 0 && <p>Expected text · {target.expect.text.join(", ")}</p>}
    </details>}
  </>;
}

/** 소스 와이어프레임의 JSX 선택을 기존 코드 그래프와 소스 패널로 연결한다. */
export function WireframeDetail({ candidate, structure, element, inspect, close, outgoing, open, states = [], features }: {
  candidate: BoardCandidate; structure?: ApplicationStructure; element?: WireframeElement;
  inspect: (element: WireframeElement | undefined) => void; close: () => void;
  outgoing: BoardTransition[]; open: (id: string, edge?: BoardTransition) => void; states?: ScreenStateItem[]; features?: string[];
}) {
  const defaultTab = element ? "Code flow" : "Wireframe";
  const [view, setView] = useState<{ tab: DetailTab; elementId?: string }>({ tab: defaultTab, elementId: element?.id });
  const tab = view.elementId === element?.id ? view.tab : defaultTab;
  const setTab = (tab: DetailTab) => setView({ tab, elementId: element?.id });
  const [selected, setSelected] = useState<string>();
  const [eventId, setEventId] = useState<string>();
  const event = element?.events.find(({ id }) => id === eventId) ?? element?.events[0];
  const graph = buildCodeFlow({ title: candidate.label, target: candidate.target, structure, outgoing,
    element: element ? { id: event?.id ?? element.id, name: wireframeElementName(element), source: element.source,
      handler: event?.handler, callGraph: event?.callGraph } : undefined, sourceTransitions: event?.transitions });
  const focus = selected && graph.nodes.has(selected) ? selected : undefined;
  const links = element ? outgoing.filter(({ graph }) => graph && event?.transitions.includes(graph.id)) : outgoing;
  function choose(item: WireframeElement | undefined) {
    inspect(item);
    setEventId(undefined);
    setSelected(undefined);
    setView({ tab: "Code flow", elementId: item?.id });
  }
  return <aside className="capture-detail" aria-label="Screen details">
    <header className="detail-header"><div><h2>{candidate.label}</h2>{candidate.path && <p className="capture-url">{candidate.path}</p>}</div>
      <button type="button" className="close-detail" aria-label="Close screen details" onClick={close}>×</button></header>
    <DetailTabs tab={tab} select={setTab} count={states.length} wireframe />
    <div className="detail-scroll" key={tab} data-flow={tab === "Code flow"}>
      {tab === "Wireframe" && <WireframePreview wireframe={candidate.wireframe!} inspect={choose} path={candidate.path} selected={element?.id} full />}
      {tab === "Code flow" && <>
        {element && <button type="button" className="logic-toggle" onClick={() => choose(undefined)}>Show screen code flow</button>}
        {element?.events && element.events.length > 1 && <label>Event <select value={event?.id} onChange={(change) => {
          setEventId(change.currentTarget.value); setSelected(undefined);
        }}>{element.events.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select></label>}
        <ScreenCodeFlow key={graph.root} graph={graph} selected={focus} select={setSelected} focused={Boolean(element)} />
        {element && (element.binding || element.repeat || element.condition) && <dl className="wireframe-bindings">
          {element.binding && <><dt>Value</dt><dd><code>{element.binding}</code></dd></>}
          {element.repeat && <><dt>Repeated data</dt><dd><code>{element.repeat}</code></dd></>}
          {element.condition && <><dt>Render condition</dt><dd><code>{element.condition}</code></dd></>}
        </dl>}
      </>}
      {tab === "Source" && <SourceExcerpt node={graph.nodes.get(focus ?? graph.root)} />}
      {tab === "States" && <StateList items={states} open={open} />}
      {!!links.length && (tab === "Wireframe" || tab === "Code flow" && element) && <section className="next-actions" aria-label="Next screens">
        <h3>Next screens</h3><ul>{links.map((edge) => <li key={edge.id}><button type="button" onClick={() => open(edge.to, edge)}>
          <strong>{edge.destinationTitle ?? edge.label}</strong><span>{edge.graph?.provenance === "source" ? "Source" : "Inferred"}</span>
        </button></li>)}</ul>
      </section>}
      {tab === "Information" && <>
        <FeatureNames features={features} />
        {candidate.target?.preconditions.map((condition) => <p key={condition}>{condition}</p>)}
        {!!candidate.wireframe?.unresolved.length && <details className="detail-disclosure">
          <summary>Unresolved JSX ({candidate.wireframe.unresolved.length})</summary>
          <ul>{candidate.wireframe.unresolved.map(({ source, reason }) => <li key={`${source.file}:${source.line}:${source.column}`}>
            <code>{source.file}:{source.line}</code> {reason}
          </li>)}</ul>
        </details>}
      </>}
    </div>
  </aside>;
}
