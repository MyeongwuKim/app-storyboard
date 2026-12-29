import ts from "typescript";
import { resolveDeclaration, sourceLocation } from "./project-code.js";
import { routeDictionary } from "./route-inventory.js";
import type { WireframeRoute } from "./wireframe-routes.js";

function jsx(checker: ts.TypeChecker, node?: ts.Expression, depth = 0): ts.Expression | undefined {
  if (!node || depth > 8) return;
  if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) return node;
  if (ts.isParenthesizedExpression(node)) return jsx(checker, node.expression, depth + 1);
  if (!ts.isIdentifier(node)) return;
  const decl = resolveDeclaration(checker, node);
  if (decl && ts.isVariableDeclaration(decl) && (decl.parent.flags & ts.NodeFlags.Const))
    return jsx(checker, decl.initializer, depth + 1);
}

/** 선언형 라우트가 없을 때만 React 루트와 경로 사전의 단일 JSX 분기를 찾는다. */
export function indexRenderEntries(root: string, sources: ts.SourceFile[], checker: ts.TypeChecker, routes: Map<string, WireframeRoute>) {
  const dictionaries: Map<string, string>[] = [];
  const branches: ts.CaseClause[] = [];
  function add(path: string, node: ts.Expression, anchor: ts.Node) {
    routes.set(path, { path, source: sourceLocation(root, anchor), entries: [{ node }], parents: [] });
  }
  function inspect(node: ts.Node) {
    if (ts.isVariableDeclaration(node)) {
      const entries = routeDictionary(checker, node);
      if (entries) dictionaries.push(entries);
    }
    if (ts.isSwitchStatement(node) && /route/i.test(node.expression.getText())) {
      const owner = ts.findAncestor(node, ts.isFunctionLike);
      const name = owner && (ts.isVariableDeclaration(owner.parent) ? owner.parent.name : owner.name);
      if (name && /Fallback|Skeleton|Loading/.test(name.getText())) return;
      for (const clause of node.caseBlock.clauses) if (ts.isCaseClause(clause)) branches.push(clause);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "render" && !routes.size) {
      const tree = jsx(checker, node.arguments[0]);
      if (tree) add("/", tree, node);
    }
    ts.forEachChild(node, inspect);
  }
  for (const file of sources) inspect(file);
  if (!routes.size || dictionaries.length !== 1) return;
  const matches = new Map<string, ts.CaseClause[]>();
  for (const branch of branches) {
    if (!ts.isStringLiteralLike(branch.expression)) continue;
    const path = dictionaries[0].get(branch.expression.text);
    if (path && /^\/(?!\/)[\w./:-]+$/.test(path)) matches.set(path, [...matches.get(path) ?? [], branch]);
  }
  for (const [path, candidates] of matches) {
    if (candidates.length !== 1) continue;
    const clause = candidates[0];
    const body = clause.statements[0];
    const statements = body && ts.isBlock(body) ? body.statements : clause.statements;
    const returns = statements.filter(ts.isReturnStatement);
    const tree = returns.length === 1 && jsx(checker, returns[0].expression);
    if (tree) add(path, tree, clause.expression);
  }
}
