import { indexSourceRelations } from "@app-storyboard/core/source-relations";
import type { ProjectPlan } from "@app-storyboard/core/plan";
import { compileStructure } from "./application-structure.js";

type Tabs = NonNullable<NonNullable<ProjectPlan["structure"]>["navigation"]>;
const pathname = (path: string) => new URL(path, "http://localhost").pathname.replace(/\/+$/, "") || "/";
const belongsTo = (path: string, tab: string) => path === tab || tab !== "/" && path.startsWith(tab + "/");

/** 진입점의 확실한 라우트와 부모 관계만 따라가며 나머지 탭의 계획을 현재 실행에서 제외한다. */
export function scopePlan(plan: ProjectPlan, scope: readonly string[]) {
  if (!scope.length) return plan;
  const structure = plan.structure ?? compileStructure(plan);
  const navigation = structure.navigation ?? indexSourceRelations(plan.projectPath,
    plan.inventory.files.filter(({ status }) => status !== "excluded").map(({ path }) => path)).navigation;
  const requested = new Set(scope.map((value) => value.trim().toLowerCase()));
  const chosen = navigation.filter(({ path, label }) => requested.has(path.toLowerCase()) || requested.has(label.toLowerCase()));
  if (!chosen.length || scope.some((value) => !chosen.some(({ path, label }) =>
    [path.toLowerCase(), label.toLowerCase()].includes(value.trim().toLowerCase())))) {
    throw new Error("Unknown source navigation tab. Found: " + navigation.map(({ path, label }) => label + " (" + path + ")").join(", "));
  }
  const selected = new Set(chosen.map(({ path }) => path));
  const bySpecificity = [...navigation].sort((a, b) => b.path.length - a.path.length);
  const routes = new Map(plan.targets.map((target) => [target.id, target]));
  function tabFor(id: string) {
    const seen = new Set<string>();
    for (let target = routes.get(id); target && !seen.has(target.id); target = routes.get(target.parentId ?? "")) {
      seen.add(target.id);
      const route = target.path && pathname(target.path);
      const match = route && bySpecificity.find((tab) => belongsTo(route, tab.path));
      if (match) return match.path;
    }
  }
  const ids = new Set(plan.targets.filter(({ id }) => selected.has(tabFor(id) ?? "")).map(({ id }) => id));
  const outside = plan.targets.filter(({ id }) => !ids.has(id)).map(({ id }) => id);
  const starts = new Set(plan.targets.filter(({ id, path }) => ids.has(id) && path).map(({ path }) => pathname(path!)));
  for (const { path } of chosen) starts.add(path);
  const goodReplay = ({ startUrl, steps }: ProjectPlan["scenarios"][number]) =>
    starts.has(pathname(startUrl)) && steps.every(({ targetId }) => ids.has(targetId));
  const features = structure.features.map((feature) => ({ ...feature, targets: feature.targets.filter((id) => ids.has(id)) }))
    .filter(({ targets }) => targets.length);
  return {
    ...plan, targets: plan.targets.filter(({ id }) => ids.has(id)).map((target) =>
      target.parentId && !ids.has(target.parentId) ? { ...target, parentId: null } : target),
    diagnostics: plan.diagnostics?.filter((message) => !outside.some((id) => message.startsWith(id + ":") || message.startsWith(id + " · "))) ?? [],
    scenarios: plan.scenarios.filter(goodReplay), fixtures: plan.fixtures.filter(({ targetId }) => ids.has(targetId)),
    dataProfiles: plan.dataProfiles?.filter(({ targetId }) => ids.has(targetId)).map((profile) =>
      profile.scenario && !goodReplay(profile.scenario) ? { ...profile, scenario: null } : profile),
    journeys: plan.journeys?.map((journey) => ({ ...journey, steps: journey.steps.filter(({ from, to }) => ids.has(from) && ids.has(to)) }))
      .filter(({ steps }) => steps.length),
    structure: { ...structure, navigation, features,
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
  const navigation: Tabs = plan.structure?.navigation ?? [];
  if (!scope?.length) return navigation;
  const values = new Set(scope.map((value) => value.trim().toLowerCase()));
  return navigation.filter(({ path, label }) => values.has(path.toLowerCase()) || values.has(label.toLowerCase()));
}
