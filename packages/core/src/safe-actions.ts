import ts from "typescript";
import { functionNode, resolveDeclaration } from "./project-code.js";
import { importedName } from "./state-calls.js";

export function reactSetter(checker: ts.TypeChecker, call: ts.CallExpression) {
  const declaration = resolveDeclaration(checker, call.expression);
  if (!declaration || !ts.isBindingElement(declaration) || !ts.isArrayBindingPattern(declaration.parent) ||
      declaration.parent.elements[1] !== declaration) return false;
  const variable = declaration.parent.parent;
  return ts.isVariableDeclaration(variable) && variable.initializer && ts.isCallExpression(variable.initializer) &&
    importedName(checker, variable.initializer.expression, ["react"]) === "useState";
}

function literal(node: ts.Node) {
  return ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) ||
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind);
}

/** 이벤트의 본문이 단일 호출로 확인될 때만 반환한다. */
export function singleCall(fn: ts.FunctionLikeDeclaration) {
  const body = fn.body;
  if (!body) return;
  if (ts.isCallExpression(body)) return body;
  if (!ts.isBlock(body) || body.statements.length !== 1) return;
  const statement = body.statements[0];
  const expression = ts.isExpressionStatement(statement) || ts.isReturnStatement(statement) ? statement.expression : undefined;
  if (expression && ts.isCallExpression(expression)) return expression;
}

/** 닫힌 구문만 안전 동작으로 승인한다. 효과나 미해결 코드가 있는 렌더링은 실행하지 않는다. */
export function isLiteralStateAction(checker: ts.TypeChecker, fn: ts.FunctionLikeDeclaration) {
  const call = singleCall(fn);
  return Boolean(call && reactSetter(checker, call) && call.arguments.length === 1 && literal(call.arguments[0]));
}

export function renderRisk(checker: ts.TypeChecker, sources: readonly ts.SourceFile[]) {
  const handlers = new Set<ts.Node>();
  const projectSources = new Set(sources);
  for (const source of sources) {
    function collect(node: ts.Node) {
      if (ts.isJsxAttribute(node) && /^on[A-Z]/.test(node.name.getText()) && node.initializer &&
          ts.isJsxExpression(node.initializer) && node.initializer.expression) {
        const expression = node.initializer.expression;
        const fn = functionNode(expression) ?? functionNode(resolveDeclaration(checker, expression));
        if (fn) handlers.add(fn);
      }
      ts.forEachChild(node, collect);
    }
    collect(source);
  }
  let reason: string | undefined;
  function inspect(node: ts.Node) {
    if (reason || handlers.has(node)) return;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const name = node.moduleSpecifier.text;
      if (!name.startsWith(".") && !["react", "react-dom/client", "react-router", "react-router-dom"].includes(name)) {
        reason = "An external render dependency cannot be proven safe.";
      }
    }
    if (ts.isJsxSpreadAttribute(node) ||
        (ts.isJsxAttribute(node) && (/^on[A-Z]/.test(node.name.getText()) && node.name.getText() !== "onClick" ||
          ["ref", "dangerouslySetInnerHTML"].includes(node.name.getText())))) {
      reason = "A render prop or ancestor event cannot be proven safe.";
    }
    if (ts.isJsxAttribute(node) && node.name.getText() === "onClick" && node.parent.parent.tagName.getText() !== "button") {
      reason = "An ancestor interaction cannot be proven safe.";
    }
    if (ts.isNewExpression(node) || ts.isAwaitExpression(node) ||
        (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment)) {
      reason = "The render path contains an unconfirmed side effect.";
    }
    if (ts.isCallExpression(node)) {
      const e = node.expression;
      const domRoot = ts.isPropertyAccessExpression(e) && e.name.text === "getElementById" && e.expression.getText() === "document";
      const bootstrap = ts.isPropertyAccessExpression(e) && e.name.text === "render" && ts.isCallExpression(e.expression) &&
        importedName(checker, e.expression.expression, ["react-dom/client"]) === "createRoot";
      const useState = importedName(checker, e, ["react"]) === "useState";
      const local = functionNode(resolveDeclaration(checker, e));
      const approved = useState && (node.arguments.length === 0 || node.arguments.length === 1 && literal(node.arguments[0])) ||
        importedName(checker, e, ["react-dom/client"]) === "createRoot" ||
        ["useNavigate", "useParams"].includes(importedName(checker, e, ["react-router", "react-router-dom"]) ?? "") ||
        local && projectSources.has(local.getSourceFile()) && !handlers.has(local);
      if (!domRoot && !bootstrap && !approved) reason = "A render call or effect cannot be proven safe: " + e.getText();
    }
    ts.forEachChild(node, inspect);
  }
  for (const source of sources) inspect(source);
  return reason;
}
