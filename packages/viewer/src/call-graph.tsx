import { useText } from "./language.js";
import type { CallGraph } from "@app-storyboard/core/result";

const boundaryReasons: Record<string, string> = {
  "External implementation.": "프로젝트 외부에서 구현된 함수입니다.",
  "Unresolved call target.": "호출 대상을 확인하지 못했습니다.",
  "Unresolved Zustand selector or action.": "Zustand 선택자 또는 액션을 확인하지 못했습니다.",
  "React Router query state.": "React Router의 쿼리 상태입니다.",
  "React Router navigation boundary.": "React Router로 화면 이동을 요청합니다.",
  "Cancels a timer in the current browser context.": "현재 브라우저 컨텍스트에서 타이머를 취소합니다.",
  "Creates or processes local browser data without a network request.": "네트워크 요청 없이 브라우저에서 데이터를 만들거나 처리합니다.",
  "Native WebView implementation is outside the project.": "네이티브 WebView 구현은 프로젝트 외부에 있습니다.",
  "HTTP request boundary.": "HTTP 요청이 시작되는 지점입니다.",
};

/** 정적 호출의 방향, 호출부, 함수 원본과 경계를 함께 표시한다. */
export function CallRelations({ graph }: { graph: CallGraph }) {
  const t = useText();
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const entry = nodes.get(graph.entryId);
  const kinds = { function: "함수", boundary: "분석 경계", hook: "훅", "store-action": "스토어 액션", "state-update": "상태 변경",
    router: "라우터", api: "API", bridge: "브리지" };
  return (
    <section aria-label={t("Static call graph", "정적 호출 그래프")}>
      <h4>{t("Static call graph", "정적 호출 그래프")}</h4>
      {entry?.source ? <details>
        <summary>{entry.name}</summary>
        <p>{entry.source.file}:{entry.source.line}:{entry.source.column}</p>
        <pre>{entry.source.snippet}</pre>
      </details> : <p>{entry?.name}</p>}
      <ul className="call-relations">
        {graph.edges.map(({ from, to, location, relation }, index) => {
          const target = nodes.get(to);
          return (
            <li key={index}>
              <details>
                <summary>{nodes.get(from)?.name} → {target?.name}</summary>
                <p>{relation === "returns-handler" ? t("Returns handler · Hook", "핸들러 반환 · 훅") :
                  relation === "prop-callback" ? t("Parent callback", "상위 컴포넌트 콜백") : target && t(target.kind, kinds[target.kind])}</p>
                <p>{t("Call site", "호출 위치")} · {location.file}:{location.line}:{location.column}</p>
                <pre>{location.snippet}</pre>
                {target?.source && <><p>{target.source.file}:{target.source.line}:{target.source.column}</p><pre>{target.source.snippet}</pre></>}
                {target?.reason && <p>{Object.hasOwn(boundaryReasons, target.reason) ? t(target.reason, boundaryReasons[target.reason]) : target.reason}</p>}
              </details>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
