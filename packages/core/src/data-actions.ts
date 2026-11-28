import ts from "typescript";
import type { CallGraph } from "./result.js";

const reads = /\.(?:at|every|filter|find|findIndex|flatMap|includes|join|map|slice|some|startsWith|trim)$/;

/** 데이터 화면에서 추적 가능한 상태·라우터 동작만 실행 후보로 삼는다. 미해결 외부 호출과 쓰기 요청은 제외한다. */
export function dataEffect(graph: CallGraph | undefined): "route" | "state" | undefined {
  if (!graph) return;
  for (const node of graph.nodes) {
    if (node.kind === "bridge") return;
    if (node.kind === "api" && !/^fetch\(\s*["'][^"']+["']\s*\)$/.test(node.source?.snippet ?? "")) return;
    if (node.kind === "boundary" && !reads.test(node.name) &&
        !/^(?:Boolean|Number|String|Array\.isArray|Math\.(?:max|min|round))$/.test(node.name)) return;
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

/** 컴포넌트의 이벤트 안에서 콜백 배열·객체에 숨은 쓰기를 찾는다. */
export function hasUnverifiedEffect(fn: ts.FunctionLikeDeclaration) {
  let blocked = false;
  function walk(node: ts.Node, nested = false) {
    nested ||= ts.isFunctionLike(node);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
        ts.isDeleteExpression(node) || ts.isNewExpression(node) || ts.isPostfixUnaryExpression(node) ||
        ts.isPrefixUnaryExpression(node) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) blocked = true;
    if (ts.isCallExpression(node) && /\.(?:append|clear|delete|dispatchEvent|mutate|mutateAsync|post|postMessage|put|reload|removeItem|send|sendBeacon|setItem|submit|write)$/.test(node.expression.getText())) {
      blocked = true;
    }
    if (nested && ts.isCallExpression(node) && !reads.test(node.expression.getText())) blocked = true;
    if (!blocked) ts.forEachChild(node, (child) => walk(child, nested));
  }
  if (fn.body) walk(fn.body);
  return blocked;
}
