import ts from "typescript";
import { functionNode, resolveDeclaration } from "./project-code.js";

/** import 별칭과 namespace 접근을 원래 패키지의 export 이름으로 해석한다. */
export function importedName(checker: ts.TypeChecker, expression: ts.Node, packages: readonly string[]) {
  const symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expression) ? expression.expression : expression);
  for (const node of symbol?.declarations ?? []) {
    const imported = ts.isImportSpecifier(node) ? node.parent.parent.parent :
      ts.isNamespaceImport(node) ? node.parent.parent : undefined;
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
  const returns = ts.isBlock(node.body) ? node.body.statements.filter(ts.isReturnStatement) : undefined;
  let result = returns ? returns.length === 1 ? returns[0].expression : undefined : node.body as ts.Expression;
  while (result && ts.isParenthesizedExpression(result)) result = result.expression;
  return result;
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
  return { action: functionNode(property) };
}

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

/** useX()의 단일 반환 함수로 확인된 JSX 핸들러와 그 생성 지점을 함께 반환한다. */
export function resolveHookHandler(checker: ts.TypeChecker, declaration: ts.Node | undefined) {
  if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer || !ts.isCallExpression(declaration.initializer)) return;
  const call = declaration.initializer;
  if (!/^use[A-Z]/.test(call.expression.getText())) return;
  const hook = functionNode(resolveDeclaration(checker, call.expression));
  const result = hook && returnedExpression(hook);
  const handler = result && (functionNode(result) ?? functionNode(resolveDeclaration(checker, result)));
  if (hook && handler) return { hook, handler, call };
}
