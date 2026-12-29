import type { GraphTransition } from "@app-storyboard/core/structure";
import type { ProjectPlan } from "@app-storyboard/core/plan";
import type { NetworkSettings } from "@app-storyboard/core/result";

/** 기존 계획의 동작 설명은 그래프에 보존하고 실제 요청과 비교할 수 있는 조회명만 재생 조건으로 사용한다. */
export function plannedReads(plan: ProjectPlan, network?: NetworkSettings) {
  const declared = new Set(plan.dataProfiles?.flatMap(profile => [
    ...profile.fixtures.map(fixture => fixture.operation), ...profile.deferredOperations ?? [],
  ]));
  for (const mock of network?.mocks ?? []) if (mock.operation) declared.add(mock.operation);
  for (const rule of [...network?.graphqlMocks ?? [], ...network?.allowGraphqlReads ?? []]) declared.add(rule.operationName);

  // 응답이나 계약을 찾지 못한 GraphQL 식별자와 GET 경로도 누락으로 판정해야 한다.
  return (edge: GraphTransition) => edge.operations?.filter(name =>
    declared.has(name) || name.startsWith("GET /") || /^[_a-zA-Z]\w*(?:\.[_a-zA-Z]\w*)*$/.test(name) ||
    edge.flow?.some(step => step.kind === "api" && step.name === name));
}
