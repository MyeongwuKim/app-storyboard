import type { XYPosition } from "@xyflow/react";
import type { BoardSection } from "./flow-graph.js";
import type { Group } from "./flow-groups.js";

type Link = { from: string; to: string };
type GroupLayout = Pick<BoardSection, "width" | "height"> & { group: Group; positions: Map<string, XYPosition> };
export type BoardTab = { id: string; title: string; x: number; y: number; width: number; height: number; sections: BoardSection[] };

const leftPadding = 28;
const headerHeight = 64;
const bottomPadding = 24;
const columnGap = 112;
const rowGap = 52;
const groupGap = 40;

/** 그룹 내부에서만 경로를 비교한다. 가장 긴 후속 경로를 같은 줄에 두고 분기는 부모 아래의 빈 줄부터 채운다. */
export function arrangeGroup(group: Group, links: readonly Link[], width: number, heightOf: (id: string) => number): GroupLayout {
  const parents = new Map(group.ids.map((id) => [id, new Set<string>()]));
  const children = new Map(group.ids.map((id) => [id, new Set<string>()]));
  for (const { from, to } of links) {
    children.get(from)?.add(to);
    parents.get(to)?.add(from);
  }

  // 순환 관계에서도 그룹을 진입 화면부터 펼칠 수 있도록 배치 순서에서만 역방향을 제외한다.
  const remaining = new Set(group.ids);
  const order: string[] = [];
  if (group.root && remaining.delete(group.root)) order.push(group.root);
  while (remaining.size) {
    const next = [...remaining].find((id) => [...parents.get(id)!].every((parent) => !remaining.has(parent))) ?? remaining.values().next().value!;
    order.push(next);
    remaining.delete(next);
  }
  const rank = new Map(order.map((id, index) => [id, index]));
  const length = new Map<string, number>();
  const forward = new Map<string, string[]>();
  for (const id of order.slice().reverse()) {
    const next = [...children.get(id)!].filter((child) => rank.get(child)! > rank.get(id)!)
      .sort((a, b) => length.get(b)! - length.get(a)! || rank.get(a)! - rank.get(b)!);
    forward.set(id, next);
    length.set(id, next.length ? 1 + length.get(next[0])! : 1);
  }

  const placements = new Map<string, { column: number; row: number }>();
  const lanes: Set<number>[] = [];
  let columnCount = links.length || group.root ? 0 : Math.min(4, group.ids.length);
  const [entry, ...branches] = order;
  // 긴 분기에 먼저 연속된 칸을 주면 짧은 분기는 같은 행의 남은 칸에 들어간다.
  branches.sort((a, b) => length.get(b)! - length.get(a)! || rank.get(a)! - rank.get(b)!);
  for (const id of [entry, ...branches]) {
    if (placements.has(id)) continue;
    const chain = [id];
    for (const current of chain) {
      const next = forward.get(current)!.find((child) => !placements.has(child));
      if (next) chain.push(next);
    }
    const parent = [...parents.get(id)!].filter((item) => rank.get(item)! < rank.get(id)!)
      .flatMap((item) => placements.get(item) ?? []).sort((a, b) => a.row - b.row || b.column - a.column)[0];
    const lastColumn = Math.max(0, columnCount - chain.length);
    const preferred = Math.min(lastColumn, parent ? parent.column + 1 : 0);
    const columns = Array.from({ length: lastColumn - preferred + 1 }, (_, index) => preferred + index);
    if (preferred) columns.push(preferred - 1);
    let row = parent ? parent.row + 1 : lanes.length ? 1 : 0;
    let column = columns.find((start) => chain.every((_, index) => !lanes[row]?.has(start + index)));
    while (column === undefined) {
      row++;
      column = columns.find((start) => chain.every((_, index) => !lanes[row]?.has(start + index)));
    }
    const lane = lanes[row] ?? new Set<number>();
    lanes[row] = lane;
    chain.forEach((screen, index) => {
      placements.set(screen, { column: column + index, row });
      lane.add(column + index);
    });
    columnCount = Math.max(columnCount, column + chain.length);
  }

  const rowHeights = lanes.map(() => 0);
  for (const [id, { row }] of placements) rowHeights[row] = Math.max(rowHeights[row], heightOf(id));
  let y = headerHeight;
  const rowTops = rowHeights.map((height) => {
    const top = y;
    y += height + rowGap;
    return top;
  });
  const positions = new Map([...placements].map(([id, { column, row }]) =>
    [id, { x: leftPadding + column * (width + columnGap), y: rowTops[row] }]));
  return {
    group, positions, width: Math.max(...[...positions.values()].map(({ x }) => x)) + width + leftPadding,
    height: y - rowGap + bottomPadding,
  };
}

/** 연결선과 독립적으로 각 그룹의 왼쪽을 맞추고, 바로 위 그룹의 경계에서 같은 간격만큼 띄운다. */
export function stackGroups(groups: readonly GroupLayout[]) {
  const positions = new Map<string, XYPosition>();
  let y = 0;
  const sections = groups.map(({ group, positions: local, width, height }): BoardSection => {
    const section = { ...group, x: 0, y, width, height };
    for (const [id, point] of local) positions.set(id, { x: point.x, y: point.y + section.y });
    y += height + groupGap;
    return section;
  });
  return { sections, positions };
}

/** 기능 그룹의 영역을 탭 안에서 행 단위로 채운다. 화면 좌표는 그룹의 원점을 더해 계산한다. */
export function packTabs(groups: readonly GroupLayout[], ownerOf: (id: string) => { id: string; title: string }) {
  const groupsByTab = new Map<string, { id: string; title: string; groups: GroupLayout[] }>();
  for (const group of groups) {
    const owner = ownerOf(group.group.id);
    const tab = groupsByTab.get(owner.id) ?? { ...owner, groups: [] };
    tab.groups.push(group);
    groupsByTab.set(tab.id, tab);
  }
  const positions = new Map<string, XYPosition>();
  const tabs: BoardTab[] = [];
  const padding = 32;
  let tabY = 0;
  for (const tab of groupsByTab.values()) {
    const area = tab.groups.reduce((total, { width, height }) => total + width * height, 0);
    const maxWidth = Math.max(...tab.groups.map(({ width }) => width), Math.ceil(Math.sqrt(area * 1.35)));
    const sections: BoardSection[] = [];
    let x = padding, y = tabY + 84, rowHeight = 0, right = 0;
    for (const { group, positions: local, width, height } of tab.groups) {
      if (x > padding && x + width > maxWidth + padding) {
        x = padding;
        y += rowHeight + groupGap;
        rowHeight = 0;
      }
      sections.push({ ...group, x, y, width, height });
      for (const [id, point] of local) positions.set(id, { x: point.x + x, y: point.y + y });
      right = Math.max(right, x + width);
      rowHeight = Math.max(rowHeight, height);
      x += width + groupGap;
    }
    const height = y + rowHeight + padding - tabY;
    tabs.push({ id: tab.id, title: tab.title, x: 0, y: tabY, width: right + padding, height, sections });
    tabY += height + groupGap;
  }
  return { sections: tabs.flatMap((tab) => tab.sections), tabs, positions };
}

/** 캔버스에서 그룹을 넘는 연결은 해당 출발 또는 도착 화면을 볼 때만 표시한다. */
export function contextualEdgesFor(sections: readonly BoardSection[], connections: readonly (Link & { id: string })[]) {
  const owner = new Map(sections.flatMap(({ id, ids }) => ids.map((screen) => [screen, id] as const)));
  return new Set(connections.filter(({ from, to }) => owner.get(from) !== owner.get(to)).map(({ id }) => id));
}
