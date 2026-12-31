import ts from "typescript";
import { functionNode, resolveDeclaration } from "./project-code.js";

/** import 별칭과 namespace 접근을 원래 패키지의 export 이름으로 해석한다. */
export function importedName(checker: ts.TypeChecker, expression: ts.Node, packages: readonly string[]) {
  const symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expression) ? expression.expression : expression);
  for (const node of symbol?.declarations ?? []) {
    const imported = ts.isImportSpecifier(node) ? node.parent.parent.parent :
      ts.isNamespaceImport(node) ? node.parent.parent : ts.isImportClause(node) ? node.parent : undefined;
    if (!imported || !ts.isImportDeclaration(imported) || !ts.isStringLiteral(imported.moduleSpecifier) ||
        !packages.includes(imported.moduleSpecifier.text)) continue;
    if (ts.isImportSpecifier(node)) return node.propertyName?.text ?? node.name.text;
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  }
}

const storePackages = ["zustand", "zustand/vanilla"];

function zustandInitializer(checker: ts.TypeChecker, expression: ts.Expression | undefined) {
  if (!expression || !ts.isCallExpression(expression)) return;
  const factory = ts.isCallExpression(expression.expression) ? expression.expression.expression : expression.expression;
  return ["create", "createStore"].includes(importedName(checker, factory, storePackages) ?? "")
    ? functionNode(expression.arguments[0]) : undefined;
}

/** 선언이 Zustand의 store 생성 호출로 연결되는지 확인한다. */
export function isStoreDeclaration(checker: ts.TypeChecker, declaration: ts.Node | undefined) {
  return Boolean(declaration && ts.isVariableDeclaration(declaration) && zustandInitializer(checker, declaration.initializer));
}

/** 함수의 몸체가 하나의 명시적 반환값을 확정할 수 있는 좁은 경우를 해석한다. */
export function returnedExpression(node: ts.FunctionLikeDeclaration) {
  if (!node.body) return;
  let result: ts.Expression | undefined;
  if (ts.isBlock(node.body)) {
    const returns = node.body.statements.filter(ts.isReturnStatement);
    // 조건문·예외 처리 안에서 먼저 반환하는 경로가 있으면 마지막 반환값만 신뢰할 수 없다.
    function alternate(child: ts.Node): boolean {
      return child !== returns[0] && !ts.isFunctionLike(child) &&
        (ts.isReturnStatement(child) || Boolean(ts.forEachChild(child, alternate)));
    }
    if (returns.length !== 1 || alternate(node.body)) return;
    result = returns[0].expression;
  } else result = node.body;
  while (result && ts.isParenthesizedExpression(result)) result = result.expression;
  return result;
}

/** 반환 객체의 축약 속성도 원 선언에서 React useCallback의 실제 함수까지 추적한다. */
function hookCallback(checker: ts.TypeChecker, expression: ts.Expression, declaration = resolveDeclaration(checker, expression)) {
  const init = declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : expression;
  if (declaration && ts.isVariableDeclaration(declaration) && !(declaration.parent.flags & ts.NodeFlags.Const)) return;
  if (init && ts.isCallExpression(init) && importedName(checker, init.expression, ["react"]) === "useCallback") {
    return functionNode(init.arguments[0]);
  }
  return functionNode(expression) ?? functionNode(declaration);
}

/** Zustand 선택자가 단일 이름의 액션을 가리키면 정의를 반환한다. 계산된 선택은 경계로 유지한다. */
export function resolveStoreAction(checker: ts.TypeChecker, declaration: ts.Node | undefined) {
  if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer || !ts.isCallExpression(declaration.initializer)) return;
  const call = declaration.initializer;
  const store = resolveDeclaration(checker, call.expression);
  const initializer = store && ts.isVariableDeclaration(store) ? zustandInitializer(checker, store.initializer) : undefined;
  if (!initializer) return;
  const selector = functionNode(call.arguments[0]);
  const selected = selector && returnedExpression(selector);
  const state = returnedExpression(initializer);
  if (!selected || !ts.isPropertyAccessExpression(selected) || !selector?.parameters[0] ||
      selected.expression.getText() !== selector.parameters[0].name.getText() || !state || !ts.isObjectLiteralExpression(state)) {
    return { action: undefined };
  }
  const property = state.properties.find((candidate) => candidate.name?.getText().replace(/^['"]|['"]$/g, "") === selected.name.text);
  // 보드에서는 상태를 읽은 선택자와 같은 store의 set 호출을 대조한다.
  return { action: functionNode(property), setter: initializer.parameters[0], field: selected.name.text };
}

/** 실제 React useReducer의 두 번째 반환값만 dispatch로 식별한다. 실행 허용은 별도로 판단한다. */
export function reducerDispatch(checker: ts.TypeChecker, declaration: ts.Node | undefined) {
  if (!declaration || !ts.isBindingElement(declaration) || declaration.initializer || declaration.dotDotDotToken ||
      !ts.isIdentifier(declaration.name) || !ts.isArrayBindingPattern(declaration.parent) ||
      declaration.parent.elements[1] !== declaration) return;
  const variable = declaration.parent.parent;
  if (!ts.isVariableDeclaration(variable) || !(variable.parent.flags & ts.NodeFlags.Const) ||
      !variable.initializer || !ts.isCallExpression(variable.initializer)) return;
  const callee = variable.initializer.expression;
  if (!ts.isIdentifier(callee) && !(ts.isPropertyAccessExpression(callee) && callee.name.text === "useReducer" &&
      ts.isIdentifier(callee.expression) && checker.getSymbolAtLocation(callee.expression)?.declarations?.some(
        d => ts.isNamespaceImport(d) || ts.isImportClause(d)))) return;
  if (importedName(checker, callee, ["react"]) === "useReducer") return variable.initializer;
}

export const unverifiedReducer = "React useReducer dispatch. Reducer purity could not be verified.";

/** Zustand의 생성자 첫 파라미터나 React useState의 두 번째 반환값은 상태 갱신이다. */
export function isStateUpdate(checker: ts.TypeChecker, declaration: ts.Node | undefined) {
  if (!declaration) return false;
  if (ts.isParameter(declaration) && ts.isFunctionLike(declaration.parent) && declaration.parent.parameters[0] === declaration) {
    const parent = declaration.parent.parent;
    return ts.isCallExpression(parent) && zustandInitializer(checker, parent) === declaration.parent;
  }
  if (ts.isBindingElement(declaration) && ts.isArrayBindingPattern(declaration.parent) && declaration.parent.elements[1] === declaration) {
    const variable = declaration.parent.parent;
    return ts.isVariableDeclaration(variable) && variable.initializer && ts.isCallExpression(variable.initializer) &&
      importedName(checker, variable.initializer.expression, ["react"]) === "useState";
  }
  return false;
}

/** 알림 표시용 타이머는 로컬 핸들을 비우거나 리터럴 UI 상태만 바꾸는 모든 중첩 콜백을 확인한다. */
export function stateTimer(checker: ts.TypeChecker, assignment: ts.BinaryExpression) {
  if (!ts.isIdentifier(assignment.left) || assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false;
  const handle = resolveDeclaration(checker, assignment.left);
  if (!handle || !ts.isVariableDeclaration(handle) || !(handle.parent.flags & ts.NodeFlags.Let) ||
      handle.initializer?.kind !== ts.SyntaxKind.NullKeyword || handle.getSourceFile() !== assignment.getSourceFile() ||
      !ts.isExternalModule(handle.getSourceFile()) || ts.getCombinedModifierFlags(handle) & ts.ModifierFlags.Export) return false;
  function globalTimer(expression: ts.Expression, name: string) {
    return ts.isIdentifier(expression) && expression.text === name &&
      !!resolveDeclaration(checker, expression)?.getSourceFile().hasNoDefaultLib;
  }
  function timer(node: ts.Expression): boolean {
    if (!ts.isCallExpression(node) || !globalTimer(node.expression, "setTimeout") || node.arguments.length !== 2) return false;
    const [callback, delay] = node.arguments;
    const param = ts.isIdentifier(delay) && resolveDeclaration(checker, delay);
    if (!ts.isNumericLiteral(delay) && !(param && ts.isParameter(param) && param.initializer && ts.isNumericLiteral(param.initializer))) return false;
    if (!ts.isArrowFunction(callback) || callback.parameters.length || !ts.isBlock(callback.body)) return false;
    return callback.body.statements.every(statement => {
      if (!ts.isExpressionStatement(statement)) return false;
      const action = statement.expression;
      if (ts.isBinaryExpression(action)) return action.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(action.left) && resolveDeclaration(checker, action.left) === handle &&
        (action.right.kind === ts.SyntaxKind.NullKeyword || timer(action.right));
      if (!ts.isCallExpression(action) || !ts.isIdentifier(action.expression) ||
          !isStateUpdate(checker, resolveDeclaration(checker, action.expression)) || action.arguments.length !== 1) return false;
      const state = action.arguments[0];
      return ts.isObjectLiteralExpression(state) && state.properties.every(prop => ts.isPropertyAssignment(prop) &&
        ts.isIdentifier(prop.name) && [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(prop.initializer.kind));
    });
  }
  if (assignment.right.kind !== ts.SyntaxKind.NullKeyword) return timer(assignment.right);
  const statement = assignment.parent;
  if (!ts.isExpressionStatement(statement) || !ts.isBlock(statement.parent)) return false;
  const statements = statement.parent.statements;
  const previous = statements[statements.indexOf(statement) - 1];
  if (!previous || !ts.isExpressionStatement(previous) || !ts.isCallExpression(previous.expression)) return false;
  const call = previous.expression;
  return globalTimer(call.expression, "clearTimeout") && call.arguments.length === 1 &&
    ts.isIdentifier(call.arguments[0]) && resolveDeclaration(checker, call.arguments[0]) === handle;
}

/** 로컬 Hook의 단일 반환 함수나 정적으로 선택된 반환 객체 멤버를 실제 핸들러로 연결한다. */
export function resolveHookHandler(checker: ts.TypeChecker, declaration: ts.Node | undefined, member?: ts.Identifier) {
  const binding = declaration && ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent) ? declaration : undefined;
  if (binding?.dotDotDotToken || binding?.initializer) return;
  const variable = binding ? binding.parent.parent : declaration;
  if (!variable || !ts.isVariableDeclaration(variable) || !(variable.parent.flags & ts.NodeFlags.Const) ||
      !variable.initializer || !ts.isCallExpression(variable.initializer)) return;
  const call = variable.initializer;
  const hook = functionNode(resolveDeclaration(checker, call.expression));
  let result = hook && returnedExpression(hook);
  const key = member ?? binding?.propertyName ?? binding?.name;
  if (key) {
    // const 객체도 반환 전에 멤버를 교체할 수 있어 직접 반환한 객체 리터럴만 사용한다.
    if (!result || !ts.isObjectLiteralExpression(result) ||
        result.properties.some(({ name }) => !name || ts.isComputedPropertyName(name))) return;
    if (member && result.properties.some(p => ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p))) return;
    if (!ts.isIdentifier(key) && !ts.isStringLiteral(key)) return;
    const matches = result.properties.filter(({ name }) => name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === key.text);
    if (matches.length !== 1) return;
    const property = matches[0];
    if (ts.isMethodDeclaration(property)) return { hook: hook!, handler: property, call };
    result = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
    if (ts.isShorthandPropertyAssignment(property)) {
      const handler = hookCallback(checker, property.name, checker.getShorthandAssignmentValueSymbol(property)?.valueDeclaration);
      if (handler) return { hook: hook!, handler, call };
    }
  }
  const handler = result && hookCallback(checker, result);
  if (hook && handler) return { hook, handler, call };
}
