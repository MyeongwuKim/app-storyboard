import type { AnalysisRun, ObservedTransition } from "./result.js";
import { captureTrail, type BrowserAction, type ReplayAction } from "./capture-page.js";
import type { CaptureMeasurement } from "./capture-metrics.js";

type Endpoint = ObservedTransition["from"];
type Event = NonNullable<NonNullable<AnalysisRun["exploration"]>["events"]>[number];
type Trail = ReturnType<typeof captureTrail>;
type Task = (commit?: Promise<void>, visited?: () => void) => Promise<void>;
type Pending = { event: Event; task: Task; rank: number; target?: string };

export const vertex = (p: Endpoint) => JSON.stringify([p.screenId, p.instanceId, p.stateId]);
const edge = (from: Endpoint, elementId: string) => JSON.stringify([vertex(from), elementId]);

/** URL이 같은 탭·대화상자도 별도 정점이다. 직접 주소 방문은 클릭 간선이 아니다. */
export function explorationGraph(metrics: CaptureMeasurement, saved?: NonNullable<AnalysisRun["exploration"]>["rotation"], covered?: (event:Event)=>boolean) {
  const confirmed = new Map<string, Endpoint>();
  const pending = new Map<string, Pending>();
  const attempted = new Set<string>();
  const frontier = new Map<string, Map<number, Set<Pending>>>();
  const byState = new Map<string, Set<Pending>>();
  const funded = new Set(saved?.funded);
  const turns = new Map(saved?.turns);
  const rotation = () => ({ funded: [...funded], turns: [...turns] });
  const reached = new Set<string>();
  const live = new Map<string, Trail>();
  const yielded = new WeakSet<object>();
  const parked = new Map<object, Trail>();

  function record(t: ObservedTransition) {
    if (t.elementId && t.trigger !== "direct-url" && vertex(t.from) !== vertex(t.to))
      confirmed.set(edge(t.from, t.elementId), t.to);
  }

  function add(event: Event, task: Task, rank: number, target?: string) {
    const key = edge(event.from, event.elementId);
    if (attempted.has(key) || pending.has(key)) return false;
    const state = vertex(event.from);
    const list = byState.get(state) ?? new Set<Pending>();
    const item = { event, task, rank, target };
    list.add(item);
    pending.set(key, item);
    byState.set(state, list);
    const levels = frontier.get(event.root) ?? new Map<number, Set<Pending>>();
    const bucket = levels.get(rank) ?? new Set<Pending>();
    bucket.add(item);
    levels.set(rank, bucket);
    frontier.set(event.root, levels);
    return true;
  }

  // 깊이별로 첫 미예약 후보까지 조사한다. 이미 도달한 목적지는 최초 한 번만 뒤로 옮긴다.
  const revisitPenalty = 1.5;
  function take(count: number) {
    const batch: Task[] = [];
    const destinations = new Set<string>();
    const reserved = new Set<string>();
    while (batch.length < count && frontier.size) {
      let best: Pending | undefined;
      let score = Infinity;
      let uses = Infinity;
      let continuing = false;
      function consider(item: Pending) {
        const { root, from } = item.event;
        const repeated = item.target && (reached.has(item.target) || destinations.has(item.target));
        const priority = item.rank + (repeated || covered?.(item.event) ? revisitPenalty : 0);
        const state = vertex(from);
        const available = live.has(state) && !reserved.has(state);
        // 첫 슬롯은 넓이 우선으로 남긴다. 나머지는 같은 루트 배분 안에서
        // 곧 닫힐 탭을 먼저 소비하되 한 탭을 두 형제에게 배정하지 않는다.
        const prefer = batch.length > 0 && available;
        const cost = priority * 2 + Number(!available);
        const selected = turns.get(root) ?? 0;
        if (!best || (funded.has(root) !== funded.has(best.event.root) ? !funded.has(root) :
            selected < uses || selected === uses && (prefer !== continuing ? prefer : cost < score))) {
          best = item;
          continuing = prefer;
          score = cost;
          uses = selected;
        }
      }
      for (const levels of frontier.values()) {
        for (const [rank, bucket] of levels) {
          for (const item of bucket) {
            if (item.target && rank === item.rank && reached.has(item.target)) {
              bucket.delete(item);
              const later = levels.get(rank + revisitPenalty) ?? new Set<Pending>();
              later.add(item);
              levels.set(rank + revisitPenalty, later);
              continue;
            }
            consider(item);
            if (covered?.(item.event)) continue;
            if (item.target && destinations.has(item.target) && !reached.has(item.target)) continue;
            break;
          }
          if (!bucket.size) levels.delete(rank);
        }
      }
      // 대기열 중간에 있는 열린 탭도 예약할 수 있도록 별도로 살핀다.
      for (const state of live.keys()) {
        for (const item of byState.get(state) ?? []) consider(item);
      }
      if (!best) break;
      const { root, from, elementId } = best.event;
      const key = edge(from, elementId);
      const state = vertex(from);
      reserved.add(state);
      const levels = frontier.get(root)!;
      for (const rank of [best.rank, best.rank + revisitPenalty]) {
        const bucket = levels.get(rank);
        if (bucket?.delete(best) && !bucket.size) levels.delete(rank);
      }
      if (!levels.size) frontier.delete(root);
      const list = byState.get(state)!;
      list.delete(best);
      if (!list.size) byState.delete(state);
      turns.set(root, uses + 1);
      pending.delete(key);
      attempted.add(key);
      if (best.target) destinations.add(best.target);
      batch.push(best.task);
    }
    return batch;
  }

  /** 새 탭으로 분기를 복제하지 않는다. 한 정점의 원본 컨텍스트는 한 동작만 이어받는다. */
  async function visit(args: Parameters<typeof captureTrail>, from?: Endpoint) {
    const actions: ReplayAction[] = args[6] ?? [];
    const last = actions.at(-1);
    const key = from && vertex(from);
    const reused = key && last && !("selector" in last) ? live.get(key) : undefined;
    if (reused && key) live.delete(key);
    let trail = reused ?? captureTrail(...args);
    let result = reused ? await trail.next(last as BrowserAction) : await trail.next();
    if (reused && result.done && yielded.has(result.value)) {
      metrics.count("staleContinuations");
      trail = captureTrail(...args);
      result = await trail.next();
    } else if (reused) {
      metrics.count("liveContinuations");
      for (let i = 1; i < actions.length; ++i) metrics.count("savedPrefixClicks");
    }
    if (!result.done) {
      yielded.add(result.value);
      parked.set(result.value, trail);
    }
    return result.value;
  }

  function attach(frame: object, from: Endpoint, url: string) {
    reached.add(url);
    const trail = parked.get(frame);
    const id = vertex(from);
    if (!trail || !byState.has(id) || live.has(id)) return;
    parked.delete(frame);
    live.set(id, trail);
  }

  async function release(all = false) {
    const unused = [...parked.values()];
    parked.clear();
    for (const [key, trail] of live) {
      if (!all && live.size <= 5 && byState.has(key)) continue;
      live.delete(key);
      unused.push(trail);
    }
    await Promise.all(unused.map(trail => trail.next(undefined)));
  }

  /** 격리된 컨텍스트에서 재생만 병렬화한다. 저장·정점 배정·다음 동작 등록은 선택 순서대로 수행한다. */
  async function advance(count: number, capacity = count) {
    // 다음 묶음까지만 미리 선택한다. 느린 경로의 저장 순서를 기다리는 동안에도
    // 완료된 브라우저 슬롯은 다음 방문에 넘기며 실제 동시 방문 수는 유지한다.
    const batch = take(Math.min(count * 2, capacity));
    if (!batch.length) return false;
    let turn = Promise.resolve();
    const waiting: Array<() => void> = [];
    const results = batch.map(async (task, index) => {
      const previous = turn;
      let done!: () => void;
      turn = new Promise<void>(resolve => { done = resolve; });
      if (index < count) await Promise.resolve();
      else await new Promise<void>(resolve => waiting.push(resolve));
      let returned = false;
      const visited = () => {
        if (returned) return;
        returned = true;
        waiting.shift()?.();
      };
      try { await task(previous, visited); }
      finally { visited(); await previous; done(); }
    });
    const settled = await Promise.allSettled(results);
    await release();
    for (const item of settled) if (item.status === "rejected") throw item.reason;
    return true;
  }

  // 남은 노드와 대기 중인 화면 수로 첫 배분량을 정한다. 남은 동작은 다음 순위로 보존한다.
  function share(nodes: number, burst: number) {
    return Math.max(1, Math.min(burst, Math.ceil(nodes / (byState.size + 1))));
  }

  return { add, advance, record, visit, attach, release, reached, funded, rotation, share,
    waiting: (event: Event) => pending.get(edge(event.from,event.elementId))?.event===event,
    observed: (from: Endpoint, id: string) => confirmed.get(edge(from, id)) };
}
