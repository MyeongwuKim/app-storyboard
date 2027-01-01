// PR #5에서 동결한 TodoMVC 경로 전용 관측기. 제품 분석과 점수 산식에서는 사용하지 않는다.
import { isDeepStrictEqual } from "node:util";

// 원본과 보드에서 같은 반복 컨테이너를 센다. 편집 중에는 표시용 자식이 모두 사라진다.
export function observeRows(root) {
  const visible = el => !!el && el.getClientRects().length > 0 && el.offsetWidth > 0 &&
    el.offsetHeight > 0 && getComputedStyle(el).visibility === "visible" &&
    el.checkVisibility({ opacityProperty: true });
  return [...root.querySelectorAll("section > ul > li")].map(row => {
    const labels = row.querySelectorAll("label");
    const boxes = row.querySelectorAll('input[type="checkbox"]');
    const editors = row.querySelectorAll('input[type="text"]');
    const editor = editors[0];
    return {
      visible: visible(row),
      labels: [...labels].map(label => ({ text: label.textContent, visible: visible(label) })),
      checked: [...boxes].map(box => box.checked),
      editors: editors.length,
      ...(editor && {
        value: editor.value,
        editable: !editor.matches(":disabled, [readonly]"),
        editorVisible: visible(editor),
        focused: editor === document.activeElement,
      }),
    };
  });
}

// 실제 원본도 이전 정답과 먼저 대조한다. 원본과 보드에서 같은 결함이 나도 성공으로 세지 않는다.
export function matchesRows(expected, observed, names = new Map()) {
  if (observed.length !== expected.rows.length) return false;
  const alias = text => names.get(text) ?? text;
  return expected.rows.every(([text, classes], index) => {
    const editing = classes.split(/\s+/).includes("editing");
    const target = editing
      ? { visible: true, labels: [], checked: [], editors: 1, value: alias(expected.edit),
          editable: true, editorVisible: true, focused: true }
      : { visible: true, labels: [{ text: alias(text), visible: true }],
          checked: [classes.split(/\s+/).includes("completed")], editors: 0 };
    return isDeepStrictEqual(observed[index], target);
  });
}
