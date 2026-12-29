import ts from "typescript";
import { functionNode, resolveDeclaration } from "./project-code.js";
import { importedName, resolveHookHandler } from "./state-calls.js";

type Tag = ts.JsxOpeningLikeElement;
type RenderHint = { tag: Tag; name: string };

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
  if (binding && ts.isBindingElement(binding) && ts.isObjectBindingPattern(binding.parent) && ts.isParameter(binding.parent.parent) &&
      ts.isIdentifier(expression) && !binding.dotDotDotToken && !binding.initializer) {
    return { component: functionNode(binding.parent.parent.parent), name: (binding.propertyName ?? binding.name).getText() };
  }
  if (binding && ts.isParameter(binding) && ts.isPropertyAccessExpression(expression)) {
    return { component: functionNode(binding.parent), name: expression.name.text };
  }
}

/** 목록이 나머지 props를 그대로 전달할 때만 부모 JSX로 거슬러 올라간다. 수정·별칭·다른 스프레드는 제외한다. */
function restOwner(checker: ts.TypeChecker, spread: ts.JsxSpreadAttribute, name: string) {
  if (!ts.isIdentifier(spread.expression)) return;
  const rest = resolveDeclaration(checker, spread.expression);
  if (!rest || !ts.isBindingElement(rest) || !rest.dotDotDotToken || !ts.isObjectBindingPattern(rest.parent) ||
      !ts.isParameter(rest.parent.parent) || rest.parent.parent.initializer ||
      rest.parent.elements.some(item => item !== rest && (ts.isComputedPropertyName(item.propertyName ?? item.name) ||
        (item.propertyName ?? item.name).getText().replace(/^['"]|['"]$/g, "") === name))) return;
  const owner = functionNode(rest.parent.parent.parent);
  if (!owner?.body) return;
  const local = rest.name.getText();
  function escapes(node: ts.Node): boolean {
    if (ts.isIdentifier(node) && node.text === local) {
      if (ts.isShorthandPropertyAssignment(node.parent)) return true;
      if (resolveDeclaration(checker, node) === rest) {
        const access = node.parent;
        if (ts.isJsxSpreadAttribute(access)) return false;
        return !(ts.isPropertyAccessExpression(access) && ts.isConditionalExpression(access.parent) && access.parent.condition === access);
      }
    }
    return !!ts.forEachChild(node, escapes);
  }
  return escapes(owner.body) ? undefined : owner;
}

function distanceToRenderedAncestor(tag: Tag, rendered: ReadonlySet<Tag>) {
  if (rendered.has(tag)) return -1;
  let distance = 0;
  for (let node: ts.Node | undefined = tag.parent; node; node = node.parent) {
    if (ts.isJsxElement(node) && rendered.has(node.openingElement)) return distance;
    distance++;
  }
  return Infinity;
}

function jsxValue(tag: Tag, name: string) {
  if (tag.attributes.properties.some(ts.isJsxSpreadAttribute)) return;
  const attribute = tag.attributes.properties.find((value): value is ts.JsxAttribute =>
    ts.isJsxAttribute(value) && value.name.getText() === name);
  const value = attribute?.initializer;
  return value && (ts.isJsxExpression(value) ? value.expression : ts.isStringLiteral(value) ? value : undefined);
}

/** 컴포넌트 prop을 JSX 태그로 사용한 경우 타입 단언과 const 별칭만 벗겨 소유자를 대조한다. */
function rendererProp(checker: ts.TypeChecker, tag: Tag) {
  let expression: ts.Node = tag.tagName;
  for (let i = 0; i < 8; i++) {
    if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)) {
      expression = expression.expression;
      continue;
    }
    if (!ts.isIdentifier(expression)) return;
    const declaration = resolveDeclaration(checker, expression);
    if (!declaration) return;
    if (ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const && declaration.initializer) {
      expression = declaration.initializer;
      continue;
    }
    if (!ts.isBindingElement(declaration) || declaration.dotDotDotToken || !ts.isObjectBindingPattern(declaration.parent) ||
        !ts.isParameter(declaration.parent.parent)) return;
    const name = declaration.propertyName ?? declaration.name;
    if (ts.isIdentifier(name)) return { component: functionNode(declaration.parent.parent.parent), name: name.text };
    return;
  }
}

/** 렌더 함수가 인자로 받은 객체를 JSX에 펼치면 실제 조상 아래의 단일 호출부에서 이벤트를 찾는다. */
function rendererCallback(checker: ts.TypeChecker, tag: Tag, name: string, rendered: ReadonlySet<Tag>) {
  const spreads = tag.attributes.properties.filter(ts.isJsxSpreadAttribute);
  if (!spreads.length) return Number.isFinite(distanceToRenderedAncestor(tag, rendered)) ? jsxValue(tag, name) : undefined;
  if (spreads.length !== 1 || !ts.isIdentifier(spreads[0].expression) ||
      tag.attributes.properties.some(a => ts.isJsxAttribute(a) && a.name.getText() === name)) return;
  const parameter = resolveDeclaration(checker, spreads[0].expression);
  if (!parameter || !ts.isParameter(parameter) || !ts.isIdentifier(parameter.name) || parameter.dotDotDotToken) return;
  const helper = functionNode(parameter.parent);
  const owner = helper && ts.findAncestor(helper.parent, ts.isFunctionLike);
  if (!helper || !owner) return;
  const index = helper.parameters.indexOf(parameter);
  // map이나 조건문 깊이는 DOM과 무관하다. 실제 부모부터 같은 조상을 공유하는 호출만 대조한다.
  const calls = new Map<Tag, ts.CallExpression[]>();
  function collect(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        functionNode(resolveDeclaration(checker, node.expression)) === helper) {
      const parent = ts.findAncestor(node, candidate => ts.isJsxElement(candidate) && rendered.has(candidate.openingElement));
      if (parent && ts.isJsxElement(parent)) {
        const items = calls.get(parent.openingElement) ?? [];
        items.push(node);
        calls.set(parent.openingElement, items);
      }
    }
    ts.forEachChild(node, collect);
  }
  collect(owner);
  const nearest = [...rendered].find(tag => calls.has(tag));
  const candidates = nearest && calls.get(nearest);
  if (!candidates || candidates.length !== 1 || candidates[0].arguments.some(ts.isSpreadElement)) return;
  const argument = candidates[0].arguments[index];
  if (!argument || !ts.isObjectLiteralExpression(argument) ||
      argument.properties.some(p => !p.name || ts.isComputedPropertyName(p.name))) return;
  const matches = argument.properties.filter(p => p.name?.getText().replace(/^['"]|['"]$/g, "") === name);
  if (matches.length === 1 && ts.isPropertyAssignment(matches[0])) return matches[0].initializer;
}

/** JSX 슬롯으로 전달된 컨트롤은 접근성 이름의 정적 후보를 대조해 실제 사용처를 좁힌다. */
function renderedNames(checker: ts.TypeChecker, hint: RenderHint, call: Tag, owner: ts.FunctionLikeDeclaration) {
  function text(expression: ts.Expression | undefined, fromCall = false): string[] | undefined {
    if (!expression) return;
    if (ts.isStringLiteralLike(expression)) return [expression.text];
    if (ts.isParenthesizedExpression(expression)) return text(expression.expression, fromCall);
    if (ts.isConditionalExpression(expression)) {
      const left = text(expression.whenTrue, fromCall);
      const right = text(expression.whenFalse, fromCall);
      return left && right && left.length + right.length <= 16 ? [...left, ...right] : undefined;
    }
    if (ts.isTemplateExpression(expression)) {
      let values = [expression.head.text];
      for (const { expression: part, literal } of expression.templateSpans) {
        const choices = text(part, fromCall);
        if (!choices || values.length * choices.length > 16) return;
        values = values.flatMap((prefix) => choices.map((value) => prefix + value + literal.text));
      }
      return values;
    }
    const prop = !fromCall && propReference(checker, expression);
    return prop && prop.component === owner ? text(jsxValue(call, prop.name), true) : undefined;
  }
  // DOM 수집과 같은 공백 규칙을 적용한다. 빈 이름은 title이나 자식 텍스트로 대체될 수 있다.
  const tag = hint.tag;
  const child = ts.isJsxOpeningElement(tag) && tag.parent.children.length === 1 ? tag.parent.children[0] : undefined;
  const label = jsxValue(tag, "aria-label") ?? jsxValue(tag, "title") ??
    (child && ts.isJsxExpression(child) ? child.expression : undefined);
  const names = text(label)?.map(name => name.trim().replace(/\s+/g, " "));
  return names?.every(Boolean) ? names : undefined;
}

/** 부모 JSX에서 전달한 콜백을 찾는다. 여러 호출부가 있으면 실제 DOM에 나타난 가장 가까운 JSX 조상을 근거로 고른다. */
export function createJsxCallbacks(checker: ts.TypeChecker, sources: readonly ts.SourceFile[]) {
  let sites: Map<ts.FunctionLikeDeclaration, Tag[]> | undefined;
  const renderers = new Map<ts.FunctionLikeDeclaration, { tag: Tag; name: string }[]>();
  function index() {
    const found = new Map<ts.FunctionLikeDeclaration, Tag[]>();
    function visit(node: ts.Node) {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && /^[A-Z]/.test(node.tagName.getText())) {
        const prop = rendererProp(checker, node);
        if (prop?.component) {
          const slots = renderers.get(prop.component) ?? [];
          slots.push({ tag: node, name: prop.name });
          renderers.set(prop.component, slots);
        }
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

  function values(component: ts.FunctionLikeDeclaration, name: string, rendered: ReadonlySet<Tag>, hint?: RenderHint,
      depth = 0): (ts.Expression | undefined)[] | undefined {
    if (depth >= 8) return;
    sites ??= index();
    let tags = sites.get(component) ?? [];
    // 래퍼를 거친 호출은 DOM 조상이 더 멀 수 있다. 모든 이름이 정적으로 확정된 경우에만 먼저 거른다.
    if (hint && tags.length > 1 && !tags.some(t => rendered.has(t) || t.attributes.properties.some(ts.isJsxSpreadAttribute))) {
      const labels = tags.map(t => renderedNames(checker, hint, t, component));
      if (labels.every(Boolean)) tags = tags.filter((_, i) => labels[i]!.includes(hint.name));
    }
    const nearest = Math.min(...tags.map((tag) => distanceToRenderedAncestor(tag, rendered)));
    let candidates = tags.filter((tag) => distanceToRenderedAncestor(tag, rendered) === nearest);
    if (hint && candidates.length > 1) {
      const possible = candidates.map((tag) => ({ tag, names: renderedNames(checker, hint, tag, component) }));
      const matching = possible.filter(({ names }) => !names || names.includes(hint.name));
      if (matching.length) candidates = matching.map(({ tag }) => tag);
    }
    if (!candidates.length) return;
    const spreads = candidates.flatMap(tag => tag.attributes.properties.filter(ts.isJsxSpreadAttribute));
    if (!spreads.length) return candidates.map(tag => jsxValue(tag, name));
    if (candidates.length !== 1 || spreads.length !== 1 ||
        candidates[0].attributes.properties.some(attr => ts.isJsxAttribute(attr) && attr.name.getText() === name)) return;
    const owner = restOwner(checker, spreads[0], name);
    if (owner) return values(owner, name, rendered, hint, depth + 1);
  }
  function bindings(expression: ts.Node, rendered: ReadonlySet<Tag>, hint?: RenderHint) {
    const prop = propReference(checker, expression);
    if (prop?.component) return values(prop.component, prop.name, rendered, hint);
  }
  function resolve(expression: ts.Node, rendered: ReadonlySet<Tag>, seen: ReadonlySet<ts.Node>, hint?: RenderHint): ts.FunctionLikeDeclaration | undefined {
    if (seen.has(expression) || seen.size >= 8) return;
    const results = bindings(expression, rendered, hint)?.map((value) => value &&
      (callbackFunction(checker, value) ?? resolveHookHandler(checker, resolveDeclaration(checker, value))?.handler ??
        resolve(value, rendered, new Set([...seen, expression]), hint)));
    const target = results?.[0];
    if (target && results?.every((result) => result === target)) return target;
  }
  const find = (expression: ts.Node, rendered: ReadonlySet<Tag>, hint?: RenderHint) => resolve(expression, rendered, new Set(), hint);
  // 동적 렌더러는 실제 JSX 조상이 일치해도 호출 그래프 표시용이다. 자동 실행 승인에는 사용하지 않는다.
  function delegated(expression: ts.Node, rendered: ReadonlySet<Tag>) {
    const prop = propReference(checker, expression);
    if (!prop?.component || !rendered.size) return;
    sites ??= index();
    if (sites.has(prop.component)) return;
    const matches = new Set<ts.FunctionLikeDeclaration>();
    for (const [owner, slots] of renderers) {
      for (const {tag, name} of slots) {
        const calls = sites.get(owner)?.filter(call => Number.isFinite(distanceToRenderedAncestor(call, rendered)));
        if (!calls?.length || !calls.every(call => {
          const value = jsxValue(call, name);
          return value && callbackFunction(checker, value) === prop.component;
        })) continue;
        const event = rendererCallback(checker, tag, prop.name, rendered);
        const target = event && callbackFunction(checker, event);
        if (target) matches.add(target);
      }
    }
    if (matches.size === 1) return [...matches][0];
  }
  return Object.assign(find, { delegated, binding(expression: ts.Node, rendered: ReadonlySet<Tag>, hint?: RenderHint) {
    let current = expression;
    let bound: ts.Expression | undefined;
    const seen = new Set<ts.Node>();
    while (!seen.has(current) && seen.size < 8) {
      seen.add(current);
      const matches = bindings(current, rendered, hint);
      const first = matches?.[0];
      if (!first || !matches?.every((item) => item && (item === first || resolveDeclaration(checker, first) &&
          resolveDeclaration(checker, item) === resolveDeclaration(checker, first)))) break;
      current = first;
      bound = first;
    }
    return bound;
  } });
}
