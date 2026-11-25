import ts from "typescript";
import { functionNode, projectFile, resolveDeclaration, sourceLocation } from "./project-code.js";
import type { CallGraph, CallNode } from "./result.js";

function functionLabel(node: ts.FunctionLikeDeclaration) {
  if (node.name) return node.name.getText();
  if (ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent)) return node.parent.name.getText();
  return "(inline handler)";
}

/**
 * 프로젝트 안에서 확인한 호출만 재귀적으로 분석한다. 작업 대기열은 순환 참조를 다시 방문하지 않는다.
 * 외부 호출과 해석할 수 없는 호출은 호출 위치에서 경계로 남긴다.
 */
export function analyzeCalls(root: string, checker: ts.TypeChecker, handler: ts.FunctionLikeDeclaration): CallGraph {
  const nodes: CallNode[] = [];
  const edges: CallGraph["edges"] = [];
  const known = new Map<ts.FunctionLikeDeclaration, string>();
  const pending: ts.FunctionLikeDeclaration[] = [];

  function addFunction(node: ts.FunctionLikeDeclaration) {
    const existing = known.get(node);
    if (existing) return existing;
    const id = "call-" + (nodes.length + 1);
    known.set(node, id);
    nodes.push({ id, name: functionLabel(node), kind: "function", source: sourceLocation(root, node) });
    pending.push(node);
    return id;
  }

  const entryId = addFunction(handler);
  for (const fn of pending) {
    const from = known.get(fn)!;
    function visit(node: ts.Node) {
      if (functionNode(node) === node) return;
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const location = sourceLocation(root, node);
        const declaration = resolveDeclaration(checker, node.expression);
        const local = declaration && projectFile(root, declaration.getSourceFile().fileName);
        const target = functionNode(node.expression) ?? (local ? functionNode(declaration) : undefined);
        let to: string;
        if (target) {
          to = addFunction(target);
        } else {
          to = "call-" + (nodes.length + 1);
          nodes.push({ id: to, name: node.expression.getText(), kind: "boundary", source: location,
            reason: declaration && !local ? "External implementation." : "Unresolved call target." });
        }
        edges.push({ from, to, location });
      }
      ts.forEachChild(node, visit);
    }
    visit(fn.body!);
  }
  return { entryId, nodes, edges };
}
