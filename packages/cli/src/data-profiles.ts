import { fixturePointer, validateResponseTypes } from "@app-storyboard/core/data-contracts";
import { materializeHttpRead } from "@app-storyboard/core/http-read";
import type { DataProfile } from "@app-storyboard/core/plan";
import { networkSettingsSchema } from "@app-storyboard/core/result";
import type { NetworkSettings } from "@app-storyboard/core/result";
import { loopbackReadUrl } from "@app-storyboard/core/structure";

type CompiledProfile = { profile: DataProfile; mocks: NetworkSettings["graphqlMocks"]; getMocks: NetworkSettings["mocks"] };

/** 에이전트의 JSON을 타입 및 목록·상세 연결 값과 대조한 뒤 실행할 로컬 읽기 규칙을 만든다. */
export function compileDataProfiles(projectPath: string, profiles: DataProfile[]) {
  const valid: CompiledProfile[] = [];
  const diagnostics: string[] = [];
  const seen = new Set<string>();
  for (const profile of profiles) {
    try {
      const key = JSON.stringify([profile.targetId, profile.variant]);
      if (seen.has(key)) throw new Error("A data variant was submitted twice.");
      if (!profile.fixtures.length || profile.fixtures.length > 12 ||
          ![...profile.expect.visible, ...profile.expect.text].some((value) => value.trim())) {
        throw new Error("A data variant needs a verified read and a positive UI assertion.");
      }
      const fixtures = profile.fixtures.map((fixture) => {
        const contract = profile.contracts.find(({ operation }) => operation === fixture.operation);
        if (!contract || fixture.json.length > 100_000 || (fixture.variables?.length ?? 0) > 10_000 ||
            (contract.responseAnchor ? !contract.responseType.trim() || contract.responseType.length > 18_000 : !/^[\w]+$/.test(contract.responseType)) ||
            !/^[\w./-]+$/.test(contract.responseFile) ||
            contract.responseFile.startsWith("/") || contract.responseFile.split("/").includes("..")) {
          throw new Error("Missing or invalid source contract for " + fixture.operation + ".");
        }
        const json = JSON.parse(fixture.json);
        const variables: unknown = fixture.variables === null ? undefined : JSON.parse(fixture.variables);
        if (variables !== undefined && (!variables || typeof variables !== "object" || Array.isArray(variables))) {
          throw new Error("GraphQL fixture variables must be a JSON object.");
        }
        const address = contract.get && materializeHttpRead(contract.get, variables as Record<string, unknown> | undefined);
        if (contract.get && !address) throw new Error("HTTP fixture variables must resolve the source URL exactly.");
        if (!contract.get && profile.variant !== "error" && (fixture.status !== 200 || !json?.data || json.errors)) {
          throw new Error("A successful data variant needs a GraphQL data envelope.");
        }
        if (profile.variant !== "error" && fixture.status !== 200) throw new Error("A successful variant needs HTTP 200.");
        return { contract, fixture, json, address, data: contract.get ? fixture.status === 200 ? json : undefined : json?.data, variables };
      });
      const typed = fixtures.filter(({ data }) => data !== undefined && !(profile.variant === "error" && data === null));
      if (profile.variant === "error" && fixtures.every(({ contract, fixture, json }) => fixture.status < 400 &&
        (contract.get || !Array.isArray(json?.errors) || !json.errors.length))) {
        throw new Error("An error variant needs a failed response.");
      }
      validateResponseTypes(projectPath, typed);
      const linksByItem = new Map<string, DataProfile["links"]>();
      for (const link of profile.links) {
        const key = JSON.stringify([link.fromOperation, link.fromPointer, link.toOperation]);
        const links = linksByItem.get(key) ?? [];
        links.push(link);
        linksByItem.set(key, links);
      }
      for (const links of linksByItem.values()) {
        const [{ fromOperation, fromPointer, toOperation }] = links;
        const consistent = fixtures.some((from) => {
          if (from.fixture.operation !== fromOperation) return false;
          const id = fixturePointer(from.json, fromPointer);
          return (typeof id === "string" || typeof id === "number") && fixtures.some((to) =>
            to.fixture.operation === toOperation && links.every(({ valueIn, toPointer }) =>
              fixturePointer(valueIn === "response" ? to.json : to.variables, toPointer) === id));
        });
        if (!consistent) throw new Error(fromOperation + " and " + toOperation + " do not share the referenced fixture ID.");
      }
      if (profile.variant === "empty" && !typed.length) throw new Error("Empty states need valid successful responses.");
      const network = networkSettingsSchema.parse({
        mocks: fixtures.filter(({ address }) => address).map(({ contract, fixture, json, address }) => ({
          url: contract.endpoint && loopbackReadUrl(contract.endpoint) ? new URL(address!, contract.endpoint).href : address,
          operation: contract.operation, status: fixture.status, json, generated: true, hold: profile.variant === "loading",
        })),
        graphqlMocks: fixtures.filter(({ contract }) => !contract.get).map(({ contract, fixture, json, variables }) => ({
          url: contract.endpoint ?? profile.endpoint, operationName: contract.operation, document: contract.document, status: fixture.status,
          json, variables, generated: true, hold: profile.variant === "loading",
        })),
      });
      valid.push({ profile, mocks: network.graphqlMocks, getMocks: network.mocks });
      seen.add(key);
    } catch (error) {
      diagnostics.push(`${profile.targetId} · ${profile.variant}: ${error instanceof Error ? error.message : "Invalid fixture."}`);
    }
  }
  return { valid, diagnostics };
}
