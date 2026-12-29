import type { CombinedRoutes } from "@app-storyboard/core/exploration-stats";
import { useText } from "./language.js";
import { useMemo, useRef, useState } from "react";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { appTargets, eligibleEvent, frameReady, interactionEvidence, interactionSources } from "@app-storyboard/core/exploration-stats";
import type { coverageReport } from "@app-storyboard/core/exploration-stats";
import { DataLinks } from "./data-comparison.js";
import type { DataPair } from "./data-comparison.js";
import { discoveryMessage, variants } from "./discovery-details.js";
import { frameId } from "./flow-graph.js";
import type { buildBoard } from "./flow-graph.js";

type Report = ReturnType<typeof coverageReport>;
type Props = { combined?: CombinedRoutes; pairs: DataPair[]; report: Report; run: AnalysisRun; board: ReturnType<typeof buildBoard>; open: (id: string) => void };
type Gap = { title: string; reason: string; id?: string; cause?: string };
const causeLabels: Record<string, string> = {
  safety: "Safety policy", unsupported: "Unsupported action", duplicate: "Skipped repeat", scope: "Outside scope",
  analysis: "Unconfirmed handlers", readiness: "Screen not ready", selector: "Selector or action",
  data: "Missing test data", budget: "Exploration limits", timeout: "Timeout", unknown: "Unclassified",
};

const causesKo: Record<string, string> = {
  safety: "안전 정책", unsupported: "지원하지 않는 동작", duplicate: "반복 항목 생략", scope: "탐색 범위 밖",
  analysis: "미확인 핸들러", readiness: "화면 준비 미완료", selector: "선택자 또는 동작",
  data: "테스트 데이터 누락", budget: "탐색 한도", timeout: "시간 초과", unknown: "미분류",
};
const primaryKo: Record<string, string> = { "App targets": "앱 분석 대상", Screens: "화면", Previews: "미리보기", Wireframes: "와이어프레임" };
const eventStatusKo = { discovered: "발견", deferred: "보류", verified: "검증 완료", unchanged: "변화 없음", blocked: "차단", failed: "실패" };

function frameTitle(t: ReturnType<typeof useText>, { title, state }: Props["board"]["frames"][number]) {
  return state.dataVariant && title === state.dataVariant ? t(title, variants[state.dataVariant]) : title;
}

/** 실제 실행, 소스 검토, 이미지 준비는 각각의 분모가 있을 때만 비율을 표시한다. */
function ProgressRow({ label, count, empty }: { label: string; count?: { done: number; total: number }; empty?: string }) {
  if (!count?.total) return empty ? <div className="coverage-row"><span>{label}</span><span /><strong>{empty}</strong></div> : null;
  return <div className="coverage-row">
    <span>{label}</span>
    <progress aria-label={label} value={count.done} max={count.total} />
    <strong>{count.done} / {count.total}</strong>
  </div>;
}

/** 앱에서 확인한 여섯 항목의 분모가 다르므로 하나의 완성도로 평균 내지 않는다. */
function QualityRows({ report, planned, combined }: { report: Report; planned: boolean; combined: boolean }) {
  const t = useText();
  const q = report.quality;
  const empty = t("Not measured", "미측정");
  const screen = planned ? t("Pages", "페이지") : !report.routes?.total ? t("Observed screens", "관찰한 화면") :
    combined ? t("Current session", "현재 세션 화면") : t("Source routes", "소스에서 확인한 경로");
  return <>
    <ProgressRow label={screen} count={q.screens} empty={empty} />
    <ProgressRow label={planned ? t("States and overlays", "상태 및 오버레이") : t("In-page changes", "화면 내 상태 변경")} count={q.states} empty={empty} />
    <ProgressRow label={t("Events with captured transitions", "캡처로 전환을 확인한 이벤트")} count={q.interactions} empty={empty} />
    <ProgressRow label={t("Fully verified controls", "모든 상태에서 확인한 조작")} count={report.controls} />
    {!!report.controls.total && <p>{t(`Eligible events exclude skipped repeats. Grouping by label, source and destination leaves ${report.controls.partial} partially verified controls. All repeated items appear under Interactions.`,
      `대표 항목만 시도한 목록에서 건너뛴 행은 검증 대상에서 제외합니다. 이름·소스·목적지별로 묶은 조작 중 ${report.controls.partial}개는 일부 상태에서만 확인했습니다. 반복 노출은 아래 상호작용에서 확인할 수 있습니다.`)}</p>}
    <ProgressRow label={planned ? t("Replayed paths", "재생한 경로") : t("Navigation clicks", "화면 이동 클릭")} count={q.connections} empty={empty} />
    <ProgressRow label={t("Test data verified", "검증된 테스트 데이터")} count={q.data} empty={empty} />
    <ProgressRow label={t("Visible images", "화면 내 이미지")} count={q.images} empty={empty} />
    {!planned && <p>{t("Only classified actions appear in the state and navigation counts. Direct visits do not verify clicks.",
      "상태 변경과 화면 이동은 종류를 확인한 동작만 집계합니다. 주소로 직접 연 화면은 클릭으로 세지 않습니다.")}</p>}
  </>;
}

/** 미수집 대상은 계획 노드로, 재확인이 필요한 동작은 해당 동작이 발견된 프레임으로 연결한다. */
function captureGaps(run: AnalysisRun, board: Props["board"], t: ReturnType<typeof useText>, routes: Report["routes"]) {
  const targets: Gap[] = [];
  const gaps: Gap[] = [];
  const d = run.discovery;
  for (const title of routes?.missing ?? []) {
    const hint = run.routeInventory?.roleHints?.find(h=>h.path===title);
    targets.push({ title, reason: hint ? t("Role condition in source", "소스에 역할 조건 있음") + " · " + hint.role :
      /[:*]/.test(title)
      ? t("No matching address captured", "실제 값이 들어간 주소를 수집하지 못했습니다")
      : t("Found in source, no capture", "소스에서 확인했지만 캡처가 없습니다") });
  }
  for (const target of appTargets(d)) {
    if (target.status === "captured") continue;
    const state = target.status === "blocked" ? t("Blocked", "차단") : target.status === "incomplete" ? t("Incomplete", "미완료") : t("Not attempted", "미시도");
    targets.push({ id: board.plannedNodes.get(target.id), title: target.title,
      reason: target.reason ? state + " · " + discoveryMessage(t, target.reason) : state });
  }
  const byId = new Map(targets.map(gap => [gap.id, gap]));
  for (const candidate of board.candidates) {
    if (!candidate.discovered) gaps.push({ id: candidate.id, title: candidate.label, reason: discoveryMessage(t, candidate.reason) });
  }
  for (const preview of d?.previews ?? []) {
    if (preview.status === "rendered") continue;
    const id = board.plannedNodes.get(preview.targetId);
    const existing = id && byId.get(id);
    const reason = t("Component preview " + preview.status, preview.status === "blocked" ? "컴포넌트 미리보기 차단" : "컴포넌트 미리보기 실패");
    if (existing) existing.reason += " · " + reason;
    else gaps.push({ id, title: d?.targets.find(t => t.id === preview.targetId)?.title ?? preview.targetId, reason });
  }
  const listed = new Set([...byId.keys(), ...gaps.map(gap => gap.id)]);
  for (const frame of board.frames) {
    const { id, state, path } = frame;
    if (listed.has(id)) continue;
    const title = frameTitle(t, frame);
    if (!frameReady(state)) {
      const reasons = (state.readiness?.reasons ?? []).map(reason => discoveryMessage(t, reason));
      if (state.access) reasons.unshift(state.access === "role-required" ? t("Role required", "권한 필요") :
        t("Test session required", "테스트 세션 필요"));
      gaps.push({ id, title: title || path, reason: [...new Set(reasons)].join(" · ") ||
        t("Required data unavailable", "필수 데이터 없음") });
    } else if (state.scrollCaptureIssue || frame.preview?.frame?.scrollCaptureIssue) gaps.push({ id, title: title || path,
      reason: state.scrollCaptureIssue ? t("Incomplete scroll capture", "스크롤 캡처 미완료") :
        t("Incomplete preview scroll capture", "미리보기 스크롤 캡처 미완료") });
    else if (state.visual?.status === "partial") gaps.push({ id, title: title || path, reason: t("Images partially loaded", "일부 이미지가 로드되지 않음") });
  }
  return { targets, gaps };
}

/** 목록을 접은 동안에는 대규모 실행의 이벤트 행을 DOM에 추가하지 않는다. */
function GapList({ title, items, select, expanded = false, causes }: {
  title: string; items: Gap[]; select: (id: string) => void; expanded?: boolean; causes?: [string, number][];
}) {
  const t = useText();
  const [visible, setVisible] = useState(expanded);
  const [cause, setCause] = useState("");
  const rows = cause ? items.filter(item => item.cause === cause) : items;
  if (!items.length) return null;
  return <details className="coverage-list" open={visible} onToggle={event => setVisible(event.currentTarget.open)}>
    <summary>{title} ({items.length})</summary>
    {visible && causes && causes.length > 1 && <label>
      {t("Filter by cause", "원인별 필터")}
      <select value={cause} onChange={event => setCause(event.currentTarget.value)}>
        <option value="">{t("All causes", "모든 원인")} ({items.length})</option>
        {causes.map(([value, n]) => <option key={value} value={value}>{t(causeLabels[value] ?? value, causesKo[value] ?? value)} ({n})</option>)}
      </select>
    </label>}
    {visible && <ul>{rows.map(({ title, reason, id }, index) => {
      const content = <><strong>{title}</strong><span>{reason}</span></>;
      return <li key={index}>{id ? <button type="button" onClick={() => select(id)}>{content}</button> : content}</li>;
    })}</ul>}
  </details>;
}

/** 클릭을 시도하지 않은 기록과 실행 후 변화가 없거나 실패한 기록을 분리한다. */
function SourceInteractions({ run, open }: Pick<Props, "run" | "open">) {
  const t = useText();
  const sources = useMemo(() => interactionSources(run), [run]);
  if (!sources.exposures.total) return null;
  function breakdown(counts: typeof sources.exposures) {
    return [
      t(`${counts.total} appearances`, `노출 ${counts.total}건`),
      t(`${counts.verified} verified transitions`, `전환 검증 ${counts.verified}건`),
      counts.blocked && t(`${counts.blocked} blocked`, `차단 ${counts.blocked}건`),
      counts.discovered && t(`${counts.discovered} not attempted`, `미시도 ${counts.discovered}건`),
      counts.deferred && t(`${counts.deferred} deferred`, `보류 ${counts.deferred}건`),
      counts.failed && t(`${counts.failed} failed`, `실패 ${counts.failed}건`),
      counts.unchanged && t(`${counts.unchanged} unchanged`, `변화 없음 ${counts.unchanged}건`),
      counts.unconfirmed && t(`${counts.unconfirmed} missing transition evidence`, `전환 근거 부족 ${counts.unconfirmed}건`),
    ].filter(Boolean).join(" · ");
  }
  const rows = sources.groups.map(({ from, name, labels, source, handler, variants, destinations, exposures }) => ({
    id: frameId(from),
    title: (name || t(`${labels} labels`, `라벨 ${labels}종`)) + " · " + source,
    reason: [breakdown(exposures), t(`${variants} variants`, `조건 ${variants}종`),
      destinations > 0 && t(`${destinations} observed destinations`, `확인한 도착 상태 ${destinations}개`),
      handler && t("Handler ", "핸들러 ") + handler].filter(Boolean).join(" · "),
  }));
  const missing = sources.total - sources.done - sources.partial;
  return <>
    <p>{breakdown(sources.exposures)}</p>
    {!!sources.skippedRepeats && <p>{t(`Blocked includes ${sources.skippedRepeats} items skipped in favor of a representative. Each element is counted once per source frame.`,
      `차단 건수에는 대표 항목을 선택해 건너뛴 ${sources.skippedRepeats}건이 포함됩니다. 같은 화면 상태의 같은 요소는 한 번만 셉니다.`)}</p>}
    {!!sources.withoutSource && <p>{t(`${sources.withoutSource} records have no JSX source and are counted separately.`,
      `JSX 위치를 모르는 ${sources.withoutSource}건은 소스별 집계에서 제외했습니다.`)}</p>}
    {!!sources.total && <>
      <p>{t(`Grouped by JSX, handler and intended destination · ${sources.done} fully verified · ${sources.partial} partially verified · ${missing} with no verified transition`,
        `JSX·핸들러·예정 목적지별 집계 · 전체 검증 ${sources.done}개 · 일부 검증 ${sources.partial}개 · 확인된 전환 없음 ${missing}개`)}</p>
      <p>{t("Variants reflect labels, recorded prop types, screen states and branches. A click verifies only its own appearance.",
        "이름, 기록된 props 구조, 화면 상태와 분기로 조건을 구분합니다. 클릭한 항목만 검증으로 셉니다.")}</p>
      <GapList title={t("Appearances by source", "소스별 노출 및 검증")} items={rows} select={open} />
    </>}
  </>;
}

/** 같은 선언의 조건과 판정을 보존한다. 소스 추론만으로는 전환을 확정할 수 없다. */
function sourcePredictions(run: AnalysisRun, rows: ReturnType<typeof interactionEvidence>["rows"], t: ReturnType<typeof useText>): Gap[] {
  const graph = run.goalGraph;
  if (!graph) return [];
  const events = new Map(rows.map(row => [row.id, row]));
  const observations = new Map<string, typeof graph.observations>();
  for (const observation of graph.observations) {
    const list = observations.get(observation.goal) ?? [];
    list.push(observation);
    observations.set(observation.goal, list);
  }
  const suggested = new Set(graph.suggestions.map(item => item.goal));
  const conditions = { session: "로그인", permission: "권한", input: "입력", data: "데이터", condition: "조건 분기", query: "쿼리" };
  const groups = new Map<string, Gap>();
  for (const goal of graph.goals) {
    const { file, line, column } = goal.source;
    const title = [file + ":" + line + ":" + column, goal.control, goal.destination].filter(Boolean).join(" · ");
    const checks = observations.get(goal.id);
    for (const check of checks ?? [undefined]) {
      const row = check && events.get(check.event);
      const status = !row ? t("Unverified · no matching execution", "미검증 · 연결된 실행 기록 없음") :
        check?.outcome === "different" ? t("Observed result differs", "실제 결과가 예상과 다름") :
        row.status === "verified" && check?.outcome === "confirmed" ? t("Confirmed by click", "클릭과 도착 확인") :
        row.outcome ? t("Observed without image", "이미지 없이 관측") :
        row.status === "unchanged" ? t("No visible change", "화면 변화 없음") :
        row.status === "verified" ? t("Change observed · prediction unconfirmed", "변화 관측 · 추론 미확정") :
        t("Unverified", "미검증") + " · " + (row.reason ? discoveryMessage(t, row.reason) :
          t(causeLabels[row.cause ?? "unknown"], causesKo[row.cause ?? "unknown"]));
      const reason = [status, suggested.has(goal.id) && t("AI suggestion", "AI 제안"),
        goal.requires.length && t("Possible conditions · ", "예상 조건 · ") + goal.requires.map(key => t(key, conditions[key])).join(", ")].filter(Boolean).join(" · ");
      const id = row && frameId(row.from);
      groups.set(JSON.stringify([title, reason, id]), { title, reason, id });
    }
  }
  return [...groups.values()];
}

/** 필터와 확대 배율에 관계없이 현재 선택한 실행 전체의 수치와 미완료 근거를 표시한다. */
function CoverageDetails({ run, report, board, open, pairs, combined }: Props) {
  const t = useText();
  const { primary, activity, events, data, visual, relationships } = report;
  const app = !run.discovery?.previewOnly && !run.discovery?.wireframes;
  const { targets, gaps } = captureGaps(run, board, t, report.routes);
  const causes = Object.entries(events.pendingByCause).sort(([, a], [, b]) => b - a);
  const { clicks, rows } = interactionEvidence(run);
  const automatic = clicks.filter(item => item.trigger === "element-click").length;
  const scripted = clicks.filter(item => item.trigger === "scenario-click").length;
  function describe(e: typeof rows[number]): Gap {
    const id = frameId(e.from);
    const frame = board.byId.get(id);
    const cause = e.cause ?? "unknown";
    const status = t(e.status, eventStatusKo[e.status]);
    const reason = e.unconfirmed ? t("No matching click and destination were recorded.", "일치하는 클릭과 도착 상태를 확인할 수 없습니다.") :
      e.reason ? discoveryMessage(t, e.reason) : t(causeLabels[cause] ?? cause, causesKo[cause] ?? cause);
    return { id, title: [frame && frameTitle(t, frame), e.name].filter(Boolean).join(" · "), cause,
      reason: e.outcome ? [e.outcome.heading, e.outcome.url].filter(Boolean).join(" · ") : status + " · " + reason };
  }
  const unresolved = rows.filter(e=>!e.outcome && e.status !== "verified" && e.status !== "unchanged");
  const pending = unresolved.filter(eligibleEvent).map(describe);
  const excluded = unresolved.filter(e=>!eligibleEvent(e)).map(describe);
  const observed = rows.filter(e=>e.outcome).map(describe);
  const unchanged = rows.filter(e=>e.status==="unchanged").map(describe);
  const predictions = sourcePredictions(run, rows, t);
  const failed = new Set(board.frames.filter(frame => !frameReady(frame.state)).map(frame => frame.id));
  const failures = gaps.filter(gap => gap.id && failed.has(gap.id));
  const review = gaps.filter(gap => !gap.id || !failed.has(gap.id));
  const stop = run.exploration?.stopReason;
  const stops = { time: "시간 한도", nodes: "화면 한도", limits: "탐색 한도", interrupted: "실행 중단", exhausted: "대기열 소진" };
  return <div className="coverage-body">
    {stop && <p>{t("Exploration stopped · " + stop, "탐색 종료 · " + stops[stop])}
      {stop === "exhausted" && t(" · Other states may require additional conditions.", " · 추가 조건이 필요한 화면이 남아 있을 수 있습니다.")}</p>}
    <GapList title={t("Screens not ready", "준비에 실패한 화면")} items={failures} select={open} expanded />
    {!!targets.length && <GapList title={combined ? t("Missing in this session", "현재 세션에서 미수집") : t("Missing app targets", "미수집 앱 대상")} items={targets} select={open} expanded />}
    <p>{primary.label === "App targets" ? t("Each planned page, overlay and conditional state counts once. Previews are separate.", "계획한 페이지, 오버레이, 조건별 상태를 각각 한 번씩 집계합니다. 미리보기는 따로 집계합니다.") :
      primary.label === "Screens" ? (report.routes?.total
        ? t("Counts ready entry screens. Missing source routes and unvisited destinations are included once.", "처음 진입한 화면의 준비 상태를 확인합니다. 소스에서 발견한 누락 경로와 미방문 목적지도 한 번씩 포함합니다.")
        : t("Only observed screens and destinations are counted. The full route list is unknown.", "이번 실행에서 확인한 화면과 목적지만 집계했습니다. 전체 경로 수는 확인되지 않았습니다.")) :
      primary.label === "Previews" ? t("Only component previews were requested.", "컴포넌트 미리보기만 요청했습니다.") : t("Wireframes with source elements. The app was not run.", "소스 요소가 있는 와이어프레임을 집계합니다. 앱은 실행하지 않았습니다.")}</p>
    <section aria-label={t("Coverage by type", "항목별 분석 현황")}>
      {combined && <>
        <ProgressRow label={t("Routes across sessions", "세션 합산 경로")} count={combined} />
        {!!combined.remaining.length && <p>{t("Still unverified", "전체 세션에서 미확인")} · {combined.remaining.join(", ")}</p>}
      </>}
      {(!app || run.discovery || primary.total !== report.quality.screens.total) &&
        <ProgressRow label={t(primary.label, primaryKo[primary.label])} count={primary} />}
      {!primary.total && <p>{t("No items to measure.", "집계할 항목이 없습니다.")}</p>}
      {app && <>
        <QualityRows report={report} planned={Boolean(run.discovery)} combined={Boolean(combined)} />
        <ProgressRow label={t("Overlays", "오버레이")} count={report.overlays} />
        <ProgressRow label={t("Conditional states", "조건별 상태")} count={report.states} />
        <ProgressRow label={t("Ready frames", "준비된 프레임")} count={report.frames} />
        {!!report.components.observed && <p>{t(
          `React tree observed on ${report.components.observed} of ${report.components.total} frames. Open Props on a screen to compare the JSX.`,
          `프레임 ${report.components.total}개 중 ${report.components.observed}개에서 React 트리를 확인했습니다. 화면 상세의 자식 Props 탭에서 JSX와 비교할 수 있습니다.`)}</p>}
        {!!report.components.simulated && <p>{t(`Map or GPS simulated on ${report.components.simulated} frames. Live SDK unverified.`,
          `프레임 ${report.components.simulated}개에서 지도나 GPS를 모의 실행했습니다. 실제 SDK 연동은 미검증입니다.`)}</p>}
        <ProgressRow label={t("Scenario steps", "시나리오 단계")} count={report.scenarios} />
      </>}
      {!!report.scroll.total && <ProgressRow label={t("Internal scroll captures", "내부 스크롤 전체 캡처")} count={report.scroll} />}
      {primary.label !== "Previews" && <ProgressRow label={t("Previews", "미리보기")} count={report.preview} />}
      <ProgressRow label={t("Files reviewed", "검토한 파일")} count={report.files} />
      <ProgressRow label={t("Relationships", "연결 관계")} count={relationships} />
      {!app && <ProgressRow label={t("Visible images", "화면 내 이미지")} count={{ done: visual.loaded, total: visual.visible }} />}
      {relationships && relationships.status !== "complete" && <p>{t(`Relationship review is ${relationships.status}.`, relationships.status === "partial" ? "연결 관계를 일부만 검토했습니다." : "연결 관계 검토 대기 중입니다.")}</p>}
      {!!data.emptyOnly && <p>{t(`Only empty data was seen on ${data.emptyOnly} screens.`, `화면 ${data.emptyOnly}개에서는 빈 상태만 확인했습니다.`)}</p>}
      {(visual.visible > 0 || visual.partial > 0) && <p>{t(`${visual.partial} frames with missing images · ${visual.synthetic} synthetic images`, `이미지가 누락된 프레임 ${visual.partial}개 · 합성 이미지 ${visual.synthetic}개`)}</p>}
      {!!report.unvisited && <p>{t(`${report.unvisited} unvisited links`, `방문하지 않은 링크 ${report.unvisited}개`)}</p>}
      {run.discovery?.feedback?.stop === "analysis-failed" && <p>{t("Follow-up analysis failed. See Source discovery.", "후속 분석에 실패했습니다. 소스 탐색에서 원인을 확인하세요.")}</p>}
    </section>
    {!!run.routeInventory?.roleHints?.length && <section>
      <h3>{t("Role conditions in source", "소스의 역할 조건")}</h3>
      <p>{t("These conditions control navigation. Access is checked separately in each capture.",
        "메뉴나 이동을 제어하는 조건입니다. 각 세션에서 실제 접근 결과를 따로 확인합니다.")}</p>
      {run.routeInventory.roleHints.map(({ path, role, file, line }) =>
        <p key={JSON.stringify([path, role, file, line])}><strong>{role}</strong> · {path}<br /><code>{file}:{line}</code></p>)}
    </section>}
    <DataLinks pairs={pairs} open={open} />
    {app && <section aria-label={t("Interaction coverage", "상호작용 검증 현황")}>
      <h3>{t("Interactions", "상호작용")}</h3>
      {!!predictions.length && <>
        <p>{t("Source predictions are grouped by JSX declaration and verification status. A suggested action alone does not verify a transition.",
          "소스에서 추론한 동작을 JSX 선언과 판정별로 묶었습니다. 실행 근거가 없는 제안은 미검증입니다.")}</p>
        <GapList title={t("Source actions and conditions", "소스 동작과 실행 조건")} items={predictions} select={open} />
      </>}
      <GapList title={t("Observed without images", "이미지 없이 도착 확인")} items={observed} select={open} />
      <GapList title={t("No visible change", "화면 변화 없음")} items={unchanged} select={open} />
      <GapList title={t("Excluded actions · unverified", "검증 대상에서 제외한 동작 · 미검증")} items={excluded} select={open} />
      <SourceInteractions run={run} open={open} />
      <p>{t(`Recorded transitions · ${automatic} automatic · ${scripted} scenario steps · ${activity.uniqueJourneys} distinct paths`,
        `전환 기록 · 자동 탐색 ${automatic}건 · 시나리오 ${scripted}건 · 고유 경로 ${activity.uniqueJourneys}개`)}</p>
      {!!scripted && <p>{t("Scenario totals include shared steps. A click reused across scenarios counts once in the event list.",
        "시나리오에는 공통 단계가 포함됩니다. 같은 클릭을 재사용해도 이벤트 목록에서는 한 번만 셉니다.")}</p>}
      {!!activity.totalEvents && <>
        <p>{t(`${activity.totalEvents} event records · ${events.excluded} excluded`,
          `전체 이벤트 기록 ${activity.totalEvents}건 · 집계 제외 ${events.excluded}건`)}</p>
        <p>{t(`${activity.pendingBranches} pending branches · ${activity.safetyBlocked} blocked for safety · ${activity.budgetDeferred} deferred by limits`,
          `미검증 분기 ${activity.pendingBranches}개 · 안전 정책으로 차단 ${activity.safetyBlocked}건 · 탐색 한도로 보류 ${activity.budgetDeferred}건`)}</p>
        {!!causes.length && <p>{t("Pending by cause", "원인별 미검증 건수")} · {causes.map(([cause, n]) => t(n + " " + cause, (causesKo[cause] ?? cause) + " " + n + "건")).join(" · ")}</p>}
        <p>{t("Event verification excludes skipped repeats, unsupported, unsafe and out-of-scope actions.", "검증 대상 이벤트에서는 건너뛴 반복 항목, 미지원 동작, 안전 정책이나 탐색 범위로 제외한 동작을 뺍니다.")}</p>
      </>}
    </section>}
    <GapList title={t("Captures to review", "확인이 필요한 캡처")} items={review} select={open} expanded={!targets.length} />
    <GapList title={t("Event records to review, including repeats", "확인이 필요한 이벤트 기록 · 반복 포함")} items={pending} causes={causes} select={open} />
  </div>;
}

/** 보드 상단에서 집계 단위와 미완료 여부를 확인하고 상세 내역을 연다. */
export function CoveragePanel(props: Props) {
  const t = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  const [visible, setVisible] = useState(false);
  const { primary, partial } = props.report;
  const label = props.combined ? t("This session", "현재 세션") :
    primary.label === "Screens" && props.report.routes?.total ? t("Entry screens", "진입 화면") : t(primary.label, primaryKo[primary.label]);
  const count = primary.total ? label + " " + primary.done + "/" + primary.total :
    t("No " + primary.label.toLowerCase(), label + " 없음");
  const missing = props.report.routes?.missing.length ?? 0;
  const failedEntry = primary.label === "Screens" && props.report.frames.total > 0 && !props.report.frames.done;
  const status = failedEntry ? t("No ready screens", "화면 준비 실패") : partial ? t("Pending", "미완료") : primary.label === "Screens" && (!props.report.routes?.total || !!props.run.goalGraph?.goals.length)
    ? t("Observed only", "관찰 범위") : t("Complete", "완료");
  return <>
    <button type="button" className="coverage-trigger" aria-haspopup="dialog"
      aria-label={t(`Analysis progress · ${count} · ${status}`, "분석 현황")} onClick={() => {
        setVisible(true);
        dialog.current?.showModal();
      }}>
      <strong>{count}</strong>
      <span data-pending={partial}>{missing && !failedEntry ? t(`${missing} uncaptured routes`, `미수집 경로 ${missing}개`) : status}</span>
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none">
        <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
    <dialog className="coverage-panel" ref={dialog} aria-label={t("Analysis progress", "분석 현황")} onClose={() => setVisible(false)}>
      <header>
        <h2>{t("Analysis progress", "분석 현황")}</h2>
        {props.report.percent !== null && <strong>{label} · {props.report.percent}%</strong>}
        <button type="button" aria-label={t("Close progress", "분석 현황 닫기")} onClick={() => dialog.current?.close()}>×</button>
      </header>
      {visible && <CoverageDetails {...props} open={id => {
        dialog.current?.close();
        props.open(id);
      }} />}
    </dialog>
  </>;
}
