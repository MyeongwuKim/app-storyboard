import ts from "typescript";
import { analyzeCalls } from "./call-graph.js";
import { integrationCall } from "./integration-calls.js";
import { callbackFunction, createJsxCallbacks } from "./jsx-callbacks.js";
import { projectFile, resolveDeclaration, sourceLocation } from "./project-code.js";
import { importedName, resolveHookHandler } from "./state-calls.js";
import { isTransientTarget } from "./transition-mounts.js";
import { jsxAttribute, jsxValue, renderFunction, routerPackages } from "./wireframe-routes.js";
import type { RenderEntry } from "./wireframe-routes.js";
import type { SourceLocation, Wireframe, WireframeElement, WireframeEvent } from "./result.js";

type Tag = ts.JsxOpeningLikeElement;
type Markup = ts.JsxElement | ts.JsxSelfClosingElement;
type Visual = Pick<WireframeElement, "kind" | "region" | "layout" | "columns" | "grow" | "floating" | "pill" | "emphasis">;
type Bound = { node: ts.Expression; context: Context };
type Context = { mounts: Tag[]; active: ReadonlySet<ts.Node>; props: ReadonlyMap<string, Bound>; children: WireframeElement[];
  flags: ReadonlyMap<string, boolean>; bindings: ReadonlyMap<ts.Node, Bound>; navigation?: boolean; outlet: () => WireframeElement[];
  guards?: ts.Expression[]; condition?: string };
type Overlay = { element: WireframeElement; presentation: Wireframe["presentation"] };

const compact = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, 160);
export const isMarkup = (node: ts.Node): node is Markup => ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node);
export const opening = (node: Markup) => ts.isJsxElement(node) ? node.openingElement : node;

function visualTag(tag: string, role?: string, classes = ""): Visual {
  const tokens = classes.split(/\s+/);
  const columns = tokens.find((part) => /^grid-cols-(?:[1-9]|1[0-2])$/.test(part));
  const region = tag === "header" ? "header" : tag === "footer" ? "footer" : tag === "main" ? "main" : undefined;
  const flex = tokens.includes("flex") || tokens.includes("inline-flex");
  const layout = tag === "nav" || role === "tablist" || flex && !tokens.includes("flex-col") ? "row" :
    tokens.includes("grid") || tokens.includes("inline-grid") || columns ? "grid" : region || tokens.includes("flex-col") ? "column" : undefined;
  const kind: Visual["kind"] = tag === "dialog" || role === "dialog" || role === "alertdialog" ? "overlay" :
    role === "tab" ? "tab" : tag === "button" || role === "button" && tag !== "article" ? "button" :
    tag === "a" || role === "link" ? "link" : /^h[1-6]$/.test(tag) ? "heading" :
    ["input", "textarea"].includes(tag) || role === "checkbox" || role === "switch" ? "input" :
    tag === "select" || role === "combobox" ? "select" : ["ul", "ol", "table"].includes(tag) || role === "list" ? "list" :
    ["img", "picture", "svg", "video"].includes(tag) || role === "img" ? "image" :
    tag === "nav" || role === "navigation" || role === "tablist" ? "nav" : tag === "article" ? "card" : tag === "hr" ? "divider" :
    ["p", "span", "label", "strong", "small", "legend", "li", "option"].includes(tag) ? "text" : "section";
  return { kind, region, layout, columns: layout === "grid" && columns ? Number(columns.slice(10)) : undefined,
    grow: tokens.some((token) => ["flex-1", "grow", "flex-auto"].includes(token)) || undefined,
    floating: tokens.some((token) => token === "absolute" || token === "fixed") || undefined,
    pill: tokens.includes("rounded-full") || undefined,
    emphasis: kind === "text" && tokens.some((token) => ["font-bold", "font-extrabold", "font-black"].includes(token)) || undefined };
}

/** 타입 분석 결과와 JSX 사용 위치로 읽기 전용 요소 트리와 이벤트 근거를 구성한다. */
export function createWireframeReader(root: string, checker: ts.TypeChecker, sources: readonly ts.SourceFile[], dynamicLinks = false, deferred = false) {
  const resolveCallback = createJsxCallbacks(checker, sources);
  const local = new Set(sources);
  const graphs = new Map<string, WireframeEvent["callGraph"]>();
  const states = new Map<string, Map<string, string>>();
  const at = (node: ts.Node): SourceLocation => {
    const location = sourceLocation(root, node);
    return { ...location, snippet: location.snippet.slice(0, 1500) };
  };
  const key = (node: ts.Node) => {
    const { file, line, column } = at(node);
    return `${file}:${line}:${column}`;
  };
  const sourceFiles = new Map<string, ts.SourceFile>();
  for (const source of sources) {
    sourceFiles.set(at(source).file, source);
    const names = new Map<string, string>();
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name) && node.initializer && ts.isCallExpression(node.initializer) &&
          ["useState", "useReducer"].includes(importedName(checker, node.initializer.expression, ["react"]) ?? "")) {
        const [state, setter] = node.name.elements;
        if (state && setter && ts.isBindingElement(state) && ts.isBindingElement(setter)) {
          const name = setter.name.getText();
          names.set(name, names.has(name) ? "" : state.name.getText());
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    if (names.size) states.set(at(source).file, names);
  }

  function read(entries: RenderEntry[], targetId: string, goalMode = false, separateEntries?: ReadonlyMap<ts.Node, unknown>) {
    const unresolved: Wireframe["unresolved"] = [];
    const overlays: Overlay[] = [];
    const paths = new Map<string, string>();
    // 같은 파일에서 같은 이름으로 선언한 상태도 선언 위치별로 연결한다.
    const writesByEvent = new Map<string, string[]>();
    const conditionNodes = new Map<string, ts.Expression[]>();
    const occurrence = new Map<string, number>();
    let work = 0;
    let limit = false;
    function note(node: ts.Node, reason: string) {
      const id = key(node);
      if (unresolved.some(({ source }) => `${source.file}:${source.line}:${source.column}` === id)) return;
      unresolved.push({ source: at(node), reason });
    }
    // 시각화가 투명 컴포넌트를 펼치기 전에 원래 JSX 호출 위치를 보존한다.
    const sites = new Map<string, SourceLocation[]>();
    function element(node: ts.Node, ctx: Context, tag: string, visual: Visual, children: WireframeElement[] = []): WireframeElement {
      const path = [...ctx.mounts.map(key), key(node)].join("/");
      const next = (occurrence.get(path) ?? 0) + 1;
      occurrence.set(path, next);
      const id = `${targetId}:${path}:${next}`;
      if (dynamicLinks) sites.set(id, ctx.mounts.map(node => at(node)));
      if (ctx.guards?.length) conditionNodes.set(id, ctx.guards);
      return { id, tag, ...visual, source: at(node), children, events: [], condition: ctx.condition };
    }
    function propValue(value: ts.Node, ctx: Context): Bound | undefined {
      const declaration = resolveDeclaration(checker, value);
      if (declaration && ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent) && ts.isParameter(declaration.parent.parent)) {
        return ctx.props.get((declaration.propertyName ?? declaration.name).getText());
      }
      if (ts.isPropertyAccessExpression(value) && resolveDeclaration(checker, value.expression) &&
          ts.isParameter(resolveDeclaration(checker, value.expression)!)) return ctx.props.get(value.name.text);
    }
    function literal(value: ts.Expression | undefined, ctx: Context, seen = new Set<ts.Node>()): string | undefined {
      if (!value || seen.has(value) || seen.size >= 12) return;
      if (ts.isStringLiteralLike(value)) return value.text;
      if (ts.isParenthesizedExpression(value) || ts.isAsExpression(value)) return literal(value.expression, ctx, seen);
      seen.add(value);
      const prop = propValue(value, ctx);
      if (prop) return literal(prop.node, prop.context, seen);
      if (!ts.isIdentifier(value) && !ts.isPropertyAccessExpression(value)) return;
      if (ts.isPropertyAccessExpression(value)) {
        const receiver = resolveDeclaration(checker, value.expression);
        const bound = receiver && ctx.bindings.get(receiver)?.node;
        if (bound && ts.isObjectLiteralExpression(bound)) {
          const property = bound.properties.find((item): item is ts.PropertyAssignment =>
            ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name)) && item.name.text === value.name.text);
          if (property) return literal(property.initializer, ctx, seen);
        }
      }
      const declaration = resolveDeclaration(checker, value);
      const bound = declaration && ctx.bindings.get(declaration);
      if (bound) return literal(bound.node, bound.context, seen);
      if (declaration && ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent) && ts.isParameter(declaration.parent.parent)) {
        return literal(declaration.initializer, ctx, seen);
      }
      if (declaration && ts.isEnumMember(declaration)) return literal(declaration.initializer, ctx, seen);
      if (declaration && ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent) &&
          declaration.parent.flags & ts.NodeFlags.Const) return literal(declaration.initializer, ctx, seen);
    }
    /** 템플릿과 클래스 결합 함수 안에서 소스로 확정되는 스타일 토큰을 읽는다. */
    function staticClasses(value: ts.Expression | undefined, ctx: Context): string | undefined {
      if (value && ts.isTemplateExpression(value)) return [value.head.text, ...value.templateSpans.map(({ literal }) => literal.text)].join(" ");
      if (value && ts.isCallExpression(value) && ["cn", "clsx", "classNames", "mergeClasses", "twMerge"].includes(value.expression.getText())) {
        return value.arguments.map((argument) => literal(argument, ctx)).filter(Boolean).join(" ");
      }
      return literal(value, ctx);
    }
    /** 소스에서 확정된 불리언만 사용해 조건 분기를 좁히고 런타임 값은 열어둔다. */
    function truth(value: ts.Expression | undefined, ctx: Context, seen = new Set<ts.Node>()): boolean | undefined {
      if (!value || seen.has(value) || seen.size >= 12) return;
      if (value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword) return value.kind === ts.SyntaxKind.TrueKeyword;
      const visited = new Set([...seen, value]);
      if (ts.isParenthesizedExpression(value)) return truth(value.expression, ctx, visited);
      if (ts.isPrefixUnaryExpression(value) && value.operator === ts.SyntaxKind.ExclamationToken) {
        const resolved = truth(value.operand, ctx, visited);
        return resolved === undefined ? undefined : !resolved;
      }
      if (ts.isBinaryExpression(value)) {
        const op = value.operatorToken.kind;
        if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
          const left = literal(value.left, ctx);
          const right = literal(value.right, ctx);
          if (left !== undefined && right !== undefined) return op === ts.SyntaxKind.EqualsEqualsEqualsToken ? left === right : left !== right;
        }
        if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) {
          const left = truth(value.left, ctx, visited);
          const right = truth(value.right, ctx, visited);
          const dominant = op === ts.SyntaxKind.BarBarToken;
          if (left === dominant || right === dominant) return dominant;
          if (left !== undefined && right !== undefined) return !dominant;
        }
      }
      if (!ts.isIdentifier(value) && !ts.isPropertyAccessExpression(value)) return;
      const bound = propValue(value, ctx);
      if (bound) return truth(bound.node, bound.context, visited);
      const declaration = resolveDeclaration(checker, value);
      if (declaration && ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent) && ts.isParameter(declaration.parent.parent)) {
        return ctx.flags.get((declaration.propertyName ?? declaration.name).getText()) ?? truth(declaration.initializer, ctx, visited);
      }
      if (ts.isPropertyAccessExpression(value) && ctx.flags.has(value.name.text)) {
        const receiver = resolveDeclaration(checker, value.expression);
        if (receiver && ts.isParameter(receiver)) return ctx.flags.get(value.name.text);
      }
      if (declaration && ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent) &&
          declaration.parent.flags & ts.NodeFlags.Const) return truth(declaration.initializer, ctx, visited);
    }
    function event(tag: Tag, attribute: ts.JsxAttribute, ctx: Context, id: string): WireframeEvent {
      const name = attribute.name.getText();
      const value = jsxValue(tag, name);
      const result: WireframeEvent = { id: `${id}:${name}`, name, source: at(attribute), transitions: [] };
      if (!value) return result;
      const mounts = new Set(ctx.mounts);
      const resolve = (expression: ts.Node) => resolveCallback(expression, mounts);
      const declaration = resolveDeclaration(checker, value);
      const hook = resolveHookHandler(checker, declaration);
      const fn = callbackFunction(checker, value) ?? hook?.handler ?? resolve(value);
      if (!fn || !projectFile(root, fn.getSourceFile().fileName)) {
        note(attribute, "Event handler could not be resolved from this JSX usage.");
        return result;
      }
      result.handler = at(fn);
      const graphKey = JSON.stringify([key(fn), ...ctx.mounts.map(key)]);
      if (!graphs.has(graphKey)) graphs.set(graphKey, analyzeCalls(root, checker, fn, hook, { resolve,
        binding: (expression) => resolveCallback.binding(expression, mounts), inspect: () => {} }));
      result.callGraph = graphs.get(graphKey);
      if (goalMode) {
        const targets = result.callGraph?.nodes.flatMap(({kind, source}) => {
          if (kind !== "state-update" || !source || /\(\s*(?:false|null|undefined)\s*\)$/.test(source.snippet)) return [];
          const file = sourceFiles.get(source.file);
          if (!file) return [];
          const offset = file.getPositionOfLineAndCharacter(source.line - 1, source.column - 1);
          let binding: ts.Node | undefined;
          function find(node: ts.Node) {
            if (node.pos > offset || node.end <= offset) return;
            if (ts.isIdentifier(node) && node.getStart(file) === offset) binding = resolveDeclaration(checker, node);
            else ts.forEachChild(node, find);
          }
          find(file);
          if (!binding || !ts.isBindingElement(binding) || !ts.isArrayBindingPattern(binding.parent)) return [];
          const [state, setter] = binding.parent.elements;
          return setter === binding && state ? [key(state)] : [];
        });
        if (targets?.length) writesByEvent.set(result.id, targets);
      }
      const writes = result.callGraph?.nodes.flatMap(({ kind, name, source }) => {
        const state = kind === "state-update" && source && !/\(\s*(?:false|null|undefined)\s*\)$/.test(source.snippet) && states.get(source.file)?.get(name);
        return state && source ? [{ name: state, file: source.file }] : [];
      });
      if (writes?.length) result.writes = writes;
      return result;
    }
    function returned(fn: ts.FunctionLikeDeclaration, ctx: Context): WireframeElement[] {
      if (!fn.body || ctx.active.has(fn)) return [];
      const frame = { ...ctx, active: new Set([...ctx.active, fn]) };
      if (!ts.isBlock(fn.body)) return expression(fn.body, frame);
      const results: WireframeElement[] = [];
      function visit(node: ts.Node, current: Context) {
        if (ts.isReturnStatement(node) && node.expression) { results.push(...expression(node.expression, current)); return; }
        if (ts.isFunctionLike(node)) return;
        if (ts.isIfStatement(node)) {
          const known = truth(node.expression, current);
          if (known !== false) visit(node.thenStatement, known === true ? current : guarded(current, node.expression));
          if (node.elseStatement && known !== true) visit(node.elseStatement, known === false ? current : guarded(current, node.expression, true));
          return;
        }
        ts.forEachChild(node, (child) => visit(child, current));
      }
      visit(fn.body, frame);
      return results;
    }
    function guarded(ctx: Context, guard: ts.Expression, negative = false): Context {
      const condition = negative ? `!(${guard.getText()})` : guard.getText();
      return { ...ctx, guards: [...ctx.guards ?? [], guard], condition: ctx.condition ? compact(`${ctx.condition} && (${condition})`) : compact(condition) };
    }
    function repeated(node: ts.CallExpression, ctx: Context) {
      const access = node.expression;
      if (!ts.isPropertyAccessExpression(access)) return;
      const generated = goalMode && access.expression.getText() === "Array" && access.name.text === "from";
      if (!generated && !["map", "flatMap"].includes(access.name.text)) return;
      const mapper = node.arguments[generated ? 1 : 0];
      const callback = mapper && callbackFunction(checker, mapper);
      if (!callback) return;
      const declaration = resolveDeclaration(checker, access.expression);
      const array = ts.isArrayLiteralExpression(access.expression) ? access.expression : declaration && ts.isVariableDeclaration(declaration) &&
        ts.isVariableDeclarationList(declaration.parent) && declaration.parent.flags & ts.NodeFlags.Const ? declaration.initializer : undefined;
      const parameter = callback.parameters[0];
      // 소스에 값이 명시된 탭은 전부 읽고, 서버 목록은 JSX 템플릿 하나로 남긴다.
      if (ctx.navigation && parameter && array && ts.isArrayLiteralExpression(array) && array.elements.length <= 30) {
        return array.elements.flatMap((value) => returned(callback, { ...ctx, bindings: new Map([...ctx.bindings, [parameter, { node: value, context: ctx }]]) }));
      }
      const items = returned(callback, ctx);
      if (!items.length) return [];
      const item = element(node, ctx, access.name.text, { kind: "list" }, items);
      item.repeat = compact(access.expression.getText());
      return [item];
    }
    function expression(node: ts.Expression, ctx: Context, text = false): WireframeElement[] {
      if (++work > 5000 || ctx.active.size > 40) {
        if (!limit) note(node, "JSX expansion reached the per-screen analysis budget.");
        limit = true;
        return [];
      }
      if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return expression(node.expression, ctx, text);
      if (isMarkup(node)) return markup(node, ctx);
      if (ts.isJsxFragment(node)) return children(node.children, ctx);
      if (ts.isConditionalExpression(node)) {
        const known = truth(node.condition, ctx);
        if (known !== undefined) return expression(known ? node.whenTrue : node.whenFalse, ctx, text);
        return [...expression(node.whenTrue, guarded(ctx, node.condition), text), ...expression(node.whenFalse, guarded(ctx, node.condition, true), text)];
      }
      if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.kind;
        if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
          const known = truth(node.left, ctx);
          return known === false ? [] : expression(node.right, known === true ? ctx : guarded(ctx, node.left), text);
        }
        if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
          return [...expression(node.left, ctx, text), ...expression(node.right, guarded(ctx, node.left, true), text)];
        }
      }
      if (ts.isCallExpression(node)) {
        const repeat = repeated(node, ctx);
        if (repeat) return repeat;
        if (importedName(checker, node.expression, ["react-dom"]) === "createPortal" && node.arguments[0]) {
          return expression(node.arguments[0], ctx, text);
        }
        if (node.arguments.some((arg) => isMarkup(arg) || ts.isJsxFragment(arg))) {
          const fn = callbackFunction(checker, node.expression);
          if (fn && local.has(fn.getSourceFile())) {
            const bindings = new Map(ctx.bindings);
            fn.parameters.forEach((parameter, index) => {
              if (node.arguments[index]) bindings.set(parameter, { node: node.arguments[index], context: ctx });
            });
            return returned(fn, { ...ctx, bindings });
          }
        }
      }
      if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap((item) => expression(item, ctx, text));
      if (ts.isPropertyAccessExpression(node) && node.name.text === "children") return ctx.children;
      const declaration = ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) ? resolveDeclaration(checker, node) : undefined;
      const bound = declaration && ctx.bindings.get(declaration);
      if (bound && !ctx.active.has(node)) return expression(bound.node, { ...bound.context, condition: ctx.condition, guards: ctx.guards,
        active: new Set([...ctx.active, node]) }, text);
      if (declaration && ts.isBindingElement(declaration) && declaration.name.getText() === "children") return ctx.children;
      const prop = propValue(node, ctx);
      if (prop && !ctx.active.has(node)) return expression(prop.node, { ...prop.context, active: new Set([...ctx.active, node]) }, text);
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer && !ctx.active.has(declaration) &&
          (isMarkup(declaration.initializer) || ts.isJsxFragment(declaration.initializer) || ts.isConditionalExpression(declaration.initializer))) {
        return expression(declaration.initializer, { ...ctx, active: new Set([...ctx.active, declaration]) }, text);
      }
      if (!text || node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.TrueKeyword ||
          ts.isIdentifier(node) && node.text === "undefined") return [];
      const item = element(node, ctx, "text", { kind: "text" });
      const label = ts.isNumericLiteral(node) ? node.text : literal(node, ctx);
      if (label) item.label = compact(label);
      else item.binding = compact(node.getText());
      return [item];
    }
    function children(nodes: readonly ts.JsxChild[], ctx: Context): WireframeElement[] {
      return nodes.flatMap((node) => {
        if (ts.isJsxText(node)) {
          const label = compact(node.text);
          return label ? [{ ...element(node, ctx, "text", { kind: "text" }), label }] : [];
        }
        if (ts.isJsxExpression(node)) return node.expression ? expression(node.expression, ctx, true) : [];
        return expression(node, ctx);
      });
    }
    function component(tag: Tag, ctx: Context, slots: WireframeElement[]) {
      const fn = renderFunction(checker, tag.tagName, deferred);
      if (!fn || !local.has(fn.getSourceFile())) return;
      const props = new Map<string, Bound>();
      const flags = new Map<string, boolean>();
      for (const property of tag.attributes.properties) {
        if (!ts.isJsxAttribute(property)) continue;
        const name = property.name.getText();
        const value = jsxValue(tag, name);
        if (value) props.set(name, { node: value, context: ctx });
        else if (!property.initializer) flags.set(name, true);
      }
      return returned(fn, { ...ctx, mounts: [...ctx.mounts, tag], props, flags, children: slots });
    }
    function markup(node: Markup, ctx: Context): WireframeElement[] {
      if (separateEntries?.has(node) && node !== entries[0]?.node) return [];
      const tag = opening(node);
      const name = tag.tagName.getText();
      const router = importedName(checker, tag.tagName, routerPackages);
      if (router === "Navigate") return [];
      if (router === "Outlet") return ctx.outlet();
      const role = literal(jsxValue(tag, "role"), ctx);
      const classes = staticClasses(jsxValue(tag, "className"), ctx);
      const childContext = name === "nav" || role === "navigation" || role === "tablist" ? { ...ctx, navigation: true } : ctx;
      const slots = ts.isJsxElement(node) ? children(node.children, childContext) : [];
      if (name === "Suspense" || name.endsWith(".Provider")) return slots;
      const isComponent = /^[A-Z]/.test(name) || ts.isPropertyAccessExpression(tag.tagName);
      const rendered = isComponent && !router ? component(tag, ctx, slots) : undefined;
      const visual = router === "Link" || router === "NavLink" ? { kind: "link" as const } : rendered !== undefined ?
        { kind: "component" as const } : visualTag(name, role, classes);
      const item = element(tag, ctx, name, visual, rendered ?? slots);
      const disabled = goalMode && (jsxValue(tag, "disabled") ?? jsxValue(tag, "aria-disabled"));
      if (disabled) conditionNodes.set(item.id, [...(ctx.guards ?? []), disabled]);
      if (item.kind === "nav" && classes?.split(/\s+/).includes("bottom-0")) item.region = "footer";
      const label = jsxValue(tag, "aria-label") ?? jsxValue(tag, "alt") ?? jsxValue(tag, "placeholder") ?? jsxValue(tag, "label");
      const labelText = literal(label, ctx);
      if (labelText) item.label = compact(labelText);
      else if (label) item.binding = compact(label.getText());
      for (const property of tag.attributes.properties) {
        if (ts.isJsxAttribute(property) && /^on[A-Z]/.test(property.name.getText())) item.events.push(event(tag, property, ctx, item.id));
      }
      const href = jsxAttribute(tag, router ? "to" : "href");
      const path = href && literal(jsxValue(tag, href.name.getText()), ctx);
      // 동적 링크도 선언은 알 수 있다. 목적지는 런타임에서 실제 href와 클릭을 대조한다.
      if (dynamicLinks && href && !path && !item.events.some(event => event.name === "onClick") &&
          (router === "Link" || router === "NavLink" || name === "a")) {
        item.events.push({ id: `${item.id}:link`, name: "Link", source: at(href), navigation: ctx.navigation, transitions: [] });
      }
      if (href && path && /^\/(?![/\\])[^\\\s]*$/.test(path)) {
        item.events.push({ id: `${item.id}:link`, name: "Link", source: at(href), path, navigation: ctx.navigation, transitions: [] });
        if (ctx.navigation) paths.set(path, item.label ?? item.children.find(({ label }) => label)?.label ?? path);
      }
      if (rendered === undefined && isComponent && !router && !slots.length && visual.kind === "section") {
        note(tag, "Component markup could not be resolved from this JSX usage.");
        return [{ ...item, kind: "component" }];
      }
      const labelForTarget = item.label ?? name;
      const surface = item.kind === "overlay" || /(?:Modal|Dialog|BottomSheet|Popup|Drawer)$/.test(name) && rendered?.length &&
        (ctx.condition || jsxAttribute(tag, "open") || jsxAttribute(tag, "isOpen") || jsxAttribute(tag, "visible"));
      if (surface && !isTransientTarget({ id: name, title: labelForTarget })) {
        overlays.push({ element: item, presentation: /(?:Sheet|Drawer)$/.test(name) ? "sheet" : /Popup$/.test(name) ? "popup" : "dialog" });
      }
      if (item.kind === "component" && !item.events.length && !item.condition && rendered?.length) return rendered;
      if (item.kind === "section" && !item.children.length && !item.region && !item.events.length && !item.label) return [];
      return [item];
    }
    function route(index: number): WireframeElement[] {
      const entry = entries[index];
      if (!entry) return [];
      let nested: WireframeElement[] | undefined;
      const ctx: Context = { mounts: [], active: new Set(), props: new Map(), flags: new Map(), bindings: new Map(), children: [],
        outlet: () => nested ??= route(index + 1) };
      const fn = entry.component ? renderFunction(checker, entry.node, deferred) : undefined;
      const view = fn && local.has(fn.getSourceFile()) ? returned(fn, ctx) : expression(entry.node, ctx);
      return view.length ? view : ctx.outlet();
    }
    function guardDependencies(id: string) {
      const references = new Map<string, SourceLocation>();
      const queries = new Map<string, SourceLocation>();
      const urlReads = new Map<string, SourceLocation>();
      const uses = new Set<ts.Node>();
      let visited = 0;
      function visit(node: ts.Node, depth: number) {
        if (visited++ > 1800 || depth > 10) return;
        if (ts.isIdentifier(node)) {
          const declaration = resolveDeclaration(checker, node);
          if (declaration && local.has(declaration.getSourceFile()) && !uses.has(declaration)) {
            uses.add(declaration);
            const location = at(node);
            references.set(goalMode ? key(declaration) : `${at(declaration).file}:${node.text}`, location);
            if (ts.isVariableDeclaration(declaration) && declaration.initializer) visit(declaration.initializer, depth + 1);
            if (ts.isBindingElement(declaration) && ts.isVariableDeclaration(declaration.parent.parent) && declaration.parent.parent.initializer) {
              visit(declaration.parent.parent.initializer, depth + 1);
            }
          }
        }
        if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && /^(useSearchParams|URLSearchParams)$/.test(node.expression.getText()) ||
            ts.isPropertyAccessExpression(node) && node.name.text === "search" && /location$/i.test(node.expression.getText())) {
          urlReads.set(key(node), at(node));
        }
        if (ts.isCallExpression(node) && ["useQuery", "useInfiniteQuery", "useSuspenseQuery"].includes(
          importedName(checker, node.expression, ["@tanstack/react-query"]) ?? "")) {
          const options = node.arguments[0];
          if (options && ts.isObjectLiteralExpression(options)) {
            for (const property of options.properties) {
              if (ts.isPropertyAssignment(property) && property.name.getText() === "queryFn") {
                let found = false;
                function readCall(child: ts.Node) {
                  if (ts.isCallExpression(child)) {
                    const declaration = resolveDeclaration(checker, child.expression);
                    if (integrationCall(checker, child.expression)?.kind === "api" || declaration &&
                        /[/\\]api[/\\]/.test(declaration.getSourceFile().fileName) && local.has(declaration.getSourceFile())) {
                      queries.set(key(child), at(child));
                      found = true;
                    }
                  }
                  ts.forEachChild(child, readCall);
                }
                readCall(property.initializer);
                if (!found) queries.set(key(property), at(property));
              }
            }
          }
        }
        ts.forEachChild(node, (child) => visit(child, depth));
      }
      const conditions = conditionNodes.get(id) ?? [];
      for (const condition of conditions) visit(condition, 0);
      return { references, urlReads: [...urlReads.values()], queries: [...queries.values()], conditions: conditions.map(at) };
    }
    return { elements: route(0), sites, unresolved, overlays, paths, guardDependencies, writesByEvent };
  }
  return { read, at };
}
