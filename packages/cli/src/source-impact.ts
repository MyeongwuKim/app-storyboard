import type { ProjectPlan, PlannedTarget } from "@app-storyboard/core/plan";
import type { ApplicationStructure } from "@app-storyboard/core/structure";
import type { indexSourceRelations } from "@app-storyboard/core/source-relations";

type Files = ProjectPlan["inventory"]["files"];
type Dependencies = Record<string, string[]>;
type RouteSources = ReturnType<typeof indexSourceRelations>["routeSources"];
const globalInput = /(^|\/)(?:index\.html|package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|(?:tsconfig|jsconfig)[^/]*\.json|(?:vite|webpack|babel|next|tailwind|postcss)\.config\.[^/]+)$/i;
const resource = /\.(?:css|scss|sass|less|avif|gif|ico|jpe?g|png|webp|svg|woff2?|[ot]tf|wasm)$/i;

/** 이전·현재 그래프를 함께 따라 삭제된 import와 새로 연결된 import를 같은 방식으로 확인한다. */
export function sourceImpact(before: Files, after: Files, previous: Dependencies = {}, current: Dependencies = {}) {
  const hashes = (files: Files) => new Map(files.filter(({ status, hash }) => status !== "excluded" || hash)
    .map(({ path, hash }) => [path, hash ?? null]));
  const old = hashes(before);
  const next = hashes(after);
  const added = [...next.keys()].filter((path) => !old.has(path));
  const removed = [...old.keys()].filter((path) => !next.has(path));
  const modified = [...next.keys()].filter((path) => old.has(path) && old.get(path) !== next.get(path));
  const changed = new Set([...added, ...modified, ...removed]);
  const reverse = new Map<string, Set<string>>();
  for (const graph of [previous, current]) for (const [file, dependencies] of Object.entries(graph)) for (const dependency of dependencies) {
    const parents = reverse.get(dependency) ?? new Set<string>();
    parents.add(file);
    reverse.set(dependency, parents);
  }
  const resolution = new Set([...Object.keys(previous), ...Object.keys(current)].filter((path) =>
    JSON.stringify(previous[path] ?? []) !== JSON.stringify(current[path] ?? [])));
  const affected = new Set([...changed, ...resolution]);
  for (const path of affected) for (const parent of reverse.get(path) ?? []) affected.add(parent);
  const global = [...changed].some((path) => globalInput.test(path) || resource.test(path) &&
    (!reverse.has(path) || /\.(?:css|scss|sass|less)$/i.test(path)));
  return { added, modified, removed, changed, affected, global };
}

export type SourceImpact = ReturnType<typeof sourceImpact>;

/** 화면의 선언, 코드 흐름 및 부모 진입점을 검사해 재분석할 화면 ID를 반환한다. */
export function affectedTargets(targets: readonly PlannedTarget[], structure: ApplicationStructure | undefined,
  impact: SourceImpact, routes?: RouteSources) {
  const byId = new Map(targets.map((target) => [target.id, target]));
  const nodes = new Map(structure?.nodes.map((node) => [node.id, node.source?.file]));
  const relations = new Map(structure?.relations.map((relation) => [relation.id, relation]));
  const affected = new Set<string>();
  const children = new Map<string, string[]>();
  for (const target of targets) {
    if (target.parentId) {
      const siblings = children.get(target.parentId) ?? [];
      siblings.push(target.id);
      children.set(target.parentId, siblings);
    }
    const route = target.path && routes?.get(target.path);
    const declaration = route && route.components.length && !route.components.includes(route.declaration) ? route.declaration : undefined;
    const files = new Set([...target.evidence.map(({ file }) => file), ...(route ? [route.declaration, ...route.components] : [])]);
    for (const id of structure?.screens[target.id]?.relationIds ?? []) {
      const relation = relations.get(id);
      for (const file of [relation?.source?.file, nodes.get(relation?.from ?? ""), nodes.get(relation?.to ?? "")]) {
        if (file) files.add(file);
      }
    }
    if (impact.global || [...files].some((file) => file === declaration ? impact.changed.has(file) : impact.affected.has(file))) {
      affected.add(target.id);
    }
  }
  for (const edge of structure?.transitions ?? []) {
    if ([edge.source?.file, ...edge.evidence?.map(({ file }) => file) ?? [], ...edge.flow?.map(({ evidence }) => evidence.file) ?? []]
      .some((file) => file && impact.changed.has(file))) affected.add(edge.from);
  }
  // 연결된 자식 상태의 코드가 바뀌면 그 상태를 열 수 있는 가장 가까운 진입점의 관계도 확인한다.
  for (const id of [...affected]) {
    const seen = new Set<string>();
    for (let target = byId.get(id); target?.kind !== "route" && target?.parentId && !seen.has(target.id);
        target = byId.get(target.parentId)) {
      seen.add(target.id);
      affected.add(target.parentId);
    }
  }
  for (const id of affected) for (const child of children.get(id) ?? []) affected.add(child);
  return affected;
}
