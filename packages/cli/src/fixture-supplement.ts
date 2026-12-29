import type { DataProfile } from "@app-storyboard/core/plan";

/** 새 조회가 필요한 경우 기존에 검증한 합성 fixture와 ID 연결을 보존한다.
 * 새로운 응답은 별도 계약 검사와 전체 참조 관계 검증을 거쳐야 한다.
 */
export function mergeFixtureSupplement(base: DataProfile, addition: DataProfile, missing: ReadonlySet<string>): DataProfile {
  const unique = <T>(items: T[], key: (item: T) => string) => [...new Map(items.map((item) => [key(item), item])).values()];
  const fixtureKey = (fixture: DataProfile["fixtures"][number]) => JSON.stringify([fixture.operation, fixture.variables]);
  const retained = new Set(base.fixtures.map(fixtureKey));
  const newFixtures = addition.fixtures.filter((fixture) => !retained.has(fixtureKey(fixture)) || missing.has(fixture.operation));
  const replaced = new Set(newFixtures.map(fixtureKey));
  const operations = new Set([...base.fixtures, ...newFixtures].map(({ operation }) => operation));
  return { ...addition,
    fixtures: [...base.fixtures.filter((fixture) => !replaced.has(fixtureKey(fixture))), ...newFixtures],
    contracts: unique([...base.contracts, ...addition.contracts], ({ operation }) => operation).filter(({ operation }) => operations.has(operation)),
    links: unique([...base.links, ...addition.links], (link) => JSON.stringify(link)),
    evidence: unique([...base.evidence, ...addition.evidence], (item) => JSON.stringify(item)),
    flow: unique([...base.flow ?? [], ...addition.flow ?? []], (step) => JSON.stringify(step)),
    deferredOperations: [...new Set([...base.deferredOperations ?? [], ...addition.deferredOperations ?? []])],
    scenario: addition.scenario ?? base.scenario,
  };
}
