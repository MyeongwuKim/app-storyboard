import { useEffect, useRef, useState } from "react";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { frameReady } from "@app-storyboard/core/exploration-stats";
import { discoveryMessage } from "./discovery-details.js";
import { frameId } from "./flow-graph.js";
import { variantName } from "./flow-elements.js";
import type { BoardFrame, buildBoard } from "./flow-graph.js";
import { useText } from "./language.js";

const variants = ["populated", "empty", "loading", "error"] as const;
type Variant = typeof variants[number];
export type DataPair = {
  id: string; path: string; title: string; responseOnly?: boolean;
  operation?: string;
  variants: Variant[];
  failures: Partial<Record<Variant, string>>;
} & Partial<Record<Variant, BoardFrame>>;
type Props = { pairs: DataPair[]; open: (id: string) => void };

/** 같은 경로의 다른 조회나 미검증 프레임을 섞지 않고 수집 시점의 검증 결과를 연결한다. */
export function dataPairs(run: AnalysisRun, board: ReturnType<typeof buildBoard>) {
  const pairs = new Map<string, DataPair>();
  const checked = new Set<string>();
  const targets = new Map(run.discovery?.targets.map(target => [target.id, target]));
  for (const check of [...(run.collectionChecks ?? []), ...(run.discovery?.dataProfiles ?? [])]) {
    const { endpoint, variant, status } = check;
    if (variant === "permission") continue;
    const frame = endpoint && board.byId.get(frameId(endpoint));
    const target = "targetId" in check ? targets.get(check.targetId) : undefined;
    const id = "path" in check ? JSON.stringify([check.path, check.operationName]) : check.targetId;
    const path = "path" in check ? check.path : target?.path ?? frame?.path ?? id;
    if (endpoint) checked.add(endpoint.screenId);
    if (target?.endpoint) checked.add(target.endpoint.screenId);
    const pair: DataPair = pairs.get(id) ?? { id, path, title: target?.title || path, failures: {},
      operation: "operationName" in check ? check.operationName : undefined, variants: ["populated", "empty"] };
    // 추가 상태는 캡처에 실패했더라도 검사 대상으로 등록된 경우에만 미검증으로 표시한다.
    if (!pair.variants.includes(variant)) pair.variants = variants.filter(key => pair.variants.includes(key) || key === variant);
    if (frame && !target && (pair.title === path || variant === "populated"))
      pair.title = frame.state.heading || frame.screen.title || path;
    if (frame && status === "verified" && frameReady(frame.state)) pair[variant] = frame;
    else if (check.failure) pair.failures[variant] = check.failure;
    pairs.set(id, pair);
  }

  // 기존 결과에 빈 응답만 있으면 캡처는 열어 주되 화면 검증과 구분한다.
  const emptyFrames = new Map<string, BoardFrame>();
  for (const frame of board.frames) {
    if (!checked.has(frame.screen.id) && !emptyFrames.has(frame.screen.id) && frameReady(frame.state) &&
      (frame.state.dataVariant === "empty" || frame.state.network?.responses?.some(r => r.collection === "empty"))) {
      emptyFrames.set(frame.screen.id, frame);
    }
  }
  for (const screen of run.screens) {
    if (checked.has(screen.id)) continue;
    const states = screen.instances.flatMap(instance => instance.states);
    if (states.some(state => state.dataVariant === "populated" || state.network?.responses?.some(r => r.collection === "populated"))) continue;
    const empty = emptyFrames.get(screen.id);
    if (empty) {
      const id = "response-" + empty.id;
      pairs.set(id, { id, title: empty.state.heading || screen.title, path: empty.path, empty, responseOnly: true,
        failures: {}, variants: ["populated", "empty"] });
    }
  }
  const paths = new Set<string>();
  const repeated = new Set<string>();
  for (const { path } of pairs.values()) {
    if (paths.has(path)) repeated.add(path);
    paths.add(path);
  }
  return [...pairs.values()].map(pair => pair.operation && repeated.has(pair.path) ?
    { ...pair, title: pair.title + " · " + pair.operation } : pair);
}

/** 분석 현황에서 각 상태의 상세 화면으로 바로 이동한다. */
export function DataLinks({ pairs, open }: Props) {
  const t = useText();
  if (!pairs.length) return null;
  return <section>
    <h3>{t("Data comparison", "데이터 비교")}</h3>
    {pairs.map(pair => <div className="data-links" data-expanded={pair.variants.length > 2} key={pair.id}>
      <span title={pair.path}>{pair.title}</span>
      {pair.variants.map(variant => {
        const frame = pair[variant];
        const label = pair.responseOnly && variant === "empty" ? t("Empty response", "빈 응답") : variantName(variant, t);
        return frame ? <button type="button" key={variant} aria-label={pair.title + " · " + label}
          onClick={() => open(frame.id)}>{label}</button> :
          <span key={variant}>{label} · {t("Unverified", "미검증")}</span>;
      })}
    </div>)}
  </section>;
}

/** 같은 조회로 수집한 상태를 나란히 보여 주고 주소로 지정한 비교도 뷰어 안에서만 연다. */
export function DataComparison({ pairs, captureBase, open }: Props & { captureBase: string }) {
  const t = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, select] = useState(() => {
    const params = new URLSearchParams(location.search);
    const operation = params.get("compareOperation");
    return pairs.find(pair => pair.path === params.get("compare") && (!operation || pair.operation === operation));
  });
  const [visible, show] = useState(Boolean(selected));
  const pair = selected ?? pairs[0];
  useEffect(() => {
    if (visible) dialog.current?.showModal();
  }, [visible]);
  function change(next?: DataPair) {
    const url = new URL(location.href);
    if (next) url.searchParams.set("compare", next.path);
    else url.searchParams.delete("compare");
    if (next?.operation && pairs.some(item => item !== next && item.path === next.path))
      url.searchParams.set("compareOperation", next.operation);
    else url.searchParams.delete("compareOperation");
    history.replaceState(history.state, "", url);
    if (next) select(next);
    show(Boolean(next));
  }
  return <>
    <button type="button" className="coverage-trigger compare-trigger" onClick={() => change(pair)}>
      <strong>{t("Compare data", "데이터 비교")}</strong><span>{pairs.length}</span>
    </button>
    <dialog ref={dialog} aria-label={t("Compare data", "데이터 비교")} className="coverage-panel data-comparison" data-count={pair.variants.length}
      onClose={() => change()}>
      {visible && <>
        <header>
          <h2>{t("Compare data", "데이터 비교")}</h2>
          <select value={pair.id} aria-label={t("Screen to compare", "비교할 화면")}
            onChange={event => change(pairs.find(item => item.id === event.currentTarget.value))}>
            {pairs.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
          <button type="button" aria-label={t("Close comparison", "비교 닫기")} onClick={() => dialog.current?.close()}>×</button>
        </header>
        <div className="comparison-grid">
          {pair.variants.map(variant => {
            const frame = pair[variant];
            const label = variantName(variant, t);
            const mocked = frame?.state.network?.responses?.some(r => r.source === "mock" || r.source === "generated-mock");
            return <section key={variant}>
              <h3>{label}</h3>
              {frame ? <button type="button" aria-label={pair.title + " · " + label} onClick={() => {
                dialog.current?.close();
                open(frame.id);
              }}>
                <img src={captureBase + "/" + frame.state.capture.file} alt="" />
                <span>{pair.responseOnly ? t("Empty response only", "빈 응답만 확인") :
                  variant === "loading" ? t("Verified with a pending request", "조회 보류로 검증") :
                  variant === "error" ? t("Verified with an error response", "오류 응답으로 검증") :
                  mocked ? t("Verified with mock data", "테스트 데이터로 검증") : t("Verified", "검증 완료")}</span>
              </button> : <p>{t("Unverified", "미검증")}
                {pair.failures[variant] && <small>{discoveryMessage(t, pair.failures[variant])}</small>}
              </p>}
            </section>;
          })}
        </div>
        <p>{pair.responseOnly ? t("To verify both states, configure collectionVariants and capture again.",
          "두 상태를 검증하려면 collectionVariants에 테스트 응답과 확인할 요소를 지정하고 다시 캡처하세요.") :
          t("Select a capture to inspect the screen.", "캡처를 선택하면 화면 상세가 열립니다.")}</p>
      </>}
    </dialog>
  </>;
}
