import { indexSourceRelations } from "@app-storyboard/core/source-relations";
import type { ProjectPlan } from "@app-storyboard/core/plan";
import type { ApplicationStructure } from "@app-storyboard/core/structure";

const normalize = (name: string) => name.trim().toLowerCase().replace(/[\s_-]+/g, " ");
const testSource = /(^|\/)(tests?|__tests__|fixtures|__fixtures__)(\/|$)/i;

/** 테스트 프리뷰와 동등한 화면을 표시하고, 소스의 기능·동선을 캡처 전에 고정한다. */
export function compileStructure(plan: ProjectPlan, analysis = indexSourceRelations(plan.projectPath,
  plan.inventory.files.filter(({ status, hash }) => status !== "excluded" || hash).map(({ path }) => path)),
  previous?: ApplicationStructure, affected: ReadonlySet<string> = new Set()): ApplicationStructure {
  const screens: ApplicationStructure["screens"] = Object.create(null);
  const features = new Map<string, ApplicationStructure["features"][number]>();
  const transitions = new Map<string, ApplicationStructure["transitions"][number]>();
  const targets = new Map(plan.targets.map((target) => [target.id, target]));
  const paths = new Map(plan.targets.filter(({ path, kind }) => path && kind === "route").map(({ path, id }) => [path, id]));
  const duplicates = new Map<string, { id: string; refs: Set<string> }[]>();
  const related = new Set<string>();
  const oldRelations = new Map(previous?.relations.map((relation) => [relation.id, relation]));
  const oldNodes = new Map(previous?.nodes.map((node) => [node.id, node]));
  const evidenceKey = ({ file, line, quote }: ProjectPlan["targets"][number]["evidence"][number]) => `${file}:${line}:${quote}`;

  for (const target of plan.targets) {
    const saved = !affected.has(target.id) && previous?.screens[target.id];
    const { entryId, relationIds, anchors } = saved ? { ...saved, anchors: saved.relationIds.flatMap((id) => {
      const relation = oldRelations.get(id);
      return relation?.kind === "enters" && relation.from === saved.entryId ? [relation.to] : [];
    }).sort() } : analysis.trace(target);
    const preview = Boolean(target.path && testSource.test(target.path) && target.evidence.length && target.evidence.every(({ file }) => testSource.test(file)));
    const refs = new Set(target.evidence.map(evidenceKey));
    const { visible, text, hidden } = target.expect;
    // 같은 라우트에 여러 곳에서 진입할 수 있으므로 원본과 표시 조건이 같은 화면을 한 번만 둔다.
    const key = JSON.stringify([target.kind, target.kind === "route" ? null : target.parentId, target.path, target.requiresAuth,
      [...target.preconditions].sort(), anchors,
      [...visible].sort(), [...text].sort(), [...hidden].sort()]);
    const options = duplicates.get(key) ?? [];
    const equivalent = anchors.length > 0 && visible.length + text.length > 0 &&
      options.find((item) => [...refs].some((ref) => item.refs.has(ref)));
    screens[target.id] = { entryId, relationIds, preview: preview || undefined, duplicateOf: equivalent ? equivalent.id : undefined };
    if (!equivalent) duplicates.set(key, [...options, { id: target.id, refs }]);
    for (const relationId of relationIds) related.add(relationId);
  }

  function add(from: string, to: string, label: string, role: ApplicationStructure["transitions"][number]["role"],
    source?: ApplicationStructure["transitions"][number]["source"]) {
    if (from === to || !screens[from] || !screens[to]) return;
    const id = JSON.stringify([from, to, role]);
    if (!transitions.has(id)) transitions.set(id, { id, from, to, label, role, source });
  }

  for (const journey of plan.journeys ?? []) {
    const id = "journey:" + normalize(journey.name);
    const members = [...new Set(journey.steps.flatMap(({ from, to }) => [from, to]))];
    if (members.length > 1) features.set(id, { id, name: journey.name, goal: journey.goal, targets: members });
    for (const { from, to, label, role, evidence } of journey.steps) {
      add(from, to, label, role, { file: evidence.file, line: evidence.line, column: 1, snippet: evidence.quote });
    }
  }
  const assigned = new Set([...features.values()].flatMap(({ targets }) => targets));
  for (const target of plan.targets) {
    if (target.parentId) add(target.parentId, target.id, "Contains", "hierarchy");
    if (assigned.has(target.id) || !target.group || target.kind === "component" || screens[target.id].preview || screens[target.id].duplicateOf) continue;
    const id = "feature:" + normalize(target.group);
    const feature = features.get(id) ?? { id, name: target.group, targets: [] };
    feature.targets.push(target.id);
    features.set(id, feature);
  }
  function ancestor(from: string, to: string) {
    const walked = new Set<string>();
    for (let parent = targets.get(from)?.parentId; parent && !walked.has(parent); parent = targets.get(parent)?.parentId) {
      if (parent === to) return true;
      walked.add(parent);
    }
    return false;
  }
  for (const scenario of plan.scenarios) {
    let from = paths.get(scenario.startUrl);
    for (const step of scenario.steps) {
      if (from) add(from, step.targetId, step.label, ancestor(from, step.targetId) ? "supporting" : "primary");
      from = step.targetId;
    }
  }
  const relations = [...related].flatMap((id) => analysis.relations.get(id) ?? oldRelations.get(id) ?? []);
  const nodeIds = new Set([...Object.values(screens).map(({ entryId }) => entryId), ...relations.flatMap(({ from, to }) => [from, to])]);
  return { files: Object.fromEntries(analysis.dependencies), navigation: analysis.navigation.length ? analysis.navigation : undefined,
    screens, relations, nodes: [...nodeIds].flatMap((id) => analysis.nodes.get(id) ?? oldNodes.get(id) ?? []),
    features: [...features.values()], transitions: [...transitions.values()] };
}
