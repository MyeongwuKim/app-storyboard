import { getOperationAST, parse, stripIgnoredCharacters } from "graphql";
import type { NetworkSettings } from "./result.js";

/** 등록한 문서와 작업 이름에 일치하는 읽기 요청만 허용한다. */
export function graphqlReads(entries: NetworkSettings["allowGraphqlReads"], address: (value: string) => string) {
  const rules = entries.map((rule) => {
    const document = parse(rule.document);
    const selected = getOperationAST(document, rule.operationName);
    if (selected?.operation !== "query" || document.definitions.some((node) => node.kind === "OperationDefinition" && node.operation !== "query")) {
      throw new Error("GraphQL read rules must contain a confirmed query: " + rule.operationName);
    }
    return { url: address(rule.url), name: rule.operationName, document: stripIgnoredCharacters(rule.document) };
  });

  return (url: string, contentType: string | undefined, body: string | null) => {
    const matches = rules.filter((rule) => rule.url === url);
    if (!matches.length) return "No GraphQL test read rule matches this URL.";
    if (!body || body.length > 1_000_000 || contentType?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return "The GraphQL request body cannot be verified.";
    }
    try {
      const payload: unknown = JSON.parse(body);
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || !("query" in payload) || typeof payload.query !== "string") {
        return "The GraphQL document or operation could not be determined.";
      }
      const operation = "operationName" in payload ? payload.operationName : undefined;
      if (operation !== undefined && operation !== null && typeof operation !== "string") return "Invalid GraphQL operation name.";
      const document = parse(payload.query);
      const selected = getOperationAST(document, operation ?? undefined);
      if (!selected) return "The GraphQL document or operation could not be determined.";
      if (selected.operation !== "query" || document.definitions.some((node) => node.kind === "OperationDefinition" && node.operation !== "query")) {
        return "GraphQL mutations and subscriptions are blocked.";
      }
      if (!matches.some((rule) => rule.name === selected.name?.value && rule.document === stripIgnoredCharacters(payload.query as string))) {
        return "The GraphQL query or document is not registered.";
      }
    } catch {
      return "The GraphQL request is not a parseable JSON operation.";
    }
  };
}
