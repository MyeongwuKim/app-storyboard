import { arrangeGroup, stackGroups } from "./board-layout.js";
import { boardNodeHeight, frameWidth, isIncomplete, isReturn } from "./flow-graph.js";
import type { BoardCandidate, BoardFrame, BoardTransition, buildBoard } from "./flow-graph.js";
import type { ScreenStateItem } from "./overview.js";

type Board = ReturnType<typeof buildBoard>;
export type PageMode = "structure" | "flow" | "detail";

/** 수집기가 부여한 화면 ID로만 묶는다. 쿼리·인스턴스·오버레이는 각각의 프레임과 동작을 유지한다. */
export function pageGroups(board: Board) {
  const groups = new Map<string, BoardFrame[]>();
  for (const frame of board.frames) {
    const group = groups.get(frame.screen.id) ?? [];
    group.push(frame);
    groups.set(frame.screen.id, group);
  }
  const rootOf = new Map<string, string>();
  const children = new Map<string, ScreenStateItem[]>();
  for (const group of groups.values()) {
    const root = group.find(f => f.isInitial && !isIncomplete(f.state)) ?? group[0];
    const states: ScreenStateItem[] = [];
    for (const frame of group) {
      rootOf.set(frame.id, root.id);
      if (frame.id === root.id) continue;
      states.push({
        id: frame.id, title: frame.title + (frame.path !== root.path ? " · " + frame.path : ""),
        kind: frame.state.overlay ? "overlay" : frame.isInitial ? "instance" : "state",
        status: isIncomplete(frame.state) ? "incomplete" : "ready",
      });
    }
    children.set(root.id, states);
  }
  return { rootOf, children };
}

/** 화면별 대표선은 실제 클릭 순서로 선택하고, 같은 두 그룹 사이의 다른 동작은 선택 목록에 보존한다. */
export function layoutPages(board: Board, pages: ReturnType<typeof pageGroups>, mode: "structure" | "flow",
  expanded: ReadonlySet<string>, supporting: boolean, direct: boolean, focus?: string, missing: BoardCandidate[] = []) {
  const representative = (id: string) => {
    const root = pages.rootOf.get(id);
    return root && !expanded.has(root) ? root : id;
  };
  const frames = board.frames.filter(f => representative(f.id) === f.id);
  const candidates = mode === "structure" ? [...board.candidates, ...missing] : [];
  const visible = new Set([...frames, ...candidates].map(item => item.id));
  const links = new Map<string, BoardTransition>();
  for (const edge of board.transitions) {
    if (edge.role === "hierarchy" || !edge.observed && !edge.inferred && !direct) continue;
    const from = representative(edge.from), to = representative(edge.to);
    if (from === to || !visible.has(from) || !visible.has(to)) continue;
    if (focus && from !== focus && to !== focus) continue;
    if (mode === "structure" && !focus && pages.rootOf.get(edge.from) !== pages.rootOf.get(edge.to)) continue;
    const type = edge.observed ? isReturn(edge) ? "return" : "observed" : edge.inferred ? "inferred" : "url";
    const key = JSON.stringify([from, to, type]);
    const link = links.get(key);
    if (link) link.actions!.push(edge);
    else links.set(key, { ...edge, from, to, actions: [edge], actualFrom: edge.actualFrom ?? edge.from, actualTo: edge.actualTo ?? edge.to });
  }
  // 화면이 접힌 경우에도 첫 진입만 배치에 사용한다. 복귀와 우회 동작은 집중 보기에서 다시 표시한다.
  const ordered = [...links.values()].sort((a,b) => Number(b.observed) - Number(a.observed) || Number(isReturn(a)) - Number(isReturn(b)));
  const reached = new Set([frames[0]?.id]);
  const connections = ordered.filter(link => {
    const first = !reached.has(link.to) && !isReturn(link);
    if (first) reached.add(link.to);
    return first || focus || supporting || direct && !link.observed && !link.inferred;
  });
  const adjacent = new Set(connections.flatMap(link => [link.from, link.to]));
  const include = (id: string) => !focus || id === focus || adjacent.has(id);
  const ids = [...visible].filter(include);
  const root = focus || ids[0];
  const groups = ids.length ? [arrangeGroup({id:"pages", kind:"root", title:"", ids, root},
    connections, frameWidth, id => boardNodeHeight(board.byId.get(id)))] : [];
  return { ...stackGroups(groups), tabs: [], connections, frames: frames.filter(f=>include(f.id)),
    candidates: candidates.filter(c=>include(c.id)), contextualEdges: new Set<string>() };
}
