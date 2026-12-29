import ts from "typescript";
import { callbackFunction } from "./jsx-callbacks.js";
import { resolveDeclaration, sourceLocation } from "./project-code.js";
import { importedName } from "./state-calls.js";
import type { SourceLocation } from "./result.js";

type Tag = ts.JsxOpeningLikeElement;
export type RenderEntry = { node: ts.Expression; component?: boolean };
type Factory = "createBrowserRouter" | "createHashRouter" | "createMemoryRouter" | "useRoutes";
export type WireframeRoute = { path: string; source: SourceLocation; entries: RenderEntry[]; parents: string[]; factory?: Factory; basename?: string };
export const routerPackages = ["react-router", "react-router-dom"];
const factories = new Set<string>(["createBrowserRouter", "createHashRouter", "createMemoryRouter", "useRoutes"]);

type Bindings = ReadonlyMap<ts.Declaration, ts.Expression>;

/** 별칭, 재수출, 조건식과 함수의 반환을 따라 React Router 호출에 전달되는 정적 입력을 찾는다. */
function routerCalls(checker: ts.TypeChecker, call: ts.CallExpression) {
  const found: { factory: Factory; routes: ts.Expression; basename?: string; bindings: Bindings }[] = [];
  let visitedNodes = 0;
  function walk(expr: ts.Expression, bindings: Bindings, seen: ReadonlySet<ts.Node>, depth: number,
    invoke?: ts.NodeArray<ts.Expression>) {
    if (seen.has(expr) || depth > 16 || ++visitedNodes > 80) return;
    const visited = new Set([...seen, expr]);
    const next = (node: ts.Expression, args = invoke) => walk(node, bindings, visited, depth + 1, args);
    if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isNonNullExpression(expr)) {
      next(expr.expression);
      return;
    }
    if (ts.isConditionalExpression(expr)) { next(expr.whenTrue); next(expr.whenFalse); return; }
    if (ts.isCallExpression(expr)) { next(expr.expression, expr.arguments); return; }
    const target = resolveDeclaration(checker, expr);
    const name = importedName(checker, expr, routerPackages) ??
      (target && /\/node_modules\/(?:react-router|react-router-dom)\//.test(target.getSourceFile().fileName.replaceAll("\\", "/")) &&
        "name" in target && target.name && ts.isIdentifier(target.name as ts.Node) ? (target.name as ts.Identifier).text : undefined);
    if (invoke && name && factories.has(name) && invoke[0]) {
      const options = invoke[1] && valueOf(checker, invoke[1], bindings);
      const basename = options && ts.isObjectLiteralExpression(options) && options.properties.find((prop) =>
        ts.isPropertyAssignment(prop) && prop.name.getText().replace(/^['"]|['"]$/g, "") === "basename");
      const base = basename && ts.isPropertyAssignment(basename) && valueOf(checker, basename.initializer, bindings);
      if (basename && (!base || !ts.isStringLiteralLike(base))) return;
      found.push({ factory: name as Factory, routes: invoke[0], bindings, basename: base && ts.isStringLiteralLike(base) ? base.text : "/" });
      return;
    }
    const declaration = target;
    const value = declaration && (bindings.get(declaration) ??
      (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration) || ts.isParameter(declaration) ? declaration.initializer : undefined));
    if (value) { next(value); return; }
    const fn = ts.isArrowFunction(expr) || ts.isFunctionExpression(expr) ? expr :
      declaration && (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) ? declaration : undefined;
    if (!fn?.body || !invoke || !projectFileForRouter(fn.getSourceFile())) return;
    const scoped = new Map(bindings);
    fn.parameters.forEach((parameter, index) => {
      if (invoke[index]) scoped.set(parameter, valueOf(checker, invoke[index], bindings));
    });
    for (const result of returnedExpressions(fn.body)) walk(result, scoped, visited, depth + 1);
  }
  walk(call.expression, new Map(), new Set(), 0, call.arguments);
  return found;
}

const projectFileForRouter = (source: ts.SourceFile) => !source.isDeclarationFile && !source.fileName.split(/[\\/]/).includes("node_modules");

function returnedExpressions(body: ts.ConciseBody) {
  if (!ts.isBlock(body)) return [body];
  const values: ts.Expression[] = [];
  function visit(node: ts.Node) {
    if (ts.isReturnStatement(node) && node.expression) values.push(node.expression);
    else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
  }
  visit(body);
  return values;
}

function valueOf(checker: ts.TypeChecker, expression: ts.Expression, bindings: Bindings, visited = new Set<ts.Node>()): ts.Expression {
  if (visited.has(expression) || visited.size > 16) return expression;
  visited.add(expression);
  if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression) ||
      ts.isNonNullExpression(expression)) return valueOf(checker, expression.expression, bindings, visited);
  const decl = resolveDeclaration(checker, expression);
  const next = decl && (bindings.get(decl) ??
    (ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl) || ts.isParameter(decl) ? decl.initializer : undefined));
  if (next) return valueOf(checker, next, bindings, visited);
  if (ts.isCallExpression(expression)) {
    const target = resolveDeclaration(checker, expression.expression);
    const fn = target && (ts.isVariableDeclaration(target) ? target.initializer : target);
    if (fn && ts.isFunctionLike(fn) && "body" in fn && fn.body && projectFileForRouter(fn.getSourceFile())) {
      const values = returnedExpressions(fn.body);
      if (values.length === 1) {
        const scoped = new Map(bindings);
        fn.parameters.forEach((parameter, index) => {
          if (expression.arguments[index]) scoped.set(parameter, valueOf(checker, expression.arguments[index], bindings, new Set(visited)));
        });
        return valueOf(checker, values[0], scoped, visited);
      }
    }
  }
  return expression;
}

export function jsxAttribute(tag: Tag, name: string) {
  return tag.attributes.properties.find((prop): prop is ts.JsxAttribute => ts.isJsxAttribute(prop) && prop.name.getText() === name);
}

export function jsxValue(tag: Tag, name: string) {
  const initializer = jsxAttribute(tag, name)?.initializer;
  return initializer && ts.isJsxExpression(initializer) ? initializer.expression : initializer;
}

/** 별칭과 React.lazy의 정적 import를 따라 원본 렌더 함수를 찾는다. */
export function renderFunction(checker: ts.TypeChecker, expression: ts.Node, deferred = false) {
  const direct = callbackFunction(checker, expression);
  if (direct) return direct;
  const declaration = resolveDeclaration(checker, expression);
  const lazy = declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  if (!lazy || !ts.isCallExpression(lazy)) return;
  const wrapper = callbackFunction(checker, lazy.expression);
  function callsLazy(node: ts.Node): boolean {
    return ts.isCallExpression(node) && importedName(checker, node.expression, ["react"]) === "lazy" || ts.forEachChild(node, callsLazy) === true;
  }
  if (importedName(checker, lazy.expression, ["react"]) !== "lazy" && (!wrapper?.body || !callsLazy(wrapper.body))) return;
  const loader = lazy.arguments[0];
  if (!loader || !ts.isArrowFunction(loader)) return;
  if (ts.isBlock(loader.body)) {
    for (const statement of loader.body.statements) {
      if (!ts.isReturnStatement(statement) || !statement.expression || !ts.isObjectLiteralExpression(statement.expression)) continue;
      const exported = statement.expression.properties.find((member): member is ts.PropertyAssignment =>
        ts.isPropertyAssignment(member) && member.name.getText() === "default");
      if (exported) return callbackFunction(checker, exported.initializer);
    }
    return;
  }
  if (!ts.isCallExpression(loader.body)) return;
  let target = loader.body;
  // 개발용 정적 보드에서는 단일 로더를 그대로 실행하거나 then에 전달하는 지연 래퍼도 따라간다.
  if (deferred && target.arguments.length === 1 && ts.isArrowFunction(target.arguments[0])) {
    const inner = target.arguments[0].body;
    const wrapper = callbackFunction(checker, target.expression);
    const parameter = wrapper?.parameters[0];
    if (wrapper?.body && parameter && ts.isIdentifier(parameter.name) && ts.isCallExpression(inner)) {
      const usesLoader = (node: ts.Node): boolean => {
        if (ts.isCallExpression(node)) {
          if (resolveDeclaration(checker, node.expression) === parameter) return true;
          if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "then" &&
            node.arguments[0] && resolveDeclaration(checker, node.arguments[0]) === parameter) return true;
        }
        return !!ts.forEachChild(node, usesLoader);
      };
      if (usesLoader(wrapper.body)) target = inner;
    }
  }
  let exportName = "default";
  // React.lazy(() => import(...).then(({ Named }) => ({ default: Named })))도 실제 원본으로 연결한다.
  if (ts.isPropertyAccessExpression(target.expression) && target.expression.name.text === "then") {
    const transform = target.arguments[0];
    if (!transform || !(ts.isArrowFunction(transform) || ts.isFunctionExpression(transform)) || transform.parameters.length !== 1) return;
    const returned = returnedExpressions(transform.body);
    if (returned.length !== 1) return;
    let object = returned[0];
    while (ts.isParenthesizedExpression(object)) object = object.expression;
    if (!ts.isObjectLiteralExpression(object)) return;
    const member = object.properties.find((property): property is ts.PropertyAssignment =>
      ts.isPropertyAssignment(property) && property.name.getText().replace(/^['"]|['"]$/g, "") === "default");
    if (!member) return;
    const parameter = transform.parameters[0].name;
    const value = member.initializer;
    if (ts.isObjectBindingPattern(parameter) && ts.isIdentifier(value)) {
      const binding = parameter.elements.find(({ name }) => ts.isIdentifier(name) && name.text === value.text);
      if (!binding) return;
      exportName = (binding.propertyName ?? binding.name).getText().replace(/^['"]|['"]$/g, "");
    } else if (ts.isIdentifier(parameter) && ts.isPropertyAccessExpression(value) &&
        ts.isIdentifier(value.expression) && value.expression.text === parameter.text) exportName = value.name.text;
    else return;
    const imported = target.expression.expression;
    if (!ts.isCallExpression(imported)) return;
    target = imported;
  }
  // lazy(() => load().then(...))의 load가 같은 모듈의 상수이며 바로 import만 반환할 때만 추적한다.
  if (target.expression.kind !== ts.SyntaxKind.ImportKeyword && !target.arguments.length && ts.isIdentifier(target.expression)) {
    const binding = resolveDeclaration(checker, target.expression);
    const loader = binding && ts.isVariableDeclaration(binding) && binding.getSourceFile() === target.getSourceFile() &&
      (binding.parent.flags & ts.NodeFlags.Const) ? binding.initializer : undefined;
    if (loader && ts.isArrowFunction(loader) && !loader.parameters.length && ts.isCallExpression(loader.body))
      target = loader.body;
  }
  if (target.expression.kind !== ts.SyntaxKind.ImportKeyword) return;
  const path = target.arguments[0];
  if (!path || !ts.isStringLiteralLike(path)) return;
  const module = checker.getSymbolAtLocation(path);
  const member = module && checker.getExportsOfModule(module).find(({ name }) => name === exportName);
  const value = member && (member.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(member) : member);
  const node = value?.valueDeclaration ?? value?.declarations?.[0];
  return node && callbackFunction(checker, node, node);
}

function joinRoute(parent: string, segment: string) {
  if (segment.startsWith("/")) return segment;
  return (parent.replace(/\/$/, "") + "/" + segment).replace(/\/$/, "") || "/";
}

/** React Router의 선언과 상위 레이아웃을 색인한다. 리다이렉트는 화면을 만들지 않는다. */
export function indexWireframeRoutes(root: string, checker: ts.TypeChecker, sources: readonly ts.SourceFile[],
  redirect?: (path: string, source: SourceLocation, tag: Tag) => void) {
  const routes = new Map<string, WireframeRoute>();
  function add(segment: string | undefined, index: boolean, entry: RenderEntry | undefined, anchor: ts.Node,
    parent: string, entries: RenderEntry[], parents: string[], factory?: Factory, basename?: string) {
    const path = segment === undefined ? parent : joinRoute(parent, segment);
    const view = entry ? [...entries, entry] : entries;
    if ((segment !== undefined || index) && entry && /^\/(?![/\\])[^#\\\s]*$/.test(path)) {
      const jsx = entry.node;
      const tag = ts.isJsxElement(jsx) ? jsx.openingElement : ts.isJsxSelfClosingElement(jsx) ? jsx : undefined;
      if (!tag || importedName(checker, tag.tagName, routerPackages) !== "Navigate") {
        const source = sourceLocation(root, anchor);
        const existing = routes.get(path);
        // 조건부 팩토리에서 브라우저와 해시가 같은 배열을 쓰면 웹 문서 주소를 우선한다.
        if (existing?.factory !== "createBrowserRouter" || factory === "createBrowserRouter")
          routes.set(path, { path, source: { ...source, snippet: source.snippet.split("\n")[0].trim() }, entries: view, parents, factory, basename });
      } else redirect?.(path, sourceLocation(root, anchor), tag);
    }
    return { path, entries: view, parents: segment === undefined ? parents : [...parents, path] };
  }
  function visitJsx(node: ts.Node, parent: string, entries: RenderEntry[], parents: string[]) {
    const tag = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : undefined;
    if (tag && importedName(checker, tag.tagName, routerPackages) === "Route") {
      const path = jsxValue(tag, "path");
      const component = jsxValue(tag, "Component");
      const element = jsxValue(tag, "element") ?? component;
      const segment = path && ts.isStringLiteralLike(path) ? path.text : undefined;
      if (path && segment === undefined) return;
      const next = add(segment, Boolean(jsxAttribute(tag, "index")), element ? { node: element, component: element === component } : undefined,
        path ?? tag, parent, entries, parents);
      if (ts.isJsxElement(node)) for (const child of node.children) visitJsx(child, next.path, next.entries, next.parents);
      return;
    }
    ts.forEachChild(node, (child) => visitJsx(child, parent, entries, parents));
  }
  function visitObjects(expression: ts.Expression, parent: string, entries: RenderEntry[], parents: string[], seen: ReadonlySet<ts.Node>,
    context: ReturnType<typeof routerCalls>[number]) {
    const list = valueOf(checker, expression, context.bindings);
    if (!list || !ts.isArrayLiteralExpression(list) || seen.has(list)) return;
    const visited = new Set([...seen, list]);
    for (const route of list.elements) {
      if (!ts.isObjectLiteralExpression(route)) continue;
      const properties = new Map(route.properties.filter(ts.isPropertyAssignment).map((prop) => [prop.name.getText().replace(/^['"]|['"]$/g, ""), prop.initializer]));
      const path = properties.get("path");
      const segment = path && ts.isStringLiteralLike(path) ? path.text : undefined;
      if (path && segment === undefined) continue;
      const component = properties.get("Component");
      const element = properties.get("element") ?? component;
      const next = add(segment, properties.get("index")?.kind === ts.SyntaxKind.TrueKeyword,
        element ? { node: element, component: element === component } : undefined, path ?? route, parent, entries, parents,
        context.factory, context.basename);
      const children = properties.get("children");
      if (children) visitObjects(children, next.path, next.entries, next.parents, visited, context);
    }
  }
  for (const source of sources) {
    visitJsx(source, "/", [], []);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.arguments[0]) {
        for (const context of routerCalls(checker, node)) visitObjects(context.routes, "/", [], [], new Set(), context);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return routes;
}
