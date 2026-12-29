import { relative } from "node:path";
import ts from "typescript";
import { acquireAuthentication, localAuthUrl } from "@app-storyboard/core/auth-browser";
import type { AuthConnection, AuthEndpoint } from "@app-storyboard/core/auth-browser";
import { indexDataContracts } from "@app-storyboard/core/data-contracts";
import type { NetworkSettings } from "@app-storyboard/core/result";
import type { InventorySource } from "./inventory.js";

type Options = Parameters<typeof acquireAuthentication>[0] & { appDirectory: string };
type Source = { path: string; content: string };
export type ApprovedAuthApi = { url: string; graphql: boolean };

function appSources(options: Options, sources: InventorySource[]): Source[] {
  const folder = relative(options.projectPath, options.appDirectory).replaceAll("\\", "/");
  return sources.filter(({ file }) => (!folder || file.path.startsWith(folder + "/")) &&
    /\.[cm]?[jt]sx?$/.test(file.path) && !/(?:^|\/)(?:tests?|fixtures)(?:\/|\.)/.test(file.path))
    .map(({ file, content }) => ({ path: file.path, content }));
}

/** 소스에서 풀 수 있는 로컬 fetch 주소를 찾는다. 브라우저가 발견한 실제 요청이 있으면 그 요청을 우선한다. */
function sourceEndpoints(options: Options, files: Source[], env: Record<string, unknown>, connection: AuthConnection) {
  const endpoints = new Map<string, AuthEndpoint>();
  for (const { path, content } of files) {
    if (!/\bfetch\s*\(/.test(content)) continue;
    const file = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
    const constants = new Map(file.statements.flatMap((node) => ts.isVariableStatement(node) && node.declarationList.flags & ts.NodeFlags.Const
      ? node.declarationList.declarations.flatMap(({ name, initializer }) => ts.isIdentifier(name) && initializer ? [[name.text, initializer] as const] : []) : []));
    function literal(node: ts.Expression, depth = 0): string | undefined {
      if (depth > 8) return;
      const part = (expression: ts.Expression) => literal(expression, depth + 1);
      if (ts.isStringLiteralLike(node)) return node.text;
      if (ts.isIdentifier(node)) { const value = constants.get(node.text); return value && part(value); }
      if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return part(node.expression);
      const key = /^import\.meta\.env\??\.([\w]+)$/.exec(node.getText(file))?.[1];
      if (key) return typeof env[key] === "string" ? env[key] : undefined;
      if (ts.isTemplateExpression(node)) {
        let value = node.head.text;
        for (const span of node.templateSpans) {
          const next = part(span.expression);
          if (next === undefined) return;
          value += next + span.literal.text;
        }
        return value;
      }
      if (ts.isBinaryExpression(node)) {
        const left = part(node.left);
        if (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return left ?? part(node.right);
        if (node.operatorToken.kind === ts.SyntaxKind.BarBarToken) return left || part(node.right);
        const right = part(node.right);
        if (node.operatorToken.kind === ts.SyntaxKind.PlusToken && left !== undefined && right !== undefined) return left + right;
      }
    }
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && /^(?:window\.)?fetch$/.test(node.expression.getText(file)) && node.arguments[0]) {
        const value = literal(node.arguments[0]);
        const url = value && localAuthUrl(value, options.server);
        const init = node.arguments[1]?.getText(file) ?? "";
        const method = /\bmethod\s*:\s*["'](POST|GET|PUT|PATCH|DELETE)["']/i.exec(init)?.[1].toUpperCase();
        if (url && method === "POST" && (url.origin !== options.server.origin || connection.proxy?.(url) !== undefined) &&
            /(?:auth|login|sign|session|token|graphql)/i.test(url.pathname + path)) {
          const headers = /application\/json/i.test(init) ? ["content-type"] : [];
          endpoints.set(url.href, { url: url.href, method, headers, credentials: /credentials\s*:\s*["']include["']/i.test(init) });
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  return [...endpoints.values()].slice(0, 8);
}

/** 연결 감지는 브라우저의 시험 제출과 소스에 한정하며, 계정 입력이나 인증 요청을 전송하지 않는다. */
export async function authenticationEndpoints(options: Options, entry: string, connection: AuthConnection,
  sources: InventorySource[], env: Record<string, unknown>, configured: readonly string[]) {
  let observed: AuthEndpoint[] = [];
  await acquireAuthentication(options, { entry, protectedPaths: [], connection, approve: async () => false,
    credentials: { identifier: "", password: "" }, inspect: (requests) => { observed = requests; } });
  const explicit = configured.map((url) => ({ url: new URL(url, options.server).href, method: "POST", headers: ["content-type"] }));
  const endpoints = new Map<string, AuthEndpoint>();
  const inferred = observed.length ? [] : sourceEndpoints(options, appSources(options, sources), env, connection);
  for (const endpoint of [...explicit, ...inferred, ...observed]) endpoints.set(endpoint.method + " " + endpoint.url, endpoint);
  return [...endpoints.values()].slice(0, 8);
}

/** 승인된 GraphQL 주소에서 소스가 확인된 query만 기존 읽기 허용 목록에 추가한다. */
export function sessionReadNetwork(options: Options, apis: readonly ApprovedAuthApi[], sources: InventorySource[], connection: AuthConnection): NetworkSettings {
  const endpoints = apis.filter(({ url, graphql }) => {
    const address = localAuthUrl(url);
    if (!graphql || !address) return false;
    const target = address.origin === options.server.origin ? connection.proxy?.(address) : undefined;
    return target === undefined ? address.origin !== options.server.origin : Boolean(target && localAuthUrl(target.href));
  });
  if (!endpoints.length) return options.network;
  const contracts = indexDataContracts(appSources(options, sources), options.projectPath);
  const reads = endpoints.flatMap(({ url }) => [...contracts.values()].flatMap(({ operation, document, endpoint, get }) =>
    get || !document || endpoint && URL.parse(endpoint, url)?.href !== url ? [] : [{ url, operationName: operation, document }]));
  return reads.length ? { ...options.network, allowGraphqlReads: [...options.network.allowGraphqlReads, ...reads] } : options.network;
}

/** 워크스페이스 패키지에서 API 개발 서버 실행 후보를 찾아 안내에 사용한다. */
export function apiStartHints(sources: InventorySource[]) {
  const frameworks = ["@apollo/server", "graphql-yoga", "express", "fastify", "@nestjs/core", "koa", "hono", "@hapi/hapi"];
  return sources.flatMap(({ file, content }) => {
    if (!/(?:^|\/)package\.json$/.test(file.path)) return [];
    try {
      const { dependencies, devDependencies, scripts } = JSON.parse(content);
      if (!scripts || !frameworks.some((name) => dependencies?.[name] || devDependencies?.[name])) return [];
      return Object.keys(scripts).filter((name) => /^(?:dev:local|local|dev|start:dev)$/.test(name)).sort().slice(0, 2)
        .map((name) => `Run the ${name} script in ${file.path.replace(/(?:^|\/)package\.json$/, "") || "."} after selecting a test environment.`);
    } catch { return []; }
  }).slice(0, 4);
}
