import ts from "typescript";
import { functionNode, resolveDeclaration } from "./project-code.js";
import { importedName, resolveHookHandler } from "./state-calls.js";

export function reactSetter(checker: ts.TypeChecker, call: ts.CallExpression) {
  const declaration = resolveDeclaration(checker, call.expression);
  if (!declaration || !ts.isBindingElement(declaration) || !ts.isArrayBindingPattern(declaration.parent) ||
      declaration.parent.elements[1] !== declaration) return false;
  const variable = declaration.parent.parent;
  return ts.isVariableDeclaration(variable) && variable.initializer && ts.isCallExpression(variable.initializer) &&
    importedName(checker, variable.initializer.expression, ["react"]) === "useState";
}

/** 직접 대입 외에 배열·객체 구조 분해로 바뀌는 대상도 검사한다. */
function written(node: ts.Node) {
  let value = node;
  while (ts.isArrayLiteralExpression(value.parent) || ts.isPropertyAssignment(value.parent) ||
      ts.isObjectLiteralExpression(value.parent) || ts.isSpreadElement(value.parent) ||
      ts.isSpreadAssignment(value.parent) || ts.isShorthandPropertyAssignment(value.parent) ||
      ts.isParenthesizedExpression(value.parent) || ts.isNonNullExpression(value.parent) ||
      ts.isAsExpression(value.parent) || ts.isTypeAssertionExpression(value.parent)) value = value.parent;
  const parent = value.parent;
  return ts.isTaggedTemplateExpression(parent) || ts.isDeleteExpression(parent) || ts.isPostfixUnaryExpression(parent) ||
    ts.isPrefixUnaryExpression(parent) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator) ||
    ts.isBinaryExpression(parent) && parent.left === value && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
    (ts.isForInStatement(parent) || ts.isForOfStatement(parent)) && parent.initializer === value;
}

/** 훅의 반환 객체가 외부로 전달되거나 덮어써졌다면 최초 멤버를 클릭 근거로 삼지 않는다. */
export function readOnlyReceiver(checker: ts.TypeChecker, variable: ts.VariableDeclaration, hook: ts.FunctionLikeDeclaration) {
  const local = variable.name;
  const scope = ts.findAncestor(variable, ts.isFunctionLike);
  if (!scope || !ts.isIdentifier(local)) return false;
  const name = local.text;
  function usesReceiver(node: ts.Node): boolean {
    return node.kind === ts.SyntaxKind.ThisKeyword || !!ts.forEachChild(node, usesReceiver);
  }
  function escapes(node: ts.Node): boolean {
    if (ts.isIdentifier(node) && node !== local && node.text === name) {
      if (ts.isShorthandPropertyAssignment(node.parent)) return true;
      if (resolveDeclaration(checker, node) !== variable) return false;
      const property = node.parent;
      if (!ts.isPropertyAccessExpression(property) || property.expression !== node || written(property)) return true;
      // 같은 객체의 다른 메서드가 this를 통해 멤버를 바꾸거나 별칭을 만들 수 있다.
      let value: ts.Node = property;
      while (ts.isParenthesizedExpression(value.parent) || ts.isNonNullExpression(value.parent) ||
          ts.isAsExpression(value.parent) || ts.isTypeAssertionExpression(value.parent)) value = value.parent;
      if (ts.isCallExpression(value.parent) && value.parent.expression === value) {
        const member = ts.isIdentifier(property.name) && resolveHookHandler(checker, variable, property.name);
        return !member || usesReceiver(member.handler);
      }
    }
    return !!ts.forEachChild(node, escapes);
  }
  function replaced(node: ts.Node): boolean {
    if (ts.isIdentifier(node) && written(node)) {
      const declaration = ts.isShorthandPropertyAssignment(node.parent) ?
        checker.getShorthandAssignmentValueSymbol(node.parent)?.valueDeclaration : resolveDeclaration(checker, node);
      if (declaration && ts.isFunctionDeclaration(declaration)) return true;
    }
    return !!ts.forEachChild(node, replaced);
  }
  return !escapes(scope) && !replaced(hook);
}

function literal(node: ts.Node) {
  return ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) ||
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind);
}

/** 직접 넘긴 함수나 같은 파일의 const 함수가 인자·원시값 하나만 반환하는 경우에 한정한다. */
export function simpleReducer(checker: ts.TypeChecker, hook: ts.CallExpression, dispatch: ts.CallExpression | ts.NewExpression,
  forwardedBy?: ts.FunctionLikeDeclaration) {
  if (hook.arguments.length !== 2 || hook.arguments.some(ts.isSpreadElement) || !ts.isCallExpression(dispatch) ||
      dispatch.arguments.length > 1) return false;
  // 중첩 콜백의 지역 매개변수 읽기는 프로퍼티 접근이나 기본값 계산을 실행하지 않는다.
  const value = dispatch.arguments[0];
  if (value && !literal(value)) {
    if (!forwardedBy || !ts.isIdentifier(value)) return false;
    const binding = resolveDeclaration(checker, value);
    if (!forwardedBy.parameters.some(param => param === binding && ts.isIdentifier(param.name) &&
        !param.initializer && !param.dotDotDotToken)) return false;
  }
  let reducer = hook.arguments[0];
  if (ts.isIdentifier(reducer)) {
    const declaration = resolveDeclaration(checker, reducer);
    if (!declaration || !ts.isVariableDeclaration(declaration) || !(declaration.parent.flags & ts.NodeFlags.Const) ||
        !declaration.initializer || declaration.getSourceFile() !== hook.getSourceFile()) return false;
    reducer = declaration.initializer;
  }
  if (!(ts.isArrowFunction(reducer) || ts.isFunctionExpression(reducer)) || reducer.asteriskToken ||
      reducer.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) || reducer.parameters.length > 2 ||
      reducer.parameters.some(param => !ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken)) return false;
  let result: ts.Expression;
  if (ts.isBlock(reducer.body)) {
    const statements = reducer.body.statements;
    if (statements.length !== 1 || !ts.isReturnStatement(statements[0]) || !statements[0].expression) return false;
    result = statements[0].expression;
  } else result = reducer.body;
  while (ts.isParenthesizedExpression(result)) result = result.expression;
  return literal(result) || ts.isIdentifier(result) && reducer.parameters.some(p => resolveDeclaration(checker, result) === p);
}

/** 본문을 실행하기 전에 평가되는 기본값과 구조 분해의 계산된 키에서 부수 효과를 배제한다. */
export function staticParameters(fn: ts.FunctionLikeDeclaration) {
  function safe(param: ts.ParameterDeclaration | ts.BindingElement): boolean {
    if (param.initializer && !literal(param.initializer) && !ts.isIdentifier(param.initializer)) return false;
    if (ts.isBindingElement(param) && param.propertyName && ts.isComputedPropertyName(param.propertyName)) return false;
    return ts.isIdentifier(param.name) || param.name.elements.every(item => ts.isOmittedExpression(item) || safe(item));
  }
  return fn.parameters.every(safe);
}

/** 이벤트의 본문이 단일 호출로 확인될 때만 반환한다. */
export function singleCall(fn: ts.FunctionLikeDeclaration) {
  const body = fn.body;
  if (!body || !staticParameters(fn)) return;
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
