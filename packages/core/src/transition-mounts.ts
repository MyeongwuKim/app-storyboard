import type { GraphTransition } from "./structure.js";

/** 통합 전환 분류가 없을 때 이름으로 식별되는 로딩·필터 상태는 화면 승격에서 제외한다. */
export function isTransientTarget({ id, title }: { id: string; title: string }) {
  const name = id.split(/[.:/]/).at(-1)?.replace(/([a-z])([A-Z])/g, "$1 $2") ?? "";
  const transient = /\b(?:loading|skeleton|spinner|checkbox)\b|\b(?:filters?|errors?)(?:\s+(?:dialog|sheet|panel))?\s*$/i;
  return transient.test(name) || transient.test(title);
}

/** 진입 화면에 읽기 후 자동으로 나타나는 상태에서 시작한 클릭은 같은 진입 캡처에서 재생할 수 있다. */
export function mountedScreenTransitions(edges: readonly GraphTransition[], targets: ReadonlyMap<string, { kind: string; parentId: string | null }>) {
  const mounts = new Map<string, string>();
  for (const edge of edges) {
    const target = targets.get(edge.to);
    if (edge.surface === "state" && target?.kind === "state" && target.parentId === edge.from &&
        targets.get(edge.from)?.kind === "route" && !edge.replay?.length &&
        /^(mount|onmount|initial[ -]?render|useeffect)$/i.test(edge.event?.event?.trim() ?? "")) mounts.set(edge.to, edge.from);
  }
  const candidates = new Map<string, GraphTransition | null>();
  for (const edge of edges) {
    const parent = mounts.get(edge.from);
    if (edge.surface !== "screen" || !parent) continue;
    const key = JSON.stringify([parent, edge.to]);
    candidates.set(key, candidates.has(key) ? null : edge);
  }
  return candidates;
}
