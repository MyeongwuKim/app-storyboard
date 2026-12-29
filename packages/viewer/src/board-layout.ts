import type { XYPosition } from "@xyflow/react";
import type { BoardSection } from "./flow-graph.js";
import type { Group } from "./flow-groups.js";

type Link = { from: string; to: string };
type GroupLayout = Pick<BoardSection, "width" | "height"> & { group: Group; positions: Map<string, XYPosition> };

const leftPadding = 28;
const headerHeight = 64;
const bottomPadding = 24;
const columnGap = 208;
const variantGap = 48;
const rowGap = 76;
const groupGap = 40;

/** 진입 순서는 유지하고, 각 행의 위쪽과 첫 열을 맞춰 빈 공간과 세로 길이가 작은 배치를 고른다. */
function packRows(items: readonly Pick<BoardSection, "width" | "height">[], gap: number, verticalGap = gap, oneColumn = false) {
  const area = items.reduce((sum, item) => sum + (item.width + gap) * (item.height + verticalGap), 0);
  const widest = Math.max(0, ...items.map(item => item.width));
  const ideal = Math.max(widest, Math.sqrt(area * 1.6));
  function arrange(limit: number) {
    let x = 0, y = 0, width = 0, height = 0;
    const origins = items.map(item => {
      if (x && x + item.width > limit) {
        x = 0;
        y = height + verticalGap;
      }
      const point = { x, y };
      width = Math.max(width, x + item.width);
      height = Math.max(height, y + item.height);
      x += item.width + gap;
      return point;
    });
    return { origins, width, height, score: Math.max(width / 1.6, height) + Math.min(width / 1.6, height) * 0.3 };
  }
  if (oneColumn) return arrange(0);
  return [0.8, 1, 1.2, 1.5, 2].map(scale => arrange(Math.max(widest, ideal * scale)))
    .reduce((best, next) => next.score < best.score ? next : best);
}

/** 실제 진입 관계에서 하나의 배치용 부모만 고른다. 원래 그래프와 순환 전이는 변경하지 않는다. */
export function arrangeGroup(group: Group, links: readonly Link[], width: number, heightOf: (id: string) => number,
  variants: ReadonlyMap<string, string> = new Map()): GroupLayout {
  const ids = new Set(group.ids);
  const outgoing = new Map(group.ids.map((id) => [id, [] as string[]]));
  const incoming = new Set<string>();
  for (const { from, to } of links) if (from !== to && ids.has(from) && ids.has(to)) {
    outgoing.get(from)!.push(to);
    incoming.add(to);
  }
  const visits = new Set<string>();
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  // 다중 진입이나 순환은 배치 관계로만 제외한다.
  for (const root of [...new Set([...(group.root ? [group.root] : []), ...group.ids.filter((id) => !incoming.has(id)), ...group.ids])]) {
    if (!ids.has(root) || visits.has(root)) continue;
    roots.push(root);
    visits.add(root);
    const queue = [root];
    for (const parent of queue) {
      const next = [...new Set(outgoing.get(parent) ?? [])].filter((id) => !visits.has(id));
      children.set(parent, next);
      for (const id of next) { visits.add(id); queue.push(id); }
    }
  }
  // 실제 동작이 없는 데이터 상태는 기본 화면과 한 줄로 비교한다. 클릭으로 연 분기는 기존 트리에 남긴다.
  const comparisons = new Map<string, string[]>();
  for (const [parent, next] of children) {
    const adjacent = next.filter(id => variants.get(id) === parent && !children.get(id)?.length);
    if (!adjacent.length) continue;
    comparisons.set(parent, adjacent);
    children.set(parent, next.filter(id => !adjacent.includes(id)));
  }
  const positions = new Map<string, XYPosition>();
  const rowWidth = (id: string) => width + (comparisons.get(id)?.length ?? 0) * (width + variantGap);
  const branches = new Map<string, { height: number; children: ReturnType<typeof packRows> }>();
  function measure(id: string): { height: number; width: number } {
    const next = children.get(id) ?? [];
    // 비교 카드가 포함된 넓은 분기는 행을 나눠 세로로 빈 공간이 길어지지 않게 한다.
    const packed = packRows(next.map(measure), columnGap, rowGap, next.length < 4 && !next.some(child => comparisons.has(child)));
    const height = Math.max(heightOf(id), packed.height, ...(comparisons.get(id) ?? []).map(heightOf));
    branches.set(id, { height, children: packed });
    return { height, width: rowWidth(id) + (next.length ? columnGap + packed.width : 0) };
  }
  function place(id: string, left: number, top: number) {
    const { height, children: packed } = branches.get(id)!;
    const next = children.get(id) ?? [];
    const row = [id, ...(comparisons.get(id) ?? [])];
    const rowTop = top + (height - Math.max(...row.map(heightOf))) / 2;
    row.forEach((member, index) => positions.set(member, { x: left + index * (width + variantGap), y: rowTop }));
    const childTop = top + (height - packed.height) / 2;
    packed.origins.forEach(({ x, y }, index) => place(next[index], left + rowWidth(id) + columnGap + x, childTop + y));
  }
  // 연결된 화면은 한 덩어리로 이동해야 독립 진입점이 부모와 자식 사이에 끼어들지 않는다.
  const packed = packRows(roots.map(measure), rowGap);
  packed.origins.forEach(({ x, y }, index) => place(roots[index], leftPadding + x, headerHeight + y));
  return { group, positions, width: packed.width + leftPadding * 2, height: headerHeight + packed.height + bottomPadding };
}

/** 탭과 기능별 영역을 가로로 배치하고 화면·연결선이 같은 좌표를 참조하도록 섹션 원점을 더한다. */
export function stackGroups(groups: readonly GroupLayout[]) {
  const positions = new Map<string, XYPosition>();
  const { origins } = packRows(groups, groupGap);
  const sections = groups.map(({ group, positions: local, width, height }, index): BoardSection => {
    const section = { ...group, ...origins[index], width, height };
    for (const [id, point] of local) positions.set(id, { x: point.x + section.x, y: point.y + section.y });
    return section;
  });
  return { sections, positions };
}

/** 캔버스에서 그룹을 넘는 연결은 해당 출발 또는 도착 화면을 볼 때만 표시한다. */
export function contextualEdgesFor(sections: readonly BoardSection[], connections: readonly (Link & { id: string })[]) {
  const owner = new Map(sections.flatMap(({ id, ids }) => ids.map((screen) => [screen, id] as const)));
  return new Set(connections.filter(({ from, to }) => owner.get(from) !== owner.get(to)).map(({ id }) => id));
}
