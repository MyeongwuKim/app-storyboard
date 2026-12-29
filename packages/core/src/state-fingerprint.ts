import { createHash } from "node:crypto";
import type { Page } from "playwright";
import { withActiveSurface } from "./active-surface.js";

/** 활성 화면의 구조, 텍스트와 조작 가능 여부를 비교한다. 스크롤, 포커스와 로딩 노드는 제외한다. */
export async function stateFingerprint(page: Page) {
  const content = await withActiveSurface(page, surface => surface.evaluate(scope => {
    const result: string[][] = [];
    const transient = '[aria-busy="true"],[role=status],[role=progressbar],progress,script,style';
    // 같은 JSX 위치의 아이콘 버튼도 접근성 이름과 계측된 조상 순서가 달라지면 다른 출발 상태다.
    const attributes = ["role", "aria-selected", "aria-checked", "aria-pressed", "aria-expanded", "aria-current",
      "aria-label", "title", "data-state", "data-app-storyboard-source"];
    const groups = new Map<Element, { row: string[]; palette: string }[]>();
    for (const element of document.body.querySelectorAll("*")) {
      if (element.closest(transient) || !scope.visible(element)) continue;
      // 안내 문구와 타이머는 제외하되, 추천 카드가 교체되면 새 제목을 상태에 반영한다.
      const disabled = element.matches(":disabled, [aria-disabled=true i]");
      if (element.closest("[aria-live]") && (!element.closest("h1,h2,h3,h4,h5,h6,[role=heading]") ||
          element.closest("[role=alert],[role=timer],[role=log]"))) {
        // 진행 문구를 직접 알리는 버튼도 사용 가능 여부가 바뀌면 구분한다.
        if (element.matches("button,[role=button]")) result.push(["live-button", String(disabled)]);
        continue;
      }
      const text = [...element.childNodes].filter((child) => child.nodeType === Node.TEXT_NODE)
        .map((child) => child.textContent).join(" ").replace(/\s+/g, " ").trim();
      const row = [element.localName, text, String(element.hasAttribute("open")), ...attributes.map((name) => element.getAttribute(name) ?? ""),
        element instanceof HTMLInputElement ? String(element.checked) : ""];
      // 입력값은 읽지 않는다. fieldset에서 상속된 비활성 상태도 실제 컨트롤에 반영한다.
      if (disabled) row.push("disabled");
      result.push(row);
      if (!element.parentElement || !element.matches("button,[role=tab],[role=option]")) continue;
      // 시간 선택처럼 문구가 고정된 버튼은 형제 사이의 강조 스타일로만 선택을 나타내기도 한다.
      // 단일 배경색이나 애니메이션 변화는 무시하고 테두리와 배경이 함께 지정된 그룹만 비교한다.
      const classes = [...element.classList];
      const marks = classes.filter(name => /^(?:is-|.*--)?(?:active|selected|checked)$/.test(name));
      if (marks.length) row.push(...marks.sort());
      const border = classes.find(name => /^border-[a-z]+-\d{2,3}$/.test(name));
      if (!border || !classes.some(name => /^bg-(?:white|black|transparent|[a-z]+-\d{2,3})$/.test(name))) continue;
      const group = groups.get(element.parentElement) ?? [];
      group.push({ row, palette: border });
      groups.set(element.parentElement, group);
    }
    for (const group of groups.values()) {
      if (new Set(group.map(item => item.palette)).size < 2) continue;
      for (const { row, palette } of group) row.push(palette);
    }
    return JSON.stringify(result);
  }));
  return createHash("sha256").update(content).digest("hex");
}
