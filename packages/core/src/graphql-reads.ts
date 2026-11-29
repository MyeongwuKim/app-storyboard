import { getOperationAST, parse, stripIgnoredCharacters } from "graphql";
import type { NetworkSettings, ScreenNetwork } from "./result.js";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";

type Mock = NetworkSettings["graphqlMocks"][number];
type Decision = { operation?: string; read?: true; reason?: string; mock?: Mock; documentHash?: string };
type Outcome = NonNullable<ScreenNetwork["responses"]>[number]["outcome"];

/** 작업 이름과 GraphQL 문서가 모두 일치하는 로컬 읽기를 판정한다. Mock은 같은 읽기의 실제 전송보다 우선한다. */
export function graphqlReads(network: NetworkSettings, address: (value: string) => string) {
  const mockRules = network.graphqlMocks.map((rule) => ({ ...rule, mock: rule }));
  const rules = [...mockRules, ...network.allowGraphqlReads.map((rule) => ({ ...rule, mock: undefined }))].map((rule) => {
    const document = parse(rule.document);
    const selected = getOperationAST(document, rule.operationName);
    if (selected?.operation !== "query" || document.definitions.some((node) => node.kind === "OperationDefinition" && node.operation !== "query")) {
      throw new Error("GraphQL read rules must contain a confirmed query: " + rule.operationName);
    }
    return { url: address(rule.url), name: rule.operationName, document: stripIgnoredCharacters(rule.document), mock: rule.mock };
  });

  return (url: string, contentType: string | undefined, body: string | null): Decision => {
    const matches = rules.filter((rule) => rule.url === url);
    const noRule = "No GraphQL test read rule matches this URL.";
    if (!body || body.length > 1_000_000 || contentType?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return { reason: matches.length ? "The GraphQL request body cannot be verified." : noRule };
    }
    try {
      const payload = JSON.parse(body);
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || typeof payload.query !== "string") {
        return { reason: matches.length ? "The GraphQL document or operation could not be determined." : noRule };
      }
      const operationName = payload.operationName;
      if (operationName !== undefined && operationName !== null && typeof operationName !== "string") {
        return { reason: "Invalid GraphQL operation name." };
      }
      const document = parse(payload.query);
      const selected = getOperationAST(document, operationName ?? undefined);
      if (!selected) return { reason: "The GraphQL document or operation could not be determined." };
      const operation = selected.name?.value;
      if (selected.operation !== "query" || document.definitions.some((node) => node.kind === "OperationDefinition" && node.operation !== "query")) {
        return { operation, reason: "GraphQL mutations and subscriptions are blocked." };
      }
      const normalized = stripIgnoredCharacters(payload.query);
      const queryRules = matches.filter((rule) => rule.name === operation && rule.document === normalized);
      const generated = queryRules.filter(({ mock }) => mock?.generated)
        .sort((a, b) => Object.keys(b.mock?.variables ?? {}).length - Object.keys(a.mock?.variables ?? {}).length);
      const match = (generated.length ? generated : queryRules).find((rule) =>
        Object.entries(rule.mock?.variables ?? {}).every(([name, value]) =>
          payload.variables && typeof payload.variables === "object" && Object.hasOwn(payload.variables, name) &&
          isDeepStrictEqual(payload.variables[name], value)));
      const documentHash = createHash("sha256").update(normalized).digest("hex");
      return match ? { operation, read: true, mock: match.mock, documentHash } :
        { operation, read: true, documentHash, reason: generated.length ? "No generated GraphQL fixture matches the request variables." :
          matches.length ? "The GraphQL query or document is not registered." : noRule };
    } catch {
      return { reason: matches.length ? "The GraphQL request is not a parseable JSON operation." : noRule };
    }
  };
}

/** HTTP 상태와 GraphQL 오류 코드만 판정에 사용한다. 응답 데이터와 오류 문구를 진단에 전달하지 않는다. */
export function responseOutcome(status: number, graphql: boolean, body?: unknown): Outcome {
  if (status === 401 || status === 403) return "auth-error";
  if (status < 200 || status >= 300) return "http-error";
  if (!graphql) return "ok";
  if (!body || typeof body !== "object") return "graphql-error";
  const errors = "errors" in body && Array.isArray(body.errors) ? body.errors : [];
  if (errors.some((error) => ["UNAUTHENTICATED", "FORBIDDEN"].includes(error?.extensions?.code))) return "auth-error";
  return errors.length || !("data" in body) || !body.data || typeof body.data !== "object" || Array.isArray(body.data)
    ? "graphql-error" : "ok";
}
