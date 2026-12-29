import { useText } from "./language.js";
import type { Wireframe, WireframeElement } from "@app-storyboard/core/result";

const presentationLabel = { page: "Page", state: "Conditional screen", dialog: "Dialog", popup: "Popup", sheet: "Bottom sheet" };
const presentationKo = { page: "페이지", state: "조건별 화면", dialog: "대화상자", popup: "팝업", sheet: "하단 시트" };
const elementKinds = {
  section: "영역", heading: "제목", text: "텍스트", button: "버튼", link: "링크", input: "입력란", select: "선택 목록", image: "이미지",
  card: "카드", list: "목록", nav: "탐색 메뉴", tab: "탭", overlay: "오버레이", divider: "구분선", component: "컴포넌트",
};
const controlKinds = new Set<WireframeElement["kind"]>(["button", "link", "tab", "input", "select"]);
const statusComponent = /(?:EmptyState|Skeleton|LoadingCard|LoadingOverlay|Spinner|Toast)(?:$|[A-Z])/;
const statusGuard = /^(?:[\w$]+\.)*(?:isLoading|isFetching|isError|isPending|is\w*Error|shouldShow\w*Loading\w*)\b/;

function inlineLabel(element: WireframeElement): string | undefined {
  if (element.kind !== "text" && element.children.length) return;
  const text = [element.label, ...element.children.map(inlineLabel)].filter(Boolean).join(" ");
  return text || undefined;
}

export function wireframeElementName(element: WireframeElement) {
  return element.label ?? element.children.map(inlineLabel).find(Boolean) ?? element.binding ?? element.tag;
}

function navigationLabel(path: string, t: ReturnType<typeof useText>) {
  const segment = path.split(/[?#]/)[0].split("/").filter(Boolean).at(-1);
  if (!segment) return t("Home", "홈");
  return segment.replaceAll("-", " ").replace(/^[a-z]/, (initial) => initial.toUpperCase());
}

/** 탐색 메뉴와 상태 표시는 원본 트리에 남기고 기본 화면에서는 직접 보이는 구조를 그린다. */
function supportingElement(element: WireframeElement) {
  return (element.kind === "component" && statusComponent.test(element.tag)) ||
    Boolean(element.condition && (statusGuard.test(element.condition) ||
      element.floating && /^\(?[\w$.]*(?:isOpen|menuOpen|dropdownOpen)\b/i.test(element.condition) ||
      /\brole\s*=\s*["'](?:listbox|menu|alert|status)["']/.test(element.source.snippet)));
}

function elementLabel(element: WireframeElement, t: ReturnType<typeof useText>, navigation?: string) {
  if (element.kind === "text" || element.kind === "input" || element.kind === "select") return element.label;
  if (!controlKinds.has(element.kind)) return;
  const content = element.children.map(inlineLabel).filter(Boolean).join(" ");
  return content || (navigation ? navigationLabel(navigation, t) : element.label);
}

type PreviewProps = { wireframe: Wireframe; inspect: (element: WireframeElement) => void; path?: string; selected?: string; full?: boolean };

/** JSX 배치와 실제 문구를 그린다. 런타임 문자열은 해당 자리의 크기와 형태만 표현한다. */
export function WireframePreview({ wireframe, inspect, path, selected, full = false }: PreviewProps) {
  const t = useText();
  const footer: WireframeElement[] = [];
  let remaining = full ? 900 : 240;

  function draw(element: WireframeElement, context: { inTabs?: boolean; heading?: boolean; example?: boolean }) {
    const { id, kind, tag, region, layout, columns, children, repeat, binding, events } = element;
    if (supportingElement(element)) return null;
    if (kind === "overlay" && wireframe.presentation === "page") return null;
    if (kind === "nav" && region === "footer" && !context.inTabs) {
      footer.push(element);
      return null;
    }
    if (!context.inTabs && remaining-- <= 0) return null;

    const navigation = context.inTabs ? events.find(({ navigation, path }) => navigation && path)?.path : undefined;
    const label = elementLabel(element, t, navigation);
    const control = controlKinds.has(kind);
    const clickable = !context.example && (events.length > 0 || full && (control || kind === "card" || repeat || binding || kind === "image"));
    const genericIcon = children.length > 0 && children.every(({ kind, children }) => kind === "component" && !children.length);
    const next = { ...context, heading: context.heading || kind === "heading" || element.emphasis };
    const grid = layout === "grid" && columns ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` } : undefined;
    const list = kind === "list" && Boolean(repeat);
    const template = list && children.some(({ kind, children }) => kind === "card" || children.some(({ kind }) => kind === "card"));
    const inspectedName = label ?? ({ card: "Card", heading: "Heading", link: "Link", select: "Selection", text: "Text" } as Record<string, string>)[kind] ??
      kind[0].toUpperCase() + kind.slice(1);
    const buttonLabel = t(`Inspect ${inspectedName}`, `${label ?? elementKinds[kind]} 살펴보기`);

    if (kind === "text" && !children.length && !label && !binding) return null;
    if (kind === "component" && !children.length && !clickable) return null;
    let content = control || kind === "image" ? [] : children.map((child) => draw(child, next));
    if (kind === "text" && !children.length) {
      content = [label ? <span className="wireframe-copy" key="copy">{label}</span> :
        <span className="wireframe-stroke" aria-hidden="true" key="binding" />];
    }
    if (kind === "image") content = [<span className="wireframe-image" aria-hidden="true" key="image" />];
    if (control) {
      const choice = kind === "select" || /\baria-haspopup\s*=/.test(element.source.snippet);
      const check = kind === "input" && /\b(?:checkbox|radio|switch)\b/.test(element.source.snippet);
      const icon = navigation || genericIcon;
      content = [<span key="control" className="wireframe-control" data-icon={Boolean(icon)} data-choice={choice} data-check={check}>
        {icon && <span className="wireframe-icon" aria-hidden="true" />}
        {label ? <span className="wireframe-copy">{label}</span> : !genericIcon && !check && <span className="wireframe-stroke" aria-hidden="true" />}
      </span>];
    }
    return <div key={id} className="wireframe-element" data-kind={navigation ? "tab" : kind} data-tag={tag} data-layout={layout}
      data-current={Boolean(navigation && (path === navigation || navigation !== "/" && path?.startsWith(`${navigation}/`)))}
      data-region={region} data-repeat={list} data-heading={Boolean(context.heading)} data-grow={element.grow} data-pill={element.pill}
      data-selected={!context.example && selected === id} style={grid}>
      {clickable && <button type="button" className="wireframe-select nopan nodrag" aria-label={buttonLabel}
        aria-pressed={selected === id} onClick={(event) => { event.stopPropagation(); inspect(element); }} />}
      {content}
      {template && !context.example && <div className="wireframe-repeat-example" aria-hidden="true">
        {children.map((child) => draw(child, { ...next, example: true }))}
      </div>}
    </div>;
  }

  const body = wireframe.elements.map((element) => draw(element, {}));
  const tabs = footer.map((element) => draw(element, { inTabs: true }));
  const overlay = ["popup", "dialog", "sheet"].includes(wireframe.presentation);
  return <div className="wireframe-surface" data-presentation={wireframe.presentation} data-full={full} aria-label={t(presentationLabel[wireframe.presentation], presentationKo[wireframe.presentation])}>
    {overlay && <div className="wireframe-backdrop" aria-hidden="true" />}
    {wireframe.elements.length ? <div className="wireframe-body">{body}</div> : <span className="wireframe-empty">{t("JSX unavailable", "JSX를 불러올 수 없습니다.")}</span>}
    {tabs.length > 0 && <div className="wireframe-bottom-tabs">{tabs}</div>}
  </div>;
}

export { presentationLabel, presentationKo };
