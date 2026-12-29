import { useText } from "./language.js";
import { useState } from "react";
import type { Capture, ScreenElement, SourceLocation } from "@app-storyboard/core/result";
import { CallRelations } from "./call-graph.js";
import { hotspotStyle, viewportPosition } from "./capture-hotspots.js";

const diagnostics: Record<string, string> = {
  "No click on this link was verified.": "이 링크를 직접 누른 결과는 확인되지 않았습니다.",
  "The interaction cannot be reached through the active surface.": "현재 화면에 가려진 요소라 클릭할 수 없습니다.",
  "Bounded scrolling changed the data control or revealed additional content.": "스크롤 후 항목이 바뀌거나 새 내용이 표시돼 클릭을 중단했습니다.",
  "The action's starting state could not be reproduced.": "클릭 전 화면 상태를 다시 만들 수 없었습니다.",
  "Element is not instrumented.": "이 요소에는 소스 추적 정보가 없습니다.",
  "Instrumented source could not be verified.": "계측된 원본 소스를 확인하지 못했습니다.",
  "The navigation destination could not be verified.": "이동할 화면을 확인하지 못했습니다.",
  "No supported safe UI action was identified.": "안전하게 자동 실행할 수 있는 동작을 찾지 못했습니다.",
  "The handler is not a confirmed literal React state update.": "핸들러가 고정된 값으로 React 상태만 변경하는지 확인하지 못했습니다.",
  "The input handler could not be proven to change only local UI state.": "입력 핸들러가 화면 상태만 변경하는지 확인하지 못했습니다.",
  "An ancestor interaction cannot be proven safe.": "상위 요소의 동작이 안전한지 확인하지 못했습니다.",
  "An external render dependency cannot be proven safe.": "렌더링에 필요한 외부 코드가 안전한지 확인하지 못했습니다.",
  "A render prop or ancestor event cannot be proven safe.": "렌더링 함수나 상위 요소의 이벤트가 안전한지 확인하지 못했습니다.",
  "The render path contains an unconfirmed side effect.": "렌더링 과정에 검증되지 않은 부수 효과가 있습니다.",
  "The element is not visible in the captured document.": "캡처한 문서에 이 요소가 보이지 않습니다.",
  "A fixed, sticky, or clipped position cannot be mapped to the full page.": "요소의 위치가 고정되거나 잘려 전체 페이지에서 위치를 확인할 수 없습니다.",
  "The action cannot be reached by bounded document scrolling.": "허용한 스크롤 범위 내에서 이 요소에 도달할 수 없습니다.",
  "An inline script cannot be verified.": "인라인 스크립트를 확인할 수 없습니다.",
  "An enclosing interaction cannot be verified.": "상위 요소의 동작을 확인할 수 없습니다.",
  "BrowserRouter basename is ambiguous.": "BrowserRouter의 기본 경로가 모호합니다.",
  "No statically confirmed BrowserRouter declaration.": "소스에서 BrowserRouter 선언을 찾지 못했습니다.",
  "No statically confirmed route matches this pathname.": "소스에서 이 주소에 일치하는 경로를 찾지 못했습니다.",
  "BrowserRouter declarations could not be matched safely.": "BrowserRouter 선언에서 경로를 확정하지 못했습니다.",
  "Image origin approval required.": "이미지 출처 승인이 필요합니다.",
  "The origin or resource is outside the capture policy.": "캡처 정책에서 허용하지 않는 출처 또는 리소스입니다.",
  "The request has no matching test read rule.": "요청에 맞는 테스트 조회 규칙이 없습니다.",
  "The method is not an allowed read.": "조회에 허용되지 않은 요청 방식입니다.",
  "The test read could not be completed.": "테스트 조회를 완료하지 못했습니다.",
  "Data requests are blocked during an action replay.": "동작을 재생하는 동안에는 데이터 요청이 차단됩니다.",
  "No generated HTTP fixture matches the request parameters.": "요청 매개변수에 맞는 테스트 데이터가 없습니다.",
  "The follow-up has no matching mock read.": "후속 요청에 맞는 모의 응답이 없습니다.",
  "Redirects are blocked during capture.": "캡처 중에는 리디렉션이 차단됩니다.",
  "A loading indicator is visible.": "로딩 표시가 남아 있습니다.",
  "No screen content is visible outside navigation or page chrome.": "내비게이션과 공통 영역 외에는 화면 내용이 보이지 않습니다.",
  "The click did not produce a distinct screen state.": "클릭 후 화면 상태가 바뀌지 않았습니다.",
  "DOM and layout did not settle before the configured wait expired.": "대기 시간 안에 DOM과 레이아웃이 안정되지 않았습니다.",
  "No safe source-backed replay was available.": "소스에서 안전하게 재생할 수 있는 동작을 확인하지 못했습니다.",
  "A representative of this source event and data state is already queued.": "같은 소스 이벤트와 데이터 상태를 대표하는 동작이 이미 대기 중입니다.",
  "A representative was already attempted.": "같은 유형의 대표 동작을 이미 시도했습니다.",
  "The source screen was not ready.": "출발 화면이 준비되지 않았습니다.",
  "The destination was already captured.": "목적지 화면을 이미 캡처했습니다.",
  "The action leads outside the requested root scope.": "요청한 루트 범위를 벗어나는 동작입니다.",
  "No distinct state was observed.": "다른 상태로 바뀌지 않았습니다.",
  "The linked destination was not verified in this run.": "이번 실행에서 연결된 목적지를 확인하지 못했습니다.",
  "No capture was saved for this destination.": "이 목적지에 저장된 캡처가 없습니다.",
  "A test authentication session is required.": "로그인한 테스트 세션이 필요합니다.",
  "No executable entry with a verification condition was found.": "검증 조건이 있는 진입 경로를 찾지 못했습니다.",
  "The planned screen has not been verified.": "계획에 포함된 화면을 아직 검증하지 못했습니다.",
  "No image source was specified.": "이미지 원본이 지정되지 않았습니다.",
  "Image did not decode to pixels.": "이미지를 디코딩하지 못했습니다.",
  "Visible image did not finish before the visual deadline.": "대기 시간 안에 화면의 이미지가 로드되지 않았습니다.",
  "Visible image resource has no successful load record.": "화면에 보이는 이미지의 로드 성공 기록이 없습니다.",
  "Image origin or redirect not approved.": "이미지 출처나 리디렉션이 승인되지 않았습니다.",
  "Image redirect leaves its approved origin.": "이미지 리디렉션이 승인된 출처를 벗어납니다.",
  "Image host resolved to a non-public address.": "이미지 호스트가 공개 주소가 아닙니다.",
  "Image address could not be resolved before the deadline.": "대기 시간 안에 이미지 주소를 확인하지 못했습니다.",
  "Image request deadline expired.": "이미지 요청 시간이 초과됐습니다.",
  "Image deadline expired.": "이미지 로드 시간이 초과됐습니다.",
  "Unsupported image Content-Type or size.": "지원하지 않는 이미지 형식 또는 크기입니다.",
  "Image exceeds the byte limit.": "이미지 용량이 한도를 초과했습니다.",
  "The response does not contain a supported image.": "응답에 지원되는 이미지가 없습니다.",
  "Image response interrupted.": "이미지 응답이 중단됐습니다.",
  "Image connection failed.": "이미지 서버에 연결하지 못했습니다.",
  "Image redirect limit reached.": "이미지 리디렉션 한도에 도달했습니다.",
  "The app displayed a role restriction.": "현재 계정의 권한으로 볼 수 없는 화면입니다.",
};

/** 저장된 진단 중 도구가 직접 생성한 문구만 번역하고 사용자 앱의 오류와 소스는 유지한다. */
export function detailMessage(t: ReturnType<typeof useText>, message: string) {
  if (Object.hasOwn(diagnostics, message)) return t(message, diagnostics[message]);
  const reason = message.replaceAll("Element is not visible: ", "보이지 않는 요소 · ")
    .replaceAll("Screen content is not visible: ", "화면 본문이 보이지 않습니다 · ")
    .replaceAll("Loading element is still visible: ", "사라지지 않은 요소 · ")
    .replaceAll("Text is not visible: ", "보이지 않는 문구 · ")
    .replaceAll("The collection is behind a login gate.", "목록을 보려면 로그인이 필요합니다.")
    .replaceAll("The configured mock did not match the expected collection state (empty).", "테스트 응답에서 빈 목록을 확인하지 못했습니다.")
    .replaceAll("The configured mock did not match the expected collection state (populated).", "테스트 응답에서 목록 항목을 확인하지 못했습니다.");
  if (reason !== message) return t(message, reason);
  const status = /^Image server returned HTTP (\d+)\.$/.exec(message);
  return status ? t(message, `이미지 서버가 HTTP ${status[1]} 응답을 반환했습니다.`) : message;
}

function CodeExcerpt({ heading, location }: { heading: string; location?: SourceLocation }) {
  const t = useText();
  if (!location) return <p>{heading}: {t("Unconfirmed", "미확인")}</p>;
  return (
    <section aria-label={heading}>
      <h4>{heading}</h4>
      <p className="capture-url">{location.file}:{location.line}</p>
      <pre>{location.snippet}</pre>
    </section>
  );
}

/** 캡처의 클릭 영역과 요소 목록을 동기화한다. 로직을 열기 전에는 소스를 표시하지 않는다. */
export function CaptureInspector({ capture: viewport, fullCapture, initialFull, captureBase, title, elements, canFollow, follow, mode, setMode, onInspect, focusedId }: {
  capture: Capture;
  fullCapture?: Capture;
  initialFull?: boolean;
  captureBase: string;
  title: string;
  elements: ScreenElement[];
  canFollow: (element: ScreenElement) => boolean;
  follow: (element: ScreenElement) => void;
  mode: "view" | "inspect" | "flow";
  setMode: (mode: "view" | "inspect" | "flow") => void;
  onInspect?: (element: ScreenElement) => void;
  focusedId?: string;
}) {
  const t = useText();
  const [localId, setSelectedId] = useState<string>();
  const selectedId = onInspect ? focusedId : localId;
  const [zoom, setZoom] = useState(100);
  const [full, setFull] = useState(Boolean(fullCapture && initialFull));
  const [showLogic, setShowLogic] = useState(false);
  const capture = full && fullCapture ? fullCapture : viewport;
  const selected = elements.find((element) => element.id === selectedId);
  const enabled = (element: ScreenElement) => mode === "flow" ? canFollow(element) : mode === "inspect" || Boolean(onInspect);
  const activate = (element: ScreenElement) => {
    if (mode === "flow") follow(element);
    else {
      setSelectedId(element.id);
      onInspect?.(element);
    }
  };
  return (
    <>
      {(!!elements.length || fullCapture) && (
        <div className="capture-tools">
          {fullCapture && <>
            <button type="button" aria-pressed={!full} onClick={() => setFull(false)}>{t("Viewport", "현재 화면")}</button>
            <button type="button" aria-pressed={full} onClick={() => setFull(true)}>{t("Full page", "전체 페이지")}</button>
          </>}
          <button type="button" aria-pressed={mode === "inspect"} onClick={() => setMode(mode === "inspect" ? "view" : "inspect")}>{t("Elements", "요소")}</button>
          <button type="button" aria-pressed={mode === "flow"} onClick={() => setMode(mode === "flow" ? "view" : "flow")}>{t("Flow", "화면 이동")}</button>
          <label>{t("Zoom", "확대")} <input type="range" min="100" max="200" step="25" value={zoom} onChange={(event) => setZoom(Number(event.target.value))} /></label>
          {fullCapture && <a href={`${captureBase}/${capture.file}`} target="_blank" rel="noopener noreferrer">
            {t("Open PNG", "원본 보기")} ↗
          </a>}
        </div>
      )}
      <div key={capture.file} className="image-scroll" tabIndex={fullCapture ? 0 : undefined}
        role={fullCapture ? "region" : undefined} aria-label={fullCapture ? t("Scrollable capture", "스크롤 가능한 캡처") : undefined}>
        <div className="capture-image" style={{ width: zoom + "%" }}>
          <img src={`${captureBase}/${capture.file}`} width={capture.width} height={capture.height} alt={t("Full capture of " + title, title + " 전체 캡처")} />
          {elements.map((element) => {
            const position = full ? element.fullBounds : viewportPosition(element);
            const style = enabled(element) && hotspotStyle(capture, position);
            if (!style) return null;
            return (
              <button type="button" key={element.id} className="capture-hotspot" aria-label={t("Select on image: " + element.name, "이미지에서 선택 · " + element.name)}
                aria-pressed={selectedId === element.id}
                style={style}
                onClick={() => activate(element)} />
            );
          })}
        </div>
      </div>
    {mode !== "view" && !!elements.length && <section className="element-details" aria-label={t("Screen elements", "화면 요소")}>
      <h3>{t("Screen elements", "화면 요소")}</h3>
      <ul className="instance-list">
        {elements.map((element) => (
          <li key={element.id}>
            <button type="button" disabled={!enabled(element)} aria-pressed={selectedId === element.id} onClick={() => activate(element)}>{element.name}</button>
          </li>
        ))}
      </ul>
      {selected && mode === "inspect" && <>
        <button type="button" className="logic-toggle" aria-expanded={showLogic} onClick={() => setShowLogic(!showLogic)}>
          {t("Show logic", "로직 보기")}
        </button>
        {showLogic && <section className="logic-panel" aria-label={t("Source logic", "소스 로직")}>
          {selected.reason && <p>{detailMessage(t, selected.reason)}</p>}
          {selected.skip && <p>{detailMessage(t, selected.skip)}</p>}
          {full && selected.fullPositionReason && <p>{detailMessage(t, selected.fullPositionReason)}</p>}
          <CodeExcerpt heading={t("Event handler", "이벤트 핸들러")} location={selected.handler} />
          {selected.callGraph && <CallRelations graph={selected.callGraph} />}
          <CodeExcerpt heading="JSX" location={selected.source} />
        </section>}
      </>}
    </section>}
    </>
  );
}
