import type { PlannedTarget } from "@app-storyboard/core/plan";
import type { GraphTransition } from "@app-storyboard/core/structure";
import type { SourcePart } from "./source-batches.js";

const fileStem = (path: string) => path.split("/").at(-1)!.replace(/\.[^.]+$/, "");
const routeHost = /(?:^|\/)router\/|\bAppRouter\./i;
const dependencyRole = /(?:^|\/)(?:api|models?|types?|stores?|contexts?)\/|(?:Types?|Provider|Context|Store|Api)\.[^.]+$/i;

type Inputs = {
  targets: PlannedTarget[];
  related: PlannedTarget[];
  edges: GraphTransition[];
  parts: ReadonlyMap<string, SourcePart[]>;
  dependencies: ReadonlyMap<string, string[]>;
  paths: string[];
  requested: string[];
};

/** 렌더링 대상의 원본·props 타입을 먼저 전달하고, 큰 라우터는 화면의 근거가 있는 줄만 보낸다. */
export function previewSourceContext({ targets, related, edges, parts, dependencies, paths, requested }: Inputs) {
  const allowed = new Set(paths);
  const evidence = [...targets, ...related].flatMap((target) => target.evidence)
    .concat(edges.flatMap((edge) => [...(edge.evidence ?? []), ...(edge.flow ?? []).map(({ evidence }) => evidence)]));
  const near = new Map<string, Set<number>>();
  for (const { file, line } of evidence) {
    const lines = near.get(file) ?? new Set<number>();
    lines.add(line);
    near.set(file, lines);
  }
  const names = new Set(targets.flatMap(({ id, evidence }) => [
    ...id.split(/[^\w$]+/),
    ...evidence.flatMap(({ quote }) => [...quote.matchAll(/<([A-Z][\w$]*)\b/g)].map(([, name]) => name)),
  ]));
  const declaredComponents = paths.filter((path) => names.has(fileStem(path)));
  const ownFiles = [...targets, ...related].flatMap((target) => target.evidence.map(({ file }) => file));
  const moduleCandidates = [...new Set([...declaredComponents, ...ownFiles.filter((file) => !routeHost.test(file)), ...requested])]
    .filter((file) => allowed.has(file));
  const nearbyDependencies = new Set<string>();
  for (const file of moduleCandidates) for (const dependency of dependencies.get(file) ?? []) {
    if (allowed.has(dependency)) nearbyDependencies.add(dependency);
  }
  const typesAndProviders = new Set([...nearbyDependencies].filter((file) => dependencyRole.test(file)));
  for (const file of typesAndProviders) {
    if (typesAndProviders.size >= 35) break;
    for (const dependency of dependencies.get(file) ?? []) if (allowed.has(dependency) && dependencyRole.test(dependency)) typesAndProviders.add(dependency);
  }
  const pathsInOrder = [...new Set([...moduleCandidates, ...typesAndProviders, ...near.keys(), ...nearbyDependencies])]
    .filter((file) => allowed.has(file) || /\.html$/.test(file));
  const files: SourcePart[] = [];
  let remaining = 120_000;
  for (const path of pathsInOrder) {
    const original = parts.get(path)?.flatMap(({ lines }) => lines) ?? [];
    const important = [...(near.get(path) ?? [])];
    const bytes = parts.get(path)?.reduce((size, part) => size + part.bytes, 0) ?? 0;
    const priority = moduleCandidates.includes(path) || typesAndProviders.has(path);
    const complete = !routeHost.test(path) && bytes <= Math.min(remaining, priority ? 59_000 : 17_000);
    const lines = complete ? original : original.filter(({ line, text }) =>
      line <= (priority ? 85 : 15) || important.some((anchor) => Math.abs(anchor - line) <= (priority ? 24 : 10)) ||
      priority && /\b(?:useQuery|useInfiniteQuery|queryKey|export)\b/.test(text) && text.length <= 500);
    const selected: SourcePart["lines"] = [];
    const before = remaining;
    for (const line of lines) {
      const size = Buffer.byteLength(line.text) + 10;
      if (size > remaining) continue;
      selected.push(line);
      remaining -= size;
    }
    if (selected.length) files.push({ id: path, path, lines: selected, bytes: before - remaining });
    if (remaining < 300) break;
  }
  return { files, candidates: pathsInOrder.slice(0, 120) };
}
