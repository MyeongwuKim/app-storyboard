import ts from "typescript";
import { functionNode, projectFile, resolveDeclaration, sourceLocation } from "./project-code.js";
import type { CallGraph, CallNode } from "./result.js";
import { isStateUpdate, reducerDispatch, resolveHookHandler, resolveStoreAction, unverifiedReducer } from "./state-calls.js";
import { integrationCall } from "./integration-calls.js";
import { callbackFunction } from "./jsx-callbacks.js";
import { simpleReducer } from "./safe-actions.js";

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

  function recordHook(hook: NonNullable<typeof origin>, to: string) {
    if (edges.some(edge => edge.to === to && edge.relation === "returns-handler")) return;
    const from = "call-" + (nodes.length + 1);
    nodes.push({ id: from, name: functionLabel(hook.hook), kind: "hook", source: sourceLocation(root, hook.hook) });
    edges.push({ from, to, location: sourceLocation(root, hook.call), relation: "returns-handler" });
  }
  const entryId = addFunction(handler);
  if (origin) recordHook(origin, entryId);
  for (const fn of pending) {
    callbacks?.inspect(fn);
    const from = known.get(fn)!;
    function visit(node: ts.Node) {
      if (functionNode(node) === node) {
        // 배열 검색·필터에 넘긴 인라인 함수도 실제로 실행되므로 내부 호출을 빠뜨리지 않는다.
        if (ts.isCallExpression(node.parent) && node.parent.arguments[0] === node &&
            /\.(?:some|every|find|findIndex|filter|map|flatMap)$/.test(node.parent.expression.getText())) {
          const to = addFunction(node as ts.FunctionLikeDeclaration);
          edges.push({ from, to, location: sourceLocation(root, node) });
        }
        return;
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const location = sourceLocation(root, node);
        const bound = callbacks?.binding?.(node.expression);
        const expression = bound ?? node.expression;
        const declaration = resolveDeclaration(checker, expression);
        const local = declaration && projectFile(root, declaration.getSourceFile().fileName);
        const store = resolveStoreAction(checker, declaration);
        const prop = callbacks?.resolve(node.expression);
        const returned = local && !store ? resolveHookHandler(checker, declaration) : undefined;
        const hook = returned && projectFile(root, returned.hook.getSourceFile().fileName) &&
          projectFile(root, returned.handler.getSourceFile().fileName) ? returned : undefined;
        const target = store?.action ?? hook?.handler ?? prop ?? (local ? callbackFunction(checker, expression, declaration) : functionNode(node.expression));
        let to: string;
        if (target) {
          to = addFunction(target, store ? "store-action" : undefined);
          if (hook) recordHook(hook, to);
        } else {
          to = "call-" + (nodes.length + 1);
          const reducer = reducerDispatch(checker, declaration);
          const stateUpdate = !!reducer || isStateUpdate(checker, declaration);
          const reducerRisk = reducer && !simpleReducer(checker, reducer, node, fn === handler ? undefined : fn);
          const integration = integrationCall(checker, expression);
          nodes.push({ id: to, name: expression.getText(), kind: integration?.kind ?? (stateUpdate ? "state-update" : "boundary"),
            source: bound && stateUpdate ? sourceLocation(root, bound) : location,
            reason: integration?.reason ?? (reducerRisk ? unverifiedReducer : stateUpdate ? undefined : store ? "Unresolved Zustand selector or action." :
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
