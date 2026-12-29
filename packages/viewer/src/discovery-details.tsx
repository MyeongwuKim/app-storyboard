import { useText } from "./language.js";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { appTargets } from "@app-storyboard/core/exploration-stats";
import { detailMessage } from "./element-details.js";
import { frameId } from "./flow-graph.js";

export const variants: Record<string, string> = { empty: "빈 상태", populated: "데이터 있음", loading: "로딩 중", error: "데이터 오류", permission: "권한 상태" };
const reasons: Record<string, string> = {
  "Test preview. Open it explicitly to capture it.": "테스트 미리보기입니다. 직접 열어 캡처하세요.",
  "The populated screen has not been verified.": "데이터가 있는 화면을 아직 확인하지 못했습니다.",
  "The populated fixture rendered an empty collection.": "데이터를 제공했지만 빈 목록이 표시됐습니다.",
  "The data variant did not render at its planned URL.": "계획한 URL에서 해당 데이터 상태가 나타나지 않았습니다.",
  "The scenario entry screen was incomplete.": "시나리오 시작 화면이 완전히 로드되지 않았습니다.",
  "The screen was unavailable or the capture budget was exhausted.": "화면을 열지 못했거나 캡처 한도에 도달했습니다.",
  "Capture budget reached.": "캡처 한도에 도달했습니다.",
  "The requested screen did not render at its planned URL.": "계획한 URL에 요청한 화면이 표시되지 않았습니다.",
  "Awaiting a verified capture.": "검증된 캡처를 기다리는 중입니다.",
  "Runtime feedback found no new executable entry, replay or data change.": "실행 결과를 검토했지만 새 진입 경로나 재생할 동작, 데이터 변경을 찾지 못했습니다.",
  "The destination frame could not be saved within the capture budget.": "캡처 한도 안에 목적지 화면을 저장하지 못했습니다.",
  "The scenario opened a route outside this tab run.": "시나리오가 현재 탭의 탐색 범위를 벗어났습니다.",
  "The action leads outside the requested root scope.": "선택한 루트의 탐색 범위를 벗어나는 동작입니다.",
  "The action opened a route outside the requested scope.": "선택한 탐색 범위를 벗어난 경로가 열렸습니다.",
  "The action left its verified screen.": "검증한 화면을 벗어났습니다.",
  "The follow-up did not complete.": "후속 동작이 완료되지 않았습니다.",
  "The replay is missing a verified destination condition.": "도착 화면을 확인할 수 있는 재생 조건이 없습니다.",
  "The replay starts on a test preview.": "재생 경로가 테스트 미리보기에서 시작됩니다.",
  "The app replay did not start.": "앱 재생을 시작하지 못했습니다.",
  "App replay was not requested.": "앱 재생이 요청되지 않았습니다.",
  "The restored test session reached a login gate.": "복원한 테스트 세션으로 로그인 화면에 도달했습니다.",
  "The guest capture shows the application's login gate.": "비로그인 캡처에 로그인 화면이 표시됩니다.",
  "The app displayed a role restriction.": "현재 계정의 권한으로 볼 수 없는 화면입니다.",
};

/** 계획과 실행 결과에서 공통으로 쓰는 진단만 번역하고 소스 경로나 앱의 오류 문구는 보존한다. */
export function discoveryMessage(t: ReturnType<typeof useText>, message: string) {
  if (Object.hasOwn(reasons, message)) return t(message, reasons[message]);
  if (message === "No screen content is visible outside navigation or page chrome.")
    return t(message, "탐색 메뉴와 공통 영역 외에 화면 본문이 표시되지 않았습니다.");
  const resource = /^(script|stylesheet) (.+): no response\.$/.exec(message);
  if (resource) return t(message, resource[2] + " 응답 없음");
  const mutation = ": GraphQL mutations and subscriptions are blocked.";
  if (message.endsWith(mutation)) return t(message, message.slice(0, -mutation.length) + " 변경 및 구독 요청 차단");
  const changed = /^(.+) · (empty|populated|loading|error|permission): source read contract changed\. Regenerate the fixture\.$/.exec(message);
  if (changed) return t(message, changed[1] + " · " + variants[changed[2]] + " 조회 규칙이 바뀌었습니다. 테스트 데이터를 다시 생성하세요.");
  return detailMessage(t, message);
}

function failureCategory(t: ReturnType<typeof useText>, reason?: string) {
  if (!reason) return t("Needs verification", "검증 필요");
  if (/test preview/i.test(reason)) return t("Test preview", "테스트 미리보기");
  if (/authentication session|login gate/i.test(reason)) return t("Authentication", "인증");
  if (/entry screen was incomplete/i.test(reason)) return t("Entry screen incomplete", "시작 화면 미완료");
  if (/no executable entry|not been verified/i.test(reason)) return t("Scenario or entry missing", "시나리오 또는 진입 경로 누락");
  if (/locator\.|supported control|unknown attribute/i.test(reason)) return t("Selector or action mismatch", "선택자 또는 동작 불일치");
  if (/failed to fetch|required .*read|HTTP \d{3}|api|sdk/i.test(reason)) return t("Data or SDK unavailable", "데이터 또는 SDK 사용 불가");
  return t("Readiness condition unmet", "준비 조건 미충족");
}

/** 소스 검토 범위와 계획 후보를 보여준다. 관찰된 프레임이 있으면 해당 상세로 이동한다. */
export function DiscoveryDetails({ discovery, open }: { discovery: NonNullable<AnalysisRun["discovery"]>; open: (id: string) => void }) {
  const t = useText();
  const states = { captured: t("Captured", "캡처 완료"), incomplete: t("Incomplete", "미완료"), blocked: t("Blocked", "차단"), unattempted: t("Not attempted", "미시도") };
  const kinds = { route: t("Page", "페이지"), overlay: t("Overlay", "오버레이"), state: t("Conditional state", "조건별 상태"), component: t("Component", "컴포넌트") };
  const transitionsKo = { unplanned: "계획 없음", planned: "계획됨", blocked: "차단", failed: "실패", verified: "검증 완료" };
  const { analyzed, unanalyzed, excluded } = discovery.inventory;
  const coverage = unanalyzed ? t("Partial source review", "소스 일부 검토") : analyzed ?
    t("Source review complete", "소스 검토 완료") : t("No eligible files reviewed", "검토한 대상 파일 없음");
  const relationships = discovery.structure?.relationshipAnalysis;
  const summary = <>
    <li><strong>{coverage}</strong>
      <p>{t(`${analyzed} files analyzed · ${unanalyzed} unanalyzed · ${excluded} excluded`,
        `분석 완료 ${analyzed}개 · 미분석 ${unanalyzed}개 · 제외 ${excluded}개`)}</p>
    </li>
    {relationships && <li><strong>{t("Feature relationships", "기능 간 관계")} · {t(relationships.status,
      { complete: "완료", partial: "일부 완료", pending: "대기 중" }[relationships.status])}</strong>
      <p>{t(`${relationships.reviewed.length} entries reviewed · ${relationships.pending.length} pending`,
        `진입점 ${relationships.reviewed.length}개 검토 · ${relationships.pending.length}개 대기 중`)}</p></li>}
  </>;
  if (discovery.wireframes) return <details className="run-diagnostics" aria-label={t("Source discovery", "소스 탐색")}>
    <summary>{t("Source discovery", "소스 탐색")}</summary>
    <ul>{summary}
      <li>{t("", "JSX가 있는 화면 ")}{discovery.wireframes.filter(({ elements }) => elements.length).length}{t(" screens with JSX", "개")}</li>
      {discovery.diagnostics.map((message, index) => <li key={index}>{discoveryMessage(t, message)}</li>)}
    </ul>
  </details>;
  const transitions = discovery.structure?.transitions.filter(({ surface, execution }) => surface === "screen" && execution) ?? [];
  const targets = appTargets(discovery);
  const captured = targets.filter((item) => item.status === "captured").length;
  const missing = targets.filter(({ status }) => status !== "captured");
  const classification = Object.entries(kinds).filter(([key]) => key !== "component").map(([kind, label]) => `${label} ${missing.filter((item) => item.kind === kind).length}`);
  const failures = new Map<string, number>();
  for (const target of missing) {
    const category = failureCategory(t, target.reason);
    failures.set(category, (failures.get(category) ?? 0) + 1);
  }
  return <details className="run-diagnostics" aria-label={t("Source discovery", "소스 탐색")}>
    <summary>{t("Source discovery", "소스 탐색")}</summary>
    <ul>
      {summary}
      {transitions.map(({ id, label, execution }) => <li key={id}>
        <strong>{label} · {execution && t(execution.status, transitionsKo[execution.status])}</strong>
        {execution?.reason && <p>{discoveryMessage(t, execution.reason)}</p>}
      </li>)}
      {!discovery.previewOnly && targets.length > 0 && <>
      <li><strong>{t(`${captured} of ${targets.length} discovered targets captured`, `발견한 대상 ${targets.length}개 중 ${captured}개 캡처 완료`)}</strong></li>
      <li><strong>{t("Unverified targets", "미검증 대상")}</strong><p>{classification.join(" · ")}</p></li>
      <li><strong>{t("Capture gaps", "미수집 원인")}</strong><p>{[...failures].sort((a, b) => b[1] - a[1]).map(([name, count]) => `${name} ${count}`).join(" · ")}</p></li>
      </>}
      {discovery.diagnostics.map((message, index) => <li key={index}>{discoveryMessage(t, message)}</li>)}
      {discovery.targets.map((target) => {
        const structure = discovery.structure?.screens[target.id];
        return <li key={target.id}>
        <details className="source-target">
          <summary><strong>{target.title}</strong> · {kinds[target.kind]} · {states[target.status]}</summary>
          {structure?.preview && <p>{t("Test preview", "테스트 미리보기")}</p>}
          {structure?.duplicateOf && <p>{t(`Same screen as ${structure.duplicateOf}`, `${structure.duplicateOf}와 동일한 화면`)}</p>}
          {target.reason && <p>{discoveryMessage(t, target.reason)}</p>}
          {target.group && <p>{target.group}</p>}
          {target.preconditions.map((condition, index) => <p key={index}>{condition}</p>)}
          {target.evidence.map(({ file, line, quote }, index) => <p key={index}><code>{file}:{line}</code> · {quote}</p>)}
          {target.endpoint && <button type="button" onClick={() => open(frameId(target.endpoint!))}>{t("Open capture", "캡처 열기")}</button>}
          {!target.endpoint && target.kind !== "component" && !structure?.duplicateOf && <button type="button" onClick={() => open("discovery:" + target.id)}>{t("Open source candidate", "소스에서 찾은 화면 열기")}</button>}
        </details>
      </li>;
      })}
    </ul>
  </details>;
}
