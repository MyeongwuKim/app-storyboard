import type { DataProfile, PlannedScenario, PlannedTarget, ProjectPlan } from "@app-storyboard/core/plan";
import { indexSourceRelations } from "@app-storyboard/core/source-relations";
import type { ApplicationStructure, GraphTransition, TransitionDraft } from "@app-storyboard/core/structure";
import { mountedScreenTransitions } from "@app-storyboard/core/transition-mounts";
import { compileStructure } from "./application-structure.js";

type Replay = NonNullable<GraphTransition["replay"]>[number];
type Evidence = PlannedTarget["evidence"][number];

const unresolved = "No source-backed click sequence with a destination assertion was found.";
const key = (from: string, to: string) => JSON.stringify([from, to]);
const location = ({ file, line, quote }: Evidence) => ({ file, line, column: 1, snippet: quote });

/** 같은 진입 화면에서 이어지는 자식 상태의 ID를 깊이에 관계없이 찾는다. */
export function targetBranch(targets: readonly PlannedTarget[], root: string) {
  const children = new Map<string, string[]>();
  for (const { id, parentId } of targets) if (parentId) children.set(parentId, [...(children.get(parentId) ?? []), id]);
  const branch = new Set([root]);
  for (const id of branch) for (const child of children.get(id) ?? []) branch.add(child);
  return branch;
}

/** 캡처 시나리오의 도착 조건으로 쓸 수 있는 화면이 실제로 보이는지 확인한다. */
export function executableScenario(scenario: PlannedScenario, targets: ReadonlyMap<string, PlannedTarget>) {
  return Boolean(scenario.id.trim() && scenario.steps.length && scenario.steps.length <= 12 && scenario.steps.every((step) =>
    targets.has(step.targetId) && step.selector.trim() && step.label.trim() &&
    [...step.expect.visible, ...step.expect.text].some((part) => part.trim())));
}

/** 화면 전환 그래프에 저장된 재생 절차를 실행기에서 사용하는 시나리오 목록으로 투영한다. */
export function graphReplays(plan: ProjectPlan): Replay[] {
  const replays = new Map<string, Replay>();
  for (const edge of plan.structure?.transitions ?? []) {
    for (const replay of edge.replay ?? []) replays.set(replay.id, replay);
  }
  return [...replays.values()];
}

/**
 * 소스 동선과 기존 재생 절차를 같은 화면 전환에 연결한다.
 * 이전 형식의 계획은 한 번만 가져오고, 이후 실행과 재저장은 그래프의 재생 절차를 사용한다.
 */
export function prepareTransitionGraph(plan: ProjectPlan, changes: { integrated?: TransitionDraft[]; profiles?: DataProfile[]; recovered?: PlannedScenario[];
  analysis?: ApplicationStructure["relationshipAnalysis"]; prepared?: boolean } = {}): ProjectPlan & { structure: ApplicationStructure } {
  const previous = plan.structure;
  const recompile = !previous || !changes.prepared && (!previous.files || previous.transitionGraph !== 1 || Boolean(changes.integrated?.length));
  const structure = recompile ? compileStructure(plan) : { ...previous };
  // 기존 전이와 코드는 보존하고, 탭 정보가 없는 이전 계획에만 소스에서 찾은 탭을 보충한다.
  if (!structure.navigation && plan.inventory?.files.length) {
    structure.navigation = indexSourceRelations(plan.projectPath,
      plan.inventory.files.filter(({ status }) => status !== "excluded").map(({ path }) => path)).navigation;
  }
  const analysis = changes.analysis ?? previous?.relationshipAnalysis ??
    { status: "pending", reviewed: [], pending: [] };
  const targets = new Map(plan.targets.map((target) => [target.id, target]));
  const routes = new Map(plan.targets.filter(({ path, kind }) => path && kind === "route").map(({ path, id }) => [path, id]));
  const edges = new Map<string, GraphTransition>();
  const hierarchy = new Map<string, GraphTransition>();
  const knownEdges = new Map<string, GraphTransition>();
  for (const entry of [...structure.transitions, ...(previous?.transitions ?? [])]) {
    const edge = { ...entry };
    if (!targets.has(edge.from) || !targets.has(edge.to)) continue;
    if (edge.role === "hierarchy") hierarchy.set(edge.id, edge);
    else {
      const pair = key(edge.from, edge.to);
      const saved = edges.get(pair);
      knownEdges.set(edge.id, edge);
      if (!saved) {
        edges.set(pair, edge);
        continue;
      }
      const prefer = edge.replay?.length || edge.flow?.length || edge.role === "primary" && saved.role !== "primary";
      const [winner, other] = prefer ? [edge, saved] : [saved, edge];
      if (other.replay?.length) {
        const owned = new Set(winner.replay?.map(({ id }) => id));
        winner.replay = [...other.replay.filter(({ id }) => !owned.has(id)), ...winner.replay ?? []];
      }
      edges.set(pair, winner);
    }
  }

  function connect(from: string, to: string, label: string, role: "primary" | "supporting") {
    if (from === to || !targets.has(from) || !targets.has(to)) return;
    const pair = key(from, to);
    const saved = edges.get(pair);
    if (saved) return saved;
    const edge: GraphTransition = { id: JSON.stringify([from, to, role]), from, to, label, role };
    edges.set(pair, edge);
    return edge;
  }

  function attachReplay(scenario: PlannedScenario, dataTargetId?: string) {
    if (!executableScenario(scenario, targets)) return;
    let from = dataTargetId ?? routes.get(scenario.startUrl);
    let destination: GraphTransition | undefined;
    const steps = scenario.steps.map((step) => {
      const to = targets.get(step.targetId)!;
      const edge = from && connect(from, to.id, step.label, to.parentId === from ? "supporting" : "primary");
      from = to.id;
      if (!edge) return step;
      destination = edge;
      edge.condition = { visible: step.expect.visible, hidden: step.expect.hidden, text: step.expect.text };
      return { ...step, transitionId: edge.id };
    });
    // 같은 화면이 유지되는 보조 재생도 이전 설정과 같이 실행한다.
    const replay = { ...scenario, steps, dataTargetId };
    if (!destination) {
      const to = steps.at(-1)!.targetId;
      const id = JSON.stringify([routes.get(scenario.startUrl) ?? to, to, "scenario", scenario.id]);
      destination = { id, from: routes.get(scenario.startUrl) ?? to, to, label: steps.at(-1)!.label, role: "supporting" };
      edges.set(id, destination);
    }
    for (const edge of edges.values()) {
      if (edge.replay?.some(({ id }) => id === scenario.id)) edge.replay = edge.replay.filter(({ id }) => id !== scenario.id);
    }
    destination.replay = [...(destination.replay ?? []), replay];
  }

  if (previous?.transitionGraph !== 1) {
    for (const scenario of plan.scenarios) attachReplay(scenario);
  }
  for (const scenario of changes.recovered ?? []) attachReplay(scenario);

  for (const draft of changes.integrated ?? []) {
    const edge = connect(draft.from, draft.to, draft.label, draft.surface === "screen" ? "primary" : "supporting");
    if (!edge) continue;
    const { surface, event, flow, evidence, operations, reason, navigationKind } = draft;
    const source = evidence[0] && location(evidence[0]);
    Object.assign(edge, { label: draft.label, surface, event, flow, evidence, source, operations,
      navigationKind: navigationKind ?? edge.navigationKind,
      role: surface === "screen" ? "primary" : "supporting",
      execution: { status: "unplanned", reason: reason ?? unresolved } });
    const scenario = draft.scenario;
    if (scenario?.steps.at(-1)?.targetId === edge.to &&
        (scenario.steps.at(-2)?.targetId ?? routes.get(scenario.startUrl)) === edge.from) attachReplay(scenario);
  }

  const profiles = changes.profiles ?? (previous?.transitionGraph === 1 ? [] : plan.dataProfiles ?? []);
  const profileTargets = new Set(profiles.filter(({ variant, scenario }) => variant === "populated" && scenario)
    .map(({ targetId }) => targetId));
  for (const edge of edges.values()) if (edge.replay && profileTargets.size) {
    edge.replay = edge.replay.filter(({ dataTargetId }) => !dataTargetId || !profileTargets.has(dataTargetId));
  }
  let addedTargets = false;
  for (const profile of profiles) {
    if (profile.variant !== "populated") continue;
    const from = targets.get(profile.targetId);
    if (!from) continue;
    const flow = profile.flow ?? [];
    const profileScenario = profile.scenario;
    const step = profileScenario?.steps.at(-1);
    const detailOperations = [...new Set(profile.links.filter(({ fromOperation, toOperation }) => fromOperation !== toOperation)
      .map(({ toOperation }) => toOperation))];
    const component = flow.filter(({ kind }) => kind === "component").at(-1);
    const event = flow.filter(({ kind }) => kind === "event").at(-1);
    const componentName = component?.name.match(/^[\w.$]+/)?.[0];
    let to = step?.targetId !== from.id ? targets.get(step?.targetId ?? "") : undefined;
    if (!to && component && componentName) {
      // 같은 컴포넌트를 다른 목록에서도 열 수 있으므로 출발 화면의 문맥으로 목적지를 찾는다.
      const match = [...targets.values()].find((target) => target.id !== from.id &&
        (target.kind === "overlay" || target.kind === "state") &&
        target.evidence.some(({ file, line, quote }) => file === component.evidence.file &&
          (Math.abs(line - component.evidence.line) <= 8 || quote.includes(componentName))));
      const local = [...edges.values()].find((edge) => edge.from === from.id && edge.to !== from.id &&
        (edge.operations?.some((operation) => detailOperations.includes(operation)) ||
          edge.flow?.some(({ name, kind }) => kind === "component" && name.split(/\W/, 1)[0] === componentName)));
      to = local && targets.get(local.to);
      if (match?.parentId === from.id) to ??= match;
      if (!to && event && detailOperations.length && component !== event) {
        const id = from.id + ":detail:" + componentName;
        const { visible = [], hidden = [], text = [] } = step?.expect ?? match?.expect ?? {};
        to = targets.get(id) ?? { id, title: match?.title ?? componentName, kind: match?.kind ?? "overlay",
          path: null, parentId: from.id, group: from.group, requiresAuth: from.requiresAuth,
          preconditions: [], expect: { visible, hidden, text }, evidence: [component.evidence, ...(match?.evidence ?? [])] };
        if (!targets.has(id)) {
          addedTargets = true;
          targets.set(id, to);
        }
      }
    }
    const edge = to && connect(from.id, to.id, step?.label ?? to.title, "primary");
    if (edge) {
      const evidence = [...new Map([...edge.evidence ?? [], ...flow.map((entry) => entry.evidence), ...profile.evidence]
        .map((entry) => [JSON.stringify(entry), entry])).values()];
      const condition = step?.expect && { visible: step.expect.visible, hidden: step.expect.hidden, text: step.expect.text };
      // 완결된 데이터 추적의 순서를 그대로 쓰고, 목록에서 끝난 설명은 기존 클릭·도착 흐름과 연결한다.
      const eventIndex = flow.findIndex(({ kind }) => kind === "event");
      const complete = eventIndex >= 0 && flow.slice(eventIndex + 1).some(({ kind }) => kind === "component" || kind === "route");
      const ordered = complete ? flow : [...flow, ...(edge.flow ?? [])];
      const points = new Set<string>();
      Object.assign(edge, { source: edge.source ?? (event && location(event.evidence)), evidence,
        flow: ordered.filter(({ kind, evidence: { file, line } }) => {
          const point = JSON.stringify([kind, file, line]);
          if (points.has(point)) return false;
          points.add(point);
          return true;
        }),
        operations: [...new Set([...(edge.operations ?? []), ...profile.fixtures.map(({ operation }) => operation)])],
        surface: to?.kind === "route" || detailOperations.length ? "screen" : edge.surface,
        condition: condition ?? edge.condition ?? to?.expect });
      if (edge.surface === "screen") edge.role = "primary";
    }
    if (profileScenario) {
      const steps = profileScenario.steps.map((item, index) => index === profileScenario.steps.length - 1 && item.targetId === from.id && to
        ? { ...item, targetId: to.id } : item);
      attachReplay({ ...profileScenario, steps }, from.id);
    }
  }

  const originalEdges = new Map([...edges.values()].map((edge) => [edge.id, edge]));
  const mounted = mountedScreenTransitions([...edges.values()], targets);
  const moves: { from: GraphTransition; to: GraphTransition; replay: Replay }[] = [];
  for (const owner of edges.values()) {
    owner.replay = owner.replay?.flatMap((replay) => {
      const steps = replay.steps.map((step) => {
        if (!step.transitionId) return step;
        const previous = knownEdges.get(step.transitionId);
        const edge = originalEdges.get(step.transitionId) ?? (previous && edges.get(key(previous.from, previous.to)));
        if (!edge || edge.to !== step.targetId) return;
        const source = !edge.surface && mounted.get(key(edge.from, edge.to));
        return { ...step, transitionId: source ? source.id : edge.id };
      });
      // 입력의 예전 ID는 같은 출발·도착이 남아 있을 때만 복구한다.
      if (!steps.every((step) => step !== undefined) || !executableScenario(replay, targets) ||
          replay.dataTargetId && !targets.has(replay.dataTargetId)) return [];
      const next = { ...replay, steps };
      const last = originalEdges.get(steps.at(-1)?.transitionId ?? "");
      if (last && last !== owner) moves.push({ from: owner, to: last, replay: next });
      return [next];
    });
  }
  for (const { from, to, replay } of moves) {
    from.replay = from.replay?.filter(({ id }) => id !== replay.id);
    to.replay = [...to.replay?.filter(({ id }) => id !== replay.id) ?? [], replay];
  }
  const replayed = new Map([...edges.values()].flatMap(({ replay }) => (replay ?? []).flatMap(({ steps }) =>
    steps.flatMap(({ transitionId, expect }) => transitionId ? [[transitionId, expect] as const] : []))));
  for (const edge of edges.values()) {
    const expect = replayed.get(edge.id);
    if (expect) {
      const { visible, hidden, text } = expect;
      edge.condition = { visible, hidden, text };
    }
    edge.condition ??= targets.get(edge.to)?.expect;
    edge.execution = expect || edge.replay?.length ? { status: "planned" } :
      { status: "unplanned", reason: edge.execution?.status === "unplanned" ? edge.execution.reason ?? unresolved : unresolved };
  }
  const targetList = [...targets.values()];
  const tabs = new Set(structure.navigation?.map(({ path }) => path));
  const sources = new Map<string, Set<string>>();
  for (const edge of edges.values()) {
    if (edge.surface !== "screen" || edge.navigationKind !== "entry" || !edge.evidence?.length) continue;
    const parents = sources.get(edge.to) ?? new Set<string>();
    parents.add(edge.from);
    sources.set(edge.to, parents);
  }
  // 출발점이 하나로 확인된 사용자 진입만 부모 계층을 보완한다. 탭과 순환 관계는 제외한다.
  let completedParents = false;
  for (const [index, target] of targetList.entries()) {
    const parents = sources.get(target.id);
    if (target.parentId || target.path && tabs.has(target.path) || target.kind === "component" || parents?.size !== 1) continue;
    const parent = [...parents][0];
    if (targetBranch([...targets.values()], target.id).has(parent)) continue;
    const updated = { ...target, parentId: parent };
    targets.set(target.id, updated);
    targetList[index] = updated;
    completedParents = true;
  }
  const updated = addedTargets || completedParents ? compileStructure({ ...plan, targets: targetList }) : structure;
  if (addedTargets || completedParents) {
    hierarchy.clear();
    for (const edge of updated.transitions.filter(({ role }) => role === "hierarchy")) hierarchy.set(edge.id, edge);
  }
  const result: ProjectPlan & { structure: ApplicationStructure } = { ...plan, targets: targetList, structure: { ...updated, overview: previous?.overview,
    relationshipAnalysis: analysis, transitionGraph: 1, transitions: [...hierarchy.values(), ...edges.values()] },
    dataProfiles: plan.dataProfiles?.map((profile) => ({ ...profile, scenario: null })) };
  result.scenarios = graphReplays(result).map(({ id, startUrl, requiresAuth, steps }) => ({
    id, startUrl, requiresAuth, steps: steps.map(({ targetId, selector, label, expect }) => ({ targetId, selector, label, expect })),
  }));
  return result;
}
