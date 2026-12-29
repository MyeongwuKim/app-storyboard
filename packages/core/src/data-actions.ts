import ts from "typescript";
import type { CallGraph } from "./result.js";
import { resolveDeclaration } from "./project-code.js";
import { staticParameters } from "./safe-actions.js";
import { importedName, stateTimer } from "./state-calls.js";

const reads = /\.(?:at|every|filter|find|findIndex|flatMap|includes|join|map|slice|some|startsWith|trim)$/;
const localBoundary = /^(?:Boolean|Number|String|Array\.isArray|Math\.(?:max|min|round))$/;
const arrayCallback = /\.(?:some|every|find|findIndex|filter|map|flatMap)$/;

/** 데이터 화면에서 추적 가능한 상태·라우터 동작만 실행 후보로 삼는다. 미해결 외부 호출과 쓰기 요청은 제외한다. */
export function dataEffect(graph: CallGraph | undefined): "route" | "state" | undefined {
  if (!graph) return;
  for (const node of graph.nodes) {
    if (node.kind === "bridge") return;
    if (node.kind === "api" && !/^fetch\(\s*["'][^"']+["']\s*\)$/.test(node.source?.snippet ?? "")) return;
    if (node.kind === "boundary" && !reads.test(node.name) && !localBoundary.test(node.name)) return;
    if (/\b(?:delete\s+[\w$.]+|(?:localStorage|sessionStorage)\.(?:setItem|removeItem|clear)|(?:location|document)\.(?:assign|replace|write)|window\.open)\b/.test(node.source?.snippet ?? "")) return;
  }
  const routes = graph.nodes.filter(({ kind }) => kind === "router");
  if (routes.length) {
    // history 이동과 외부 주소를 제외하고, 실행 후 앱 라우터에 등록된 경로인지 다시 확인한다.
    if (routes.every(({ source }) => /^\s*[\w$.]+\(\s*["'`]\/(?!\/)/.test(source?.snippet ?? ""))) return "route";
    return;
  }
  if (graph.nodes.some(({ kind }) => kind === "state-update" || kind === "store-action")) return "state";
}

function localRef(checker: ts.TypeChecker, expression: ts.Expression) {
  if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== "current" || !ts.isIdentifier(expression.expression)) return false;
  const declaration = resolveDeclaration(checker, expression.expression);
  return Boolean(declaration && ts.isVariableDeclaration(declaration) && declaration.initializer &&
    ts.isCallExpression(declaration.initializer) && importedName(checker, declaration.initializer.expression, ["react"]) === "useRef");
}

function queryConstructor(checker: ts.TypeChecker, node: ts.NewExpression) {
  const declaration = resolveDeclaration(checker, node.expression);
  return ts.isIdentifier(node.expression) && node.expression.text === "URLSearchParams" &&
    declaration?.getSourceFile().hasNoDefaultLib === true;
}

function localQueryUpdate(checker: ts.TypeChecker, expression: ts.Expression) {
  if (!ts.isPropertyAccessExpression(expression) || !ts.isIdentifier(expression.expression) ||
      !["append", "delete", "set", "sort"].includes(expression.name.text)) return false;
  const declaration = resolveDeclaration(checker, expression.expression);
  return Boolean(declaration && ts.isVariableDeclaration(declaration) && declaration.initializer &&
    ts.isNewExpression(declaration.initializer) && queryConstructor(checker, declaration.initializer));
}

/** 함수와 중첩 콜백을 검사한다. React ref의 현재 값과 새 쿼리 객체의 변경은 테스트 세션에 한정한다. */
export function hasUnverifiedEffect(checker: ts.TypeChecker, fn: ts.FunctionLikeDeclaration) {
  if (!staticParameters(fn)) return true;
  let blocked = false;
  function walk(node: ts.Node, nested = false) {
    if (ts.isBinaryExpression(node) && stateTimer(checker, node)) return;
    // 직접 넘긴 배열 콜백은 호출 그래프가 별도 노드로 검사한다. 미해석 함수 인자는 허용하지 않는다.
    if (!nested && (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) && ts.isCallExpression(node.parent) &&
        node.parent.arguments[0] === node && arrayCallback.test(node.parent.expression.getText())) return;
    nested ||= ts.isFunctionLike(node);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !localRef(checker, node.left)) ||
        ts.isDeleteExpression(node) || ts.isNewExpression(node) && !queryConstructor(checker, node) || ts.isPostfixUnaryExpression(node) ||
        ts.isPrefixUnaryExpression(node) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) blocked = true;
    if (ts.isCallExpression(node) && !localQueryUpdate(checker, node.expression)) {
      const name = node.expression.getText();
      blocked ||= /\.(?:append|clear|delete|dispatchEvent|mutate|mutateAsync|post|postMessage|put|reload|removeItem|send|sendBeacon|setItem|submit|write)$/.test(name) ||
        arrayCallback.test(name) && !!node.arguments[0] && !ts.isArrowFunction(node.arguments[0]) && !ts.isFunctionExpression(node.arguments[0]) ||
        nested && !reads.test(name) && !localBoundary.test(name);
    }
    if (!blocked) ts.forEachChild(node, (child) => walk(child, nested));
  }
  if (fn.body) walk(fn.body);
  return blocked;
}
