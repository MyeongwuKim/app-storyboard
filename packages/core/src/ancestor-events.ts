import ts from "typescript";
import { functionNode, projectFile, resolveDeclaration } from "./project-code.js";
import { resolveHookHandler } from "./state-calls.js";
import { reactSetter } from "./safe-actions.js";

/** 포인터 표시용 속성 하나만 변경하는 이벤트인지 확인한다. 임의 DOM 변경은 제외한다. */
function datasetMarker(fn: ts.FunctionLikeDeclaration | undefined) {
  if (!fn?.body || fn.parameters.length !== 1 || fn.parameters[0].initializer || !ts.isIdentifier(fn.parameters[0].name)) return false;
  const body = fn.body;
  const statement = ts.isBlock(body) && body.statements.length === 1 ? body.statements[0] : undefined;
  const operation = statement && ts.isExpressionStatement(statement) ? statement.expression : body;
  const target = ts.isDeleteExpression(operation) ? operation.expression :
    ts.isBinaryExpression(operation) && operation.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isStringLiteral(operation.right) ? operation.left : undefined;
  return !!target && ts.isPropertyAccessExpression(target) && target.name.text !== "__proto__" &&
    target.expression.getText() === fn.parameters[0].name.text + ".currentTarget.dataset";
}

/** 클릭 이후 CSS 전환이 끝나며 실행될 수 있는 함수는 조건 검사와 로컬 상태 갱신만 허용한다. */
function transitionHandler(root: string, checker: ts.TypeChecker, value: ts.Expression) {
  const declaration = resolveDeclaration(checker, value);
  const hook = resolveHookHandler(checker, declaration);
  const fn = hook?.handler ?? functionNode(value) ?? functionNode(declaration);
  if (!fn?.body || !projectFile(root, fn.getSourceFile().fileName) ||
      fn.parameters.some(param => !ts.isIdentifier(param.name) || param.initializer)) return false;
  function local(node: ts.Node): boolean {
    if (ts.isCallExpression(node)) return !!reactSetter(checker, node) && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]);
    if (ts.isBlock(node)) return node.statements.every(local);
    if (ts.isExpressionStatement(node)) return local(node.expression);
    if (ts.isIfStatement(node)) return local(node.expression) && local(node.thenStatement) && (!node.elseStatement || local(node.elseStatement));
    if (ts.isReturnStatement(node)) return !node.expression;
    if (ts.isBinaryExpression(node)) return [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]
      .includes(node.operatorToken.kind) && local(node.left) && local(node.right);
    if (ts.isPropertyAccessExpression(node)) return ts.isIdentifier(node.expression) && ["currentTarget", "target"].includes(node.name.text);
    return ts.isIdentifier(node) || ts.isStringLiteral(node);
  }
  return local(fn.body);
}

/** const 객체가 다른 곳으로 전달되거나 수정되면 초기 선언으로 실제 이벤트를 확정할 수 없다. */
function onlySpread(checker: ts.TypeChecker, variable: ts.VariableDeclaration) {
  if (!ts.isIdentifier(variable.name) || !(variable.parent.flags & ts.NodeFlags.Const) ||
      ts.getCombinedModifierFlags(variable) & ts.ModifierFlags.Export) return false;
  const name = variable.name;
  function escapes(node: ts.Node): boolean {
    if (ts.isIdentifier(node) && node !== name && node.text === name.text && !ts.isJsxSpreadAttribute(node.parent)) {
      return ts.isShorthandPropertyAssignment(node.parent) || resolveDeclaration(checker, node) === variable;
    }
    return !!ts.forEachChild(node, escapes);
  }
  return !escapes(variable.getSourceFile());
}

/** 마우스 재생에서 터치 이벤트는 발생하지 않는다. 스프레드가 가리키는 모든 반환 경로를 대조한다. */
export function createAncestorEvents(root: string, checker: ts.TypeChecker) {
  const verified = new Map<ts.JsxSpreadAttribute, boolean>();
  function events(object: ts.Expression): boolean {
    return ts.isObjectLiteralExpression(object) && object.properties.every(property => {
      if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) return false;
      const key = property.name.text;
      const value = property.initializer;
      if (/^onTouch(?:Start|Move|End|Cancel)(?:Capture)?$/.test(key)) return ts.isIdentifier(value) || !!functionNode(value);
      if (key === "onTransitionEnd") return transitionHandler(root, checker, value);
      return /^(?:onPointerDownCapture|onKeyDownCapture)$/.test(key) && datasetMarker(functionNode(value));
    });
  }
  function simpleReturn(statement: ts.Statement): boolean {
    if (ts.isBlock(statement)) return statement.statements.every(simpleReturn);
    if (ts.isIfStatement(statement)) {
      const condition = statement.expression;
      return (ts.isIdentifier(condition) || ts.isPrefixUnaryExpression(condition) &&
        condition.operator === ts.SyntaxKind.ExclamationToken && ts.isIdentifier(condition.operand)) &&
        simpleReturn(statement.thenStatement) && (!statement.elseStatement || simpleReturn(statement.elseStatement));
    }
    return ts.isReturnStatement(statement) && !!statement.expression && events(statement.expression);
  }
  function check(expression: ts.Expression) {
    if (ts.isIdentifier(expression)) {
      const variable = resolveDeclaration(checker, expression);
      return !!variable && ts.isVariableDeclaration(variable) && variable.getSourceFile() === expression.getSourceFile() &&
        !!variable.initializer && events(variable.initializer) && onlySpread(checker, variable);
    }
    if (!ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression)) return false;
    const resolved = resolveHookHandler(checker, resolveDeclaration(checker, expression.expression));
    const body = resolved?.handler.body;
    if (!resolved || !body || !projectFile(root, resolved.hook.getSourceFile().fileName) ||
        !projectFile(root, body.getSourceFile().fileName)) return false;
    return ts.isBlock(body) ? simpleReturn(body) : events(body);
  }
  return (spread: ts.JsxSpreadAttribute) => {
    if (!verified.has(spread)) verified.set(spread, check(spread.expression));
    return verified.get(spread) === true;
  };
}

/** 자식 클릭에서는 실행되지 않는 배경 전용 분기와 전파 중단만 허용한다. */
export function backdropOnly(attribute: ts.JsxAttribute) {
  const value = attribute.initializer;
  const fn = value && ts.isJsxExpression(value) && value.expression;
  if (!fn || !ts.isArrowFunction(fn) || fn.parameters.length !== 1 || !ts.isBlock(fn.body)) return false;
  const parameter = fn.parameters[0];
  if (!ts.isIdentifier(parameter.name) || parameter.initializer || parameter.dotDotDotToken) return false;
  const event = parameter.name.text;
  const member = (node: ts.Expression, name: string) => ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) && node.expression.text === event && node.name.text === name;
  return fn.body.statements.every(statement => {
    if (ts.isExpressionStatement(statement)) {
      const call = statement.expression;
      return ts.isCallExpression(call) && !call.arguments.length && member(call.expression, "stopPropagation");
    }
    if (!ts.isIfStatement(statement) || statement.elseStatement) return false;
    const condition = statement.expression;
    return ts.isBinaryExpression(condition) && condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
      member(condition.left, "target") && member(condition.right, "currentTarget");
  });
}
