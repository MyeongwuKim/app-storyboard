import type { BoardAction, BoardPage, BoardPoint, SourceBoard } from "@app-storyboard/core/board-model";

/** 호출부와 선언부를 열 단위까지 구분한다. */
export const at = (point: BoardPoint) => point.file + ":" + point.line + ":" + point.column;

/** 쿼리를 보존해 직접 표시하고, 정확히 하나의 등록 경로와 일치할 때만 이 보드의 페이지로 연결한다. */
export function destination(board: SourceBoard, target?: string) {
  if (!target) return;
  const path = target.split(/[?#]/, 1)[0];
  const matches = board.pages.filter(page => page.path === path);
  return matches.length === 1 ? matches[0] : undefined;
}

/** 공통 탭은 별도 메뉴에 한 번만 그린다. 조건과 호출부가 다른 탭은 동작 목록에서 따로 유지한다. */
export function sharedLinks(board: SourceBoard) {
  const entries = new Map<string, { action: BoardAction; page: BoardPage }>();
  const targets = new Map<string, Set<string>>();
  for (const action of board.actions) {
    if (!action.shared || action.kind !== "navigate") continue;
    const page = destination(board, action.target);
    if (!page) continue;
    const id = action.component ?? action.source.file;
    if (!targets.has(id)) targets.set(id, new Set());
    targets.get(id)!.add(page.id);
    const key = JSON.stringify([action.component, action.label, action.target, action.condition]);
    if (!entries.has(key)) entries.set(key, { action, page });
  }
  const menus = [...entries.values()].filter(({action}) => targets.get(action.component ?? action.source.file)!.size > 1);
  const components = new Map(board.graph.components.map(c => [c.id, c.name]));
  const named = menus.filter(({action}) => /Nav|Tab|Menu/.test(components.get(action.component ?? "") ?? ""));
  return named.length ? named : menus;
}

/** 순환 호출을 한 번씩만 방문한다. 호출 경로별 props와 조건은 원본 그래프에 남겨 상세 보기에서 펼친다. */
export function pageIndex(board: SourceBoard, page: BoardPage) {
  const byId = new Map(board.graph.components.map(item => [item.id, item]));
  const roots = [...new Set([...page.roots, ...page.layouts, ...(board.graph.roots[page.id] ?? [])])].filter(id => byId.has(id));
  function descendants(seeds: string[]) {
    const ids = new Set(seeds);
    for (const id of ids) {
      for (const call of byId.get(id)?.calls ?? []) {
        if (call.childId && (!call.screenIds || call.screenIds.includes(page.id))) ids.add(call.childId);
      }
    }
    return ids;
  }
  const ids = descendants(roots);
  const layouts = descendants(page.layouts);
  const actions = board.actions.filter(action => action.pages.includes(page.id));
  // 레이아웃과 페이지에서 모두 쓰는 기능은 공통 목록으로 모아 페이지 동작 수를 부풀리지 않는다.
  const shared = new Set(actions.filter(action => action.shared && action.component &&
    layouts.has(action.component)).map(action => action.id));
  const images = board.images.filter(image => image.page ? image.page === page.id : image.component && ids.has(image.component));
  return {
    board, page, roots, byId, actions, images, shared,
    components: [...ids].flatMap(id => byId.get(id) ?? []),
    facts: board.facts.filter(fact => ids.has(fact.component)),
    insight: board.insights.find(item => item.page === page.id),
  };
}

export type PageIndex = ReturnType<typeof pageIndex>;

/** 같은 이름의 JSX 호출이 여러 곳이면 출발점에서 확인한 호출 위치만 묶고 모호한 동작은 따로 둔다. */
export function surfaceKey(group: PageIndex, action: BoardAction) {
  if (!action.target) return action.id;
  const sites = new Set(group.components.flatMap(c => c.calls.filter(call => call.name === action.target &&
    (!call.screenIds || call.screenIds.includes(group.page.id))).map(call => at(call.source))));
  if (sites.size === 1) return action.target;
  const refs = new Set([action.source, ...action.via ?? []].map(at).filter(key => sites.has(key)));
  return JSON.stringify([action.target, refs.size === 1 ? [...refs][0] : action.id]);
}
