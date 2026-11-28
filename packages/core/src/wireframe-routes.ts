import ts from "typescript";
import { callbackFunction } from "./jsx-callbacks.js";
import { resolveDeclaration, sourceLocation } from "./project-code.js";
import { importedName } from "./state-calls.js";
import type { SourceLocation } from "./result.js";

type Tag = ts.JsxOpeningLikeElement;
export type RenderEntry = { node: ts.Expression; component?: boolean };
export type WireframeRoute = { path: string; source: SourceLocation; entries: RenderEntry[]; parents: string[] };
export const routerPackages = ["react-router", "react-router-dom"];

export function jsxAttribute(tag: Tag, name: string) {
  return tag.attributes.properties.find((prop): prop is ts.JsxAttribute => ts.isJsxAttribute(prop) && prop.name.getText() === name);
}

export function jsxValue(tag: Tag, name: string) {
  const initializer = jsxAttribute(tag, name)?.initializer;
  return initializer && ts.isJsxExpression(initializer) ? initializer.expression : initializer;
}

/** 별칭과 React.lazy의 정적 import를 따라 원본 렌더 함수를 찾는다. */
export function renderFunction(checker: ts.TypeChecker, expression: ts.Node) {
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
  const target = loader.body;
  const path = target.arguments[0];
  if (target.expression.kind !== ts.SyntaxKind.ImportKeyword || !path || !ts.isStringLiteralLike(path)) return;
  const module = checker.getSymbolAtLocation(path);
  const member = module && checker.getExportsOfModule(module).find(({ name }) => name === "default");
  const value = member && (member.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(member) : member);
  const node = value?.valueDeclaration ?? value?.declarations?.[0];
  return node && callbackFunction(checker, node, node);
}

function joinRoute(parent: string, segment: string) {
  if (segment.startsWith("/")) return segment;
  return (parent.replace(/\/$/, "") + "/" + segment).replace(/\/$/, "") || "/";
}

/** React Router의 선언과 상위 레이아웃을 색인한다. 리다이렉트는 화면을 만들지 않는다. */
export function indexWireframeRoutes(root: string, checker: ts.TypeChecker, sources: readonly ts.SourceFile[]) {
  const routes = new Map<string, WireframeRoute>();
  function add(segment: string | undefined, index: boolean, entry: RenderEntry | undefined, anchor: ts.Node,
    parent: string, entries: RenderEntry[], parents: string[]) {
    const path = segment === undefined ? parent : joinRoute(parent, segment);
    const view = entry ? [...entries, entry] : entries;
    if ((segment !== undefined || index) && entry && /^\/(?![/\\])[^#\\\s]*$/.test(path)) {
      const jsx = entry.node;
      const tag = ts.isJsxElement(jsx) ? jsx.openingElement : ts.isJsxSelfClosingElement(jsx) ? jsx : undefined;
      if (!tag || importedName(checker, tag.tagName, routerPackages) !== "Navigate") {
        const source = sourceLocation(root, anchor);
        routes.set(path, { path, source: { ...source, snippet: source.snippet.split("\n")[0].trim() }, entries: view, parents });
      }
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
  function visitObjects(expression: ts.Expression, parent: string, entries: RenderEntry[], parents: string[], seen: ReadonlySet<ts.Node>) {
    const declaration = ts.isIdentifier(expression) ? resolveDeclaration(checker, expression) : undefined;
    const list = declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : expression;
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
        element ? { node: element, component: element === component } : undefined, path ?? route, parent, entries, parents);
      const children = properties.get("children");
      if (children) visitObjects(children, next.path, next.entries, next.parents, visited);
    }
  }
  for (const source of sources) {
    visitJsx(source, "/", [], []);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.arguments[0] &&
          ["createBrowserRouter", "createHashRouter", "createMemoryRouter", "useRoutes"].includes(importedName(checker, node.expression, routerPackages) ?? "")) {
        visitObjects(node.arguments[0], "/", [], [], new Set());
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return routes;
}
