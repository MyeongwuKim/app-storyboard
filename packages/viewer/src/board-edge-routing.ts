import type { XYPosition } from "@xyflow/react";

export type Box = { left: number; top: number; right: number; bottom: number };
type Segment = { from: XYPosition; to: XYPosition };
type Heading = "x" | "y";
type Step = XYPosition & { heading?: Heading; cost: number; estimate: number; previous?: Step };

const samePoint = (a: XYPosition, b: XYPosition) => a.x === b.x && a.y === b.y;
const distance = (a: XYPosition, b: XYPosition) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const interior = (a: number, low: number, high: number) => a > low && a < high;
const overlaps = (a: number, b: number, low: number, high: number) => Math.max(Math.min(a, b), low) < Math.min(Math.max(a, b), high);

export function segments(points: readonly XYPosition[]): Segment[] {
  return points.slice(1).flatMap((to, index) => samePoint(points[index], to) ? [] : [{ from: points[index], to }]);
}

function crossesBox({ from, to }: Segment, box: Box) {
  return from.y === to.y ? interior(from.y, box.top, box.bottom) && overlaps(from.x, to.x, box.left, box.right) :
    interior(from.x, box.left, box.right) && overlaps(from.y, to.y, box.top, box.bottom);
}

function crossesSegment(a: Segment, b: Segment) {
  if (a.from.y === a.to.y) {
    if (b.from.y === b.to.y)
      return a.from.y === b.from.y && overlaps(a.from.x, a.to.x, Math.min(b.from.x, b.to.x), Math.max(b.from.x, b.to.x));
    return interior(b.from.x, Math.min(a.from.x, a.to.x), Math.max(a.from.x, a.to.x)) &&
      interior(a.from.y, Math.min(b.from.y, b.to.y), Math.max(b.from.y, b.to.y));
  }
  if (b.from.y === b.to.y) return crossesSegment(b, a);
  return a.from.x === b.from.x && overlaps(a.from.y, a.to.y, Math.min(b.from.y, b.to.y), Math.max(b.from.y, b.to.y));
}

/** 미리 배치한 선과 겹치지 않도록 우회에 드는 거리와 교차 위치를 함께 비교한다. */
export function orthogonalPath(start: XYPosition, end: XYPosition, obstacles: readonly Box[], used: readonly Segment[]) {
  const mid = (start.x + end.x) / 2;
  const direct = [start, { x: mid, y: start.y }, { x: mid, y: end.y }, end];
  const simple = segments(direct);
  if (simple.every((segment) => !obstacles.some((box) => crossesBox(segment, box)) && !used.some((line) => crossesSegment(segment, line))))
    return direct;

  const xs = [...new Set([start.x, end.x, mid, ...obstacles.flatMap(({ left, right }) => [left, right])])].sort((a, b) => a - b);
  const ys = [...new Set([start.y, end.y, ...obstacles.flatMap(({ top, bottom }) => [top, bottom])])].sort((a, b) => a - b);
  const xIndex = new Map(xs.map((x, index) => [x, index]));
  const yIndex = new Map(ys.map((y, index) => [y, index]));
  const queue: Step[] = [];
  const best = new Map<string, number>();
  const key = ({ x, y, heading }: Step) => JSON.stringify([x, y, heading]);
  function push(step: Step) {
    const id = key(step);
    if ((best.get(id) ?? Infinity) <= step.cost) return;
    best.set(id, step.cost);
    let index = queue.length;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (queue[parent].estimate <= step.estimate) break;
      queue[index] = queue[parent];
      index = parent;
    }
    queue[index] = step;
  }
  function pop() {
    const first = queue[0];
    const tail = queue.pop()!;
    if (!queue.length) return first;
    let index = 0;
    while (index * 2 + 1 < queue.length) {
      let child = index * 2 + 1;
      if (queue[child + 1] && queue[child + 1].estimate < queue[child].estimate) child++;
      if (tail.estimate <= queue[child].estimate) break;
      queue[index] = queue[child];
      index = child;
    }
    queue[index] = tail;
    return first;
  }
  push({ ...start, cost: 0, estimate: distance(start, end) });
  while (queue.length) {
    const step = pop();
    if (step.cost !== best.get(key(step))) continue;
    if (samePoint(step, end)) {
      const path: XYPosition[] = [];
      for (let current: Step | undefined = step; current; current = current.previous) path.push({ x: current.x, y: current.y });
      return path.reverse();
    }
    const x = xIndex.get(step.x)!;
    const y = yIndex.get(step.y)!;
    for (const [nx, ny, heading] of [[xs[x - 1], step.y, "x"], [xs[x + 1], step.y, "x"],
      [step.x, ys[y - 1], "y"], [step.x, ys[y + 1], "y"]] as const) {
      if (nx === undefined || ny === undefined) continue;
      const adjacent = { x: nx, y: ny };
      const segment = { from: step, to: adjacent };
      if (obstacles.some((box) => crossesBox(segment, box))) continue;
      const congestion = used.filter((line) => crossesSegment(segment, line)).length * 70;
      const bend = (step.heading ?? "x") === heading ? 0 : 26;
      const cost = step.cost + distance(step, adjacent) + congestion + bend + (samePoint(adjacent, end) && heading === "y" ? 26 : 0);
      push({ ...adjacent, heading, cost, estimate: cost + distance(adjacent, end), previous: step });
    }
  }
}

/** 세로 연결에서는 카드 사이 여백이 넓은 지점에 라벨을 배치한다. */
function verticalLabel(line: Segment, obstacles: readonly Box[]) {
  const x = line.from.x;
  const top = Math.min(line.from.y, line.to.y);
  const bottom = Math.max(line.from.y, line.to.y);
  const middle = (top + bottom) / 2;
  const nearby = obstacles.filter((box) => box.left < x + 165 && box.right > x - 165 && box.top < bottom && box.bottom > top);
  const boundaries = [top, bottom, ...nearby.flatMap((box) => [box.top, box.bottom].filter((y) => interior(y, top, bottom)))]
    .sort((a, b) => a - b);
  const choices = [middle, ...boundaries.slice(1).flatMap((y, index) => y - boundaries[index] >= 20 ? [(boundaries[index] + y) / 2] : [])];
  const options = choices.flatMap((y) => {
    const neighbors = nearby.filter((box) => overlaps(y - 14, y + 14, box.top, box.bottom));
    const left = Math.min(144, ...neighbors.filter((box) => box.left < x).map((box) => x - box.right - 6));
    const right = Math.min(144, ...neighbors.filter((box) => box.right > x).map((box) => box.left - x - 6));
    const beside = left > right ? "left" as const : "right" as const;
    const maxWidth = Math.max(left, right);
    return { x, y, maxWidth: Math.max(32, maxWidth), beside, score: maxWidth - Math.abs(y - middle) * 0.12 };
  });
  return options.reduce((best, option) => option.score > best.score ? option : best);
}

/** 수평 구간 위나 세로 경로 옆의 빈 공간에 라벨을 둔다. */
export function edgeGeometry(points: readonly XYPosition[], obstacles: readonly Box[]) {
  const unique = points.filter((point, index) => !index || !samePoint(point, points[index - 1]));
  const bends = unique.filter((point, index) => {
    if (!index || index === unique.length - 1) return true;
    const before = unique[index - 1], after = unique[index + 1];
    return (point.x !== before.x || point.x !== after.x) && (point.y !== before.y || point.y !== after.y);
  });
  const lines = segments(bends);
  const longest = (horizontal: boolean) => lines.filter(({ from, to }) => (from.y === to.y) === horizontal)
    .sort((a, b) => distance(b.from, b.to) - distance(a.from, a.to))[0];
  const horizontal = longest(true);
  const line = horizontal && distance(horizontal.from, horizontal.to) >= 68 ? horizontal : longest(false) ?? horizontal;
  if (!line) return;
  const label = line === horizontal
    ? { x: (line.from.x + line.to.x) / 2, y: line.from.y - 20,
      maxWidth: Math.max(44, Math.floor(distance(line.from, line.to) - 8)), beside: undefined }
    : verticalLabel(line, obstacles);
  return { points: bends, label };
}
