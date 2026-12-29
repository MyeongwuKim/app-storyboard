import ts from "typescript";
import type { AnalysisRun, Screen } from "./result.js";
import type { createProjectCode } from "./project-code.js";
import { routeLocation } from "./router-location.js";

type State = Screen["instances"][number]["states"][number];
type Site = NonNullable<NonNullable<State["renderedComponents"]>["nodes"][number]["site"]>;
const id = (site: Site) => JSON.stringify([site.file, site.line, site.column]);
const restricted = /auth|login|logout|permission|session|role|token|cookie|secret|passw|email|code|key|redirect|callback|invite|payment|delete|admin|account|user/i;

/** 실제로 렌더한 호출점에서 URLSearchParams.get(...) ?? 기본값을 확인한다. 앱 코드는 실행하지 않는다. */
export function defaultEntry(project: ReturnType<typeof createProjectCode>, declarations: Map<string,ts.JsxOpeningLikeElement>, state: State,
    inventory?: AnalysisRun["routeInventory"]) {
  const url = new URL(state.url);
  const route = routeLocation(url, inventory);
  const keys = [...route.searchParams.keys()];
  if (!keys.length || !inventory?.paths.includes(route.pathname) || restricted.test(route.pathname) ||
      url.username || url.password || route.hash || route !== url && url.search ||
      keys.some(k => restricted.test(k) || !/^[\w-]+$/.test(k) || route.searchParams.getAll(k).length !== 1)) return;

  const nodes = state.renderedComponents?.nodes ?? [];
  for (const node of nodes) {
    const site = node.site;
    if (!site || !node.queryMatches) continue;
    const n = declarations.get(id(site));
    if (!n) continue;
    const optional = new Set<string>();
    for (const prop of n.attributes.properties) {
      if (!ts.isJsxAttribute(prop) || !prop.initializer || !ts.isJsxExpression(prop.initializer)) continue;
      const expr = prop.initializer.expression;
      if (!expr || !ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken) continue;
      const call = expr.left;
      if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression) ||
          call.expression.name.text !== "get" || call.arguments.length !== 1 || !ts.isStringLiteralLike(call.arguments[0])) continue;
      let receiver = call.expression.expression as ts.Expression;
      if (ts.isIdentifier(receiver)) {
        const decl = project.checker.getSymbolAtLocation(receiver)?.valueDeclaration;
        if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer || !(decl.parent.flags & ts.NodeFlags.Const)) continue;
        receiver = decl.initializer;
      }
      if (!ts.isNewExpression(receiver) || receiver.expression.getText() !== "URLSearchParams" ||
          receiver.arguments?.length !== 1 || !ts.isPropertyAccessExpression(receiver.arguments[0]) ||
          !/^(?:search|[a-zA-Z_$][\w$]*Search)$/.test(receiver.arguments[0].name.text) ||
          project.checker.getSymbolAtLocation(receiver.expression)?.declarations?.some(d=>!d.getSourceFile().isDeclarationFile)) continue;
      optional.add(call.arguments[0].text);
    }
    if (!keys.every(k => optional.has(k))) continue;
    route.search = "";
    if (route !== url) url.hash = route.pathname;
    return { url, site, matches: (frame: State["renderedComponents"]) =>
      frame?.nodes.some(n => n.queryMatches && n.site && id(n.site) === id(site)) };
  }
}
