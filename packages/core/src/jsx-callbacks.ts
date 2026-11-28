import ts from "typescript";
import { functionNode, resolveDeclaration } from "./project-code.js";
import { importedName } from "./state-calls.js";

type Tag = ts.JsxOpeningLikeElement;

/** React의 메모이제이션으로 감싼 로컬 함수와 일반 함수 선언을 같은 방식으로 찾아낸다. */
export function callbackFunction(checker: ts.TypeChecker, expression: ts.Node, declaration = resolveDeclaration(checker, expression)) {
  if (declaration && ts.isExportAssignment(declaration) && declaration.expression !== expression) {
    const target = resolveDeclaration(checker, declaration.expression);
    if (target !== declaration) return callbackFunction(checker, declaration.expression, target);
  }
  const initializer = declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : expression;
  return functionNode(expression) ?? functionNode(declaration) ??
    (initializer && ts.isCallExpression(initializer) &&
      ["useCallback", "memo", "forwardRef"].includes(importedName(checker, initializer.expression, ["react"]) ?? "")
      ? functionNode(initializer.arguments[0]) : undefined);
}

function propReference(checker: ts.TypeChecker, expression: ts.Node) {
  const receiver = ts.isPropertyAccessExpression(expression) ? expression.expression : expression;
  const binding = resolveDeclaration(checker, receiver);
  if (binding && ts.isBindingElement(binding) && ts.isObjectBindingPattern(binding.parent) && ts.isParameter(binding.parent.parent)) {
    return { component: functionNode(binding.parent.parent.parent), name: (binding.propertyName ?? binding.name).getText() };
  }
  if (binding && ts.isParameter(binding) && ts.isPropertyAccessExpression(expression)) {
    return { component: functionNode(binding.parent), name: expression.name.text };
  }
}

function distanceToRenderedAncestor(tag: Tag, rendered: ReadonlySet<Tag>) {
  let distance = 0;
  for (let node: ts.Node | undefined = tag.parent; node; node = node.parent) {
    if (ts.isJsxElement(node) && rendered.has(node.openingElement)) return distance;
    distance++;
  }
  return Infinity;
}

/** 부모 JSX에서 전달한 콜백을 찾는다. 여러 호출부가 있으면 실제 DOM에 나타난 가장 가까운 JSX 조상을 근거로 고른다. */
export function createJsxCallbacks(checker: ts.TypeChecker, sources: readonly ts.SourceFile[]) {
  let sites: Map<ts.FunctionLikeDeclaration, Tag[]> | undefined;
  function index() {
    const found = new Map<ts.FunctionLikeDeclaration, Tag[]>();
    function visit(node: ts.Node) {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && /^[A-Z]/.test(node.tagName.getText())) {
        const fn = callbackFunction(checker, node.tagName);
        if (fn) {
          const tags = found.get(fn) ?? [];
          tags.push(node);
          found.set(fn, tags);
        }
      }
      ts.forEachChild(node, visit);
    }
    for (const source of sources) visit(source);
    return found;
  }

  function bindings(expression: ts.Node, rendered: ReadonlySet<Tag>) {
    const prop = propReference(checker, expression);
    if (!prop?.component) return;
    sites ??= index();
    const tags = sites.get(prop.component) ?? [];
    const nearest = Math.min(...tags.map((tag) => distanceToRenderedAncestor(tag, rendered)));
    const candidates = tags.filter((tag) => distanceToRenderedAncestor(tag, rendered) === nearest);
    if (candidates.some((tag) => tag.attributes.properties.some(ts.isJsxSpreadAttribute))) return;
    return candidates.map((tag) => {
      const attribute = tag.attributes.properties.find((value): value is ts.JsxAttribute =>
        ts.isJsxAttribute(value) && value.name.getText() === prop.name);
      return attribute?.initializer && ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : undefined;
    });
  }
  function resolve(expression: ts.Node, rendered: ReadonlySet<Tag>, seen: ReadonlySet<ts.Node>): ts.FunctionLikeDeclaration | undefined {
    if (seen.has(expression) || seen.size >= 8) return;
    const results = bindings(expression, rendered)?.map((value) => value &&
      (callbackFunction(checker, value) ?? resolve(value, rendered, new Set([...seen, expression]))));
    const target = results?.[0];
    if (target && results?.every((result) => result === target)) return target;
  }
  const find = (expression: ts.Node, rendered: ReadonlySet<Tag>) => resolve(expression, rendered, new Set());
  return Object.assign(find, { binding(expression: ts.Node, rendered: ReadonlySet<Tag>) {
    let current = expression;
    let bound: ts.Expression | undefined;
    const seen = new Set<ts.Node>();
    while (!seen.has(current) && seen.size < 8) {
      seen.add(current);
      const matches = bindings(current, rendered);
      const first = matches?.[0];
      if (!first || !matches?.every((item) => item && (item === first || resolveDeclaration(checker, first) &&
          resolveDeclaration(checker, item) === resolveDeclaration(checker, first)))) break;
      current = first;
      bound = first;
    }
    return bound;
  } });
}
