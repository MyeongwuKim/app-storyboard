import { routeLocation } from "@app-storyboard/core/router-location";
import { indexSourceRelations } from "@app-storyboard/core/source-relations";
import type { ProjectPlan, PlannedTarget } from "@app-storyboard/core/plan";
import { compileStructure } from "./application-structure.js";

type Tabs = NonNullable<NonNullable<ProjectPlan["structure"]>["navigation"]>;
const pathname = (path: string) => routeLocation(new URL(path, "http://localhost")).pathname.replace(/\/+$/, "") || "/";
const belongsTo = (path: string, tab: string) => path === tab || tab !== "/" && path.startsWith(tab + "/");

/** 선택한 탭의 하위 화면과 소스에서 연결된 비탭 목적지를 포함한다. */
export function scopedTargetIds(targets: PlannedTarget[], navigation: Tabs, scope: readonly string[],
  transitions: NonNullable<ProjectPlan["structure"]>["transitions"] = []) {
  const requested = new Set(scope.map((value) => value.trim().toLowerCase()));
  const selected = new Set(navigation.filter(({ path, label }) => requested.has(path.toLowerCase()) ||
    requested.has(label.toLowerCase())).map(({ path }) => path));
  const ordered = [...navigation].sort((a, b) => b.path.length - a.path.length);
  const owner = (path: string) => ordered.find((tab) => belongsTo(pathname(path), tab.path))?.path;
  const ids = new Set(targets.filter(({ path }) => path && selected.has(owner(path) ?? "")).map(({ id }) => id));
  const byId = new Map(targets.map((target) => [target.id, target]));
  let size = -1;
  while (size !== ids.size) {
    size = ids.size;
    for (const { id, parentId, path } of targets) if (parentId && ids.has(parentId) &&
      (!path || !owner(path) || selected.has(owner(path)!))) ids.add(id);
    for (const edge of transitions) {
      if (!ids.has(edge.from) || edge.role === "hierarchy" || edge.navigationKind === "tab-switch" || edge.navigationKind === "return") continue;
      const target = byId.get(edge.to);
      const tab = target?.path && owner(target.path);
      if (target && (!tab || selected.has(tab))) ids.add(target.id);
    }
  }
  return ids;
}

/** 내비게이션이 없으면 기본 라우터 진입점으로 사용 가능한 원본 라우트를 고른다. */
function routeRoot(plan: ProjectPlan): Tabs {
  const routes = plan.targets.filter(({ kind, parentId, path, evidence }) => kind === "route" && !parentId &&
    path && !/[:*]/.test(path) && evidence.length > 0);
  const entry = routes.find(({ path }) => path === "/") ?? routes[0];
  return entry ? [{ path: entry.path!, label: entry.title, evidence: entry.evidence[0] }] : [];
}

/** 진입점의 확실한 라우트와 부모 관계만 따라가며 나머지 탭의 계획을 현재 실행에서 제외한다. */
export function scopePlan(plan: ProjectPlan, scope: readonly string[]) {
  if (!scope.length) return plan;
  const structure = plan.structure ?? compileStructure(plan);
  const tabs = structure.navigation ?? indexSourceRelations(plan.projectPath,
    plan.inventory.files.filter(({ status }) => status !== "excluded").map(({ path }) => path)).navigation;
  const navigation = tabs.length ? tabs : routeRoot(plan);
  const requested = new Set(scope.map((value) => value.trim().toLowerCase()));
  const chosen = navigation.filter(({ path, label }) => requested.has(path.toLowerCase()) || requested.has(label.toLowerCase()));
  if (!chosen.length || scope.some((value) => !chosen.some(({ path, label }) =>
    [path.toLowerCase(), label.toLowerCase()].includes(value.trim().toLowerCase())))) {
    throw new Error("Unknown source navigation tab. Found: " + navigation.map(({ path, label }) => label + " (" + path + ")").join(", "));
  }
  const ids = scopedTargetIds(plan.targets, navigation, scope, structure.transitions);
  const outside = plan.targets.filter(({ id }) => !ids.has(id)).map(({ id }) => id);
  const starts = new Set(plan.targets.filter(({ id, path }) => ids.has(id) && path).map(({ path }) => pathname(path!)));
  for (const { path } of chosen) starts.add(path);
  const goodReplay = ({ startUrl, steps }: ProjectPlan["scenarios"][number]) =>
    starts.has(pathname(startUrl)) && steps.every(({ targetId }) => ids.has(targetId));
  const features = structure.features.map((feature) => ({ ...feature, targets: feature.targets.filter((id) => ids.has(id)) }))
    .filter(({ targets }) => targets.length);
  const rootFiles = plan.inventory?.rootReviewFiles;
  const scopedFiles = chosen.every(({ path }) => rootFiles?.[path]) ?
    [...new Set(chosen.flatMap(({ path }) => rootFiles![path]))] : undefined;
  return {
    ...plan, inventory: plan.inventory && { ...plan.inventory, scopedFiles }, targets: plan.targets.filter(({ id }) => ids.has(id)).map((target) =>
      target.parentId && !ids.has(target.parentId) ? { ...target, parentId: null } : target),
    diagnostics: plan.diagnostics?.filter((message) => !outside.some((id) => message.startsWith(id + ":") || message.startsWith(id + " · "))) ?? [],
    scenarios: plan.scenarios.filter(goodReplay), fixtures: plan.fixtures.filter(({ targetId }) => ids.has(targetId)),
    dataProfiles: plan.dataProfiles?.filter(({ targetId }) => ids.has(targetId)).map((profile) =>
      profile.scenario && !goodReplay(profile.scenario) ? { ...profile, scenario: null } : profile),
    journeys: plan.journeys?.map((journey) => ({ ...journey, steps: journey.steps.filter(({ from, to }) => ids.has(from) && ids.has(to)) }))
      .filter(({ steps }) => steps.length),
    structure: { ...structure, navigation, features,
      relationshipAnalysis: structure.relationshipAnalysis && {
        ...structure.relationshipAnalysis,
        reviewed: structure.relationshipAnalysis.reviewed.filter((id) => ids.has(id)),
        pending: structure.relationshipAnalysis.pending.filter((id) => ids.has(id)),
        status: structure.relationshipAnalysis.pending.some((id) => ids.has(id)) ? "partial" :
          plan.inventory.files.some(({ status, path }) => status === "unanalyzed" && (!scopedFiles || scopedFiles.includes(path))) ? "partial" : "complete",
      },
      screens: Object.fromEntries(Object.entries(structure.screens).filter(([id]) => ids.has(id)).map(([id, screen]) =>
        [id, screen.duplicateOf && !ids.has(screen.duplicateOf) ? { ...screen, duplicateOf: undefined } : screen])),
      transitions: structure.transitions.filter(({ from, to }) => ids.has(from) && ids.has(to)).map((edge) =>
        ({ ...edge, replay: edge.replay?.filter(goodReplay) })),
      overview: structure.overview && { features: structure.overview.features.map((feature) =>
        ({ ...feature, targets: feature.targets.filter((id) => ids.has(id)) })).filter(({ targets }) => targets.length),
        milestones: structure.overview.milestones?.filter((id) => ids.has(id)) },
    },
  } satisfies ProjectPlan;
}

/** 실행할 탭의 시작 URL과 실행 가능한 관련 문서 경로를 분리한다. */
export function tabEntries(plan: ProjectPlan, scope?: readonly string[]) {
  const navigation: Tabs = plan.structure?.navigation?.length ? plan.structure.navigation : routeRoot(plan);
  if (!scope?.length) return navigation;
  const values = new Set(scope.map((value) => value.trim().toLowerCase()));
  return navigation.filter(({ path, label }) => values.has(path.toLowerCase()) || values.has(label.toLowerCase()));
}
