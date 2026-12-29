import type { BoardFrame, BoardTarget, BoardTransition, buildBoard } from "./flow-graph.js";
import { isIncomplete } from "./flow-graph.js";

type Board = ReturnType<typeof buildBoard>;
const location = (value?: { file: string; line: number; column?: number }) => value && [value.file, value.line, value.column ?? 0];
function actions(frame: BoardFrame) {
  return new Set((frame.state.elements ?? []).flatMap((element) =>
    element.source && (element.handler || element.callGraph || element.href) ?
      [JSON.stringify([location(element.source), location(element.handler)])] : []));
}
function equalActions(a: BoardFrame, b: BoardFrame, allowEmpty = false) {
  const first = actions(a), next = actions(b);
  return (first.size > 0 || allowEmpty) && first.size === next.size && [...first].every((key) => next.has(key));
}

/** 동일한 라우트의 실제 렌더 컴포넌트 또는 원본 이벤트 구조가 일치할 때만 대표를 정한다.
 * 데이터별 원본 상태와 전환은 보존하고 배치용 주소만 대표 화면으로 정규화한다.
 */
export function groupOverviewFrames(board: Board) {
  const aliases = new Map<string, string>();
  const members = new Map<string, BoardFrame[]>();
  function group(frame: BoardFrame, representative: BoardFrame) {
    aliases.set(frame.id, representative.id);
    const list = members.get(representative.id) ?? [representative];
    if (frame.id !== representative.id) list.push(frame);
    members.set(representative.id, list);
  }
  const initial = board.frames.filter((frame) => frame.isInitial && !frame.previewOnly &&
    frame.screen.routing?.status === "matched" && Object.keys(frame.params ?? {}).length);
  const candidates: BoardFrame[] = [];
  // 준비된 실제 API 캡처를 우선 대표로 선택한다.
  const score = (frame: BoardFrame) => Number(!isIncomplete(frame.state)) * 4 +
    Number(frame.state.network?.responses?.some(({ source }) => source === "test-api"));
  for (const frame of [...initial].sort((a, b) => score(b) - score(a))) {
    const equivalent = candidates.find((other) => other.screen.id === frame.screen.id &&
      other.state.access === frame.state.access && other.state.dataVariant === frame.state.dataVariant &&
      (Boolean(frame.state.overlay && frame.state.overlay.length >= 20) && frame.state.overlay === other.state.overlay ||
        frame.state.overlay === other.state.overlay && equalActions(frame, other, !frame.state.overlay)));
    if (equivalent) group(frame, equivalent);
    else { candidates.push(frame); group(frame, frame); }
  }
  const overlayGroups = new Map<string, BoardFrame>();
  for (const frame of [...board.frames].sort((a, b) => score(b) - score(a))) {
    const parent = aliases.get(frame.rootId);
    if (frame.isInitial || !parent || !frame.state.overlay || frame.state.dataVariant ||
        (members.get(parent)?.length ?? 0) < 2) continue;
    const base = board.byId.get(frame.rootId);
    if (base?.state.overlay === frame.state.overlay) continue;
    const key = JSON.stringify([parent, frame.state.overlay, frame.state.access]);
    const other = overlayGroups.get(key);
    // 같은 인스턴스의 별도 조건부 상태는 합치지 않는다.
    if (other && (frame.state.overlay.length >= 20 || equalActions(frame, other)) && other.rootId !== frame.rootId && !members.get(other.id)?.some((item) => item.rootId === frame.rootId)) group(frame, other);
    else if (!other) { overlayGroups.set(key, frame); group(frame, frame); }
  }
  const canonical = (id: string) => aliases.get(id) ?? id;
  const remap = (edge: BoardTransition): BoardTransition => {
    const from = canonical(edge.from), to = canonical(edge.to);
    const target = board.byId.get(edge.to);
    const dataTitle = target?.isInitial && target.state.heading;
    const label = (members.get(to)?.length ?? 0) > 1 && dataTitle && edge.label.startsWith(dataTitle + " ")
      ? edge.label.slice(dataTitle.length).trim() : edge.label;
    return from === edge.from && to === edge.to && label === edge.label ? edge :
      { ...edge, from, to, label, actualFrom: edge.from, actualTo: edge.to };
  };
  const frames = board.frames.filter(({ id }) => canonical(id) === id).map((frame) => {
    const list = members.get(frame.id);
    if (!frame.isInitial || !list || list.length < 2) return { ...frame, rootId: canonical(frame.rootId),
      path: !frame.isInitial && list && list.length > 1 ? frame.screen.pathname : frame.path };
    // 데이터 제목은 상태 선택에 남기고, 공통 진입 라벨의 데이터별 접두어만 제거한다.
    const labels = board.transitions.filter((edge) => edge.observed && list.some(({ id }) => id === edge.to))
      .map((edge) => {
        const title = board.byId.get(edge.to)?.state.heading;
        return title && edge.label.startsWith(title) ? edge.label.slice(title.length).trim() : "";
      }).filter(Boolean);
    const title = labels.length && labels.every((label) => label === labels[0]) ? labels[0] : frame.title;
    return { ...frame, rootId: canonical(frame.rootId), title, path: frame.screen.pathname };
  });
  const byId = new Map(frames.map((frame) => [frame.id, frame]));
  const targetByNode = new Map<string, BoardTarget>();
  for (const [id, target] of board.targetByNode) {
    const key = canonical(id);
    if (!targetByNode.has(key) || id === key) targetByNode.set(key, target);
  }
  const projected = { ...board, frames, byId, targetByNode,
    plannedNodes: new Map([...board.plannedNodes].map(([id, node]) => [id, canonical(node)])),
    transitions: board.transitions.map(remap).filter(({ from, to }) => from !== to) };
  return { board: projected, canonical, members };
}
