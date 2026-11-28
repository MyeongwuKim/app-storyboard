import ts from "typescript";
import { functionNode, projectFile, resolveDeclaration, sourceLocation } from "./project-code.js";
import type { CallGraph, CallNode } from "./result.js";
import { isStateUpdate, resolveStoreAction } from "./state-calls.js";
import { integrationCall } from "./integration-calls.js";
import { callbackFunction } from "./jsx-callbacks.js";

function functionLabel(node: ts.FunctionLikeDeclaration) {
  if (node.name) return node.name.getText();
  if (ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent)) return node.parent.name.getText();
  return "(inline handler)";
}

/**
 * 프로젝트 안에서 확인한 호출만 재귀적으로 분석한다. 작업 대기열은 순환 참조를 다시 방문하지 않는다.
 * 외부 호출과 해석할 수 없는 호출은 호출 위치에서 경계로 남긴다.
 */
export function analyzeCalls(root: string, checker: ts.TypeChecker, handler: ts.FunctionLikeDeclaration,
  origin?: { hook: ts.FunctionLikeDeclaration; call: ts.CallExpression },
  callbacks?: { resolve: (expression: ts.Node) => ts.FunctionLikeDeclaration | undefined; inspect: (node: ts.FunctionLikeDeclaration) => void;
    binding?: (expression: ts.Node) => ts.Expression | undefined }): CallGraph {
  const nodes: CallNode[] = [];
  const edges: CallGraph["edges"] = [];
  const known = new Map<ts.FunctionLikeDeclaration, string>();
  const pending: ts.FunctionLikeDeclaration[] = [];

  function addFunction(node: ts.FunctionLikeDeclaration, kind?: CallNode["kind"]) {
    const existing = known.get(node);
    if (existing) return existing;
    const id = "call-" + (nodes.length + 1);
    known.set(node, id);
    const name = functionLabel(node);
    nodes.push({ id, name, kind: kind ?? (/^use[A-Z]/.test(name) ? "hook" : "function"), source: sourceLocation(root, node) });
    pending.push(node);
    return id;
  }

  const entryId = addFunction(handler);
  if (origin) {
    const from = "call-" + (nodes.length + 1);
    nodes.push({ id: from, name: functionLabel(origin.hook), kind: "hook", source: sourceLocation(root, origin.hook) });
    edges.push({ from, to: entryId, location: sourceLocation(root, origin.call), relation: "returns-handler" });
  }
  for (const fn of pending) {
    callbacks?.inspect(fn);
    const from = known.get(fn)!;
    function visit(node: ts.Node) {
      if (functionNode(node) === node) return;
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const location = sourceLocation(root, node);
        const bound = callbacks?.binding?.(node.expression);
        const expression = bound ?? node.expression;
        const declaration = resolveDeclaration(checker, expression);
        const local = declaration && projectFile(root, declaration.getSourceFile().fileName);
        const store = resolveStoreAction(checker, declaration);
        const prop = callbacks?.resolve(node.expression);
        const target = store?.action ?? prop ?? (local ? callbackFunction(checker, node.expression, declaration) : functionNode(node.expression));
        let to: string;
        if (target) {
          to = addFunction(target, store ? "store-action" : undefined);
        } else {
          to = "call-" + (nodes.length + 1);
          const stateUpdate = isStateUpdate(checker, declaration);
          const integration = integrationCall(checker, expression);
          nodes.push({ id: to, name: expression.getText(), kind: integration?.kind ?? (stateUpdate ? "state-update" : "boundary"),
            source: bound && stateUpdate ? sourceLocation(root, bound) : location,
            reason: integration?.reason ?? (stateUpdate ? undefined : store ? "Unresolved Zustand selector or action." :
              declaration && !local ? "External implementation." : "Unresolved call target.") });
        }
        edges.push({ from, to, location, relation: prop || bound ? "prop-callback" : undefined });
      }
      ts.forEachChild(node, visit);
    }
    visit(fn.body!);
  }
  return { entryId, nodes, edges };
}
