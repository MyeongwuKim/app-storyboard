import ts from "typescript";
import { resolveDeclaration, sourceLocation } from "./project-code.js";
import { importedName } from "./state-calls.js";
import { jsxValue, renderFunction, routerPackages } from "./wireframe-routes.js";
import type { WireframeRoute } from "./wireframe-routes.js";
import type { ApplicationStructure } from "./structure.js";

type Root = NonNullable<ApplicationStructure["navigation"]>[number];
const localPath = /^\/(?![/\\])[^#\\?:*\s]*$/;

function stringValue(checker: ts.TypeChecker, node: ts.Node | undefined, depth = 0): ts.StringLiteralLike | undefined {
  if (!node || depth > 4) return;
  if (ts.isStringLiteralLike(node)) return node;
  const declaration = resolveDeclaration(checker, node);
  if (declaration && (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration))) {
    return stringValue(checker, declaration.initializer, depth + 1);
  }
}

function property(item: ts.ObjectLiteralExpression, name: string) {
  return item.properties.find((entry): entry is ts.PropertyAssignment =>
    ts.isPropertyAssignment(entry) && entry.name.getText().replace(/^['"]|['"]$/g, "") === name)?.initializer;
}

function unwrap(value: ts.Expression | undefined) {
  while (value && (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value))) value = value.expression;
  return value;
}

/** 공유 레이아웃의 내비게이션 JSX와 반복 링크를 실제 라우트 선언에 연결한다. */
export function indexSourceNavigation(root: string, checker: ts.TypeChecker, routes: ReadonlyMap<string, WireframeRoute>,
  sources: ReadonlyMap<string, ts.SourceFile>): Root[] {
  const layoutFiles = new Set([...routes.values()].flatMap(({ source }) => sources.get(source.file) ?? []));
  const layoutBodies = new Set<ts.Node>();
  for (const route of routes.values()) for (const { node, component } of route.entries.slice(0, -1)) {
    const tag = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : undefined;
    const fn = (component || tag) && renderFunction(checker, tag?.tagName ?? node);
    if (fn?.body) layoutBodies.add(fn.body);
    layoutFiles.add(node.getSourceFile());
  }
  const menus: { score: number; links: Root[] }[] = [];
  const visitedMenus = new Set<ts.Node>();
  const allowedFiles = new Set(sources.values());
  const visitedBodies = new Set<ts.Node>();
  function scan(scope: ts.Node, followComponents: boolean) {
    if (followComponents) {
      if (visitedBodies.has(scope) || !allowedFiles.has(scope.getSourceFile())) return;
      visitedBodies.add(scope);
    }
    function visit(node: ts.Node) {
      if (followComponents && (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node))) {
        const fn = renderFunction(checker, node.tagName);
        if (fn?.body) scan(fn.body, true);
      }
      if (ts.isJsxElement(node)) {
        const tag = node.openingElement;
        const role = stringValue(checker, jsxValue(tag, "role"))?.text;
        if (!visitedMenus.has(node) && (tag.tagName.getText() === "nav" || role === "navigation" || role === "tablist")) {
          visitedMenus.add(node);
          const links = new Map<string, Root>();
          function add(path: ts.StringLiteralLike, label?: string) {
            if (!localPath.test(path.text) || !routes.has(path.text) || links.has(path.text)) return;
            const title = (label?.trim() || path.text.split("/").filter(Boolean).at(-1) || "Root")
              .replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
            const { file, line, snippet } = sourceLocation(root, path);
            links.set(path.text, { path: path.text, label: title, evidence: { file, line, quote: snippet } });
          }
          function collect(at: ts.Node) {
            if (ts.isJsxElement(at) || ts.isJsxSelfClosingElement(at)) {
              const link = ts.isJsxElement(at) ? at.openingElement : at;
              const type = importedName(checker, link.tagName, routerPackages);
              const destination = type === "Link" || type === "NavLink" ? jsxValue(link, "to") :
                link.tagName.getText() === "a" ? jsxValue(link, "href") : undefined;
              const path = stringValue(checker, destination);
              const text = ts.isJsxElement(at) ? at.children.filter(ts.isJsxText).map((part) => part.text.trim()).filter(Boolean).join(" ") : "";
              const label = stringValue(checker, jsxValue(link, "aria-label"))?.text || text;
              const before = links.size;
              if (destination && ts.isPropertyAccessExpression(destination) && ts.isIdentifier(destination.expression)) {
                for (let owner = at.parent; owner && owner !== node; owner = owner.parent) {
                  if (!ts.isArrowFunction(owner) || !ts.isCallExpression(owner.parent)) continue;
                  const call = owner.parent;
                  const parameter = owner.parameters[0]?.name;
                  if (!ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== "map" ||
                      !parameter || !ts.isIdentifier(parameter) || parameter.text !== destination.expression.text) continue;
                  const list = resolveDeclaration(checker, call.expression.expression);
                  const items = unwrap(list && ts.isVariableDeclaration(list) ? list.initializer : call.expression.expression);
                  if (items && ts.isArrayLiteralExpression(items)) for (const item of items.elements) {
                    if (!ts.isObjectLiteralExpression(item)) continue;
                    const to = stringValue(checker, property(item, destination.name.text));
                    const name = stringValue(checker, property(item, "label") ?? property(item, "labelKey") ?? property(item, "title"));
                    if (to) add(to, name?.text);
                  }
                  break;
                }
              }
              if (path && links.size === before) add(path, label);
            }
            ts.forEachChild(at, collect);
          }
          node.children.forEach(collect);
          const style = jsxValue(tag, "className")?.getText() ?? "";
          if (links.size >= 2) menus.push({ links: [...links.values()], score: role === "tablist" || /\bbottom-0\b/.test(style) ? 2 : 1 });
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(scope);
  }
  for (const body of layoutBodies) scan(body, true);
  for (const file of layoutFiles) scan(file, false);
  return menus.sort((a, b) => b.score - a.score || b.links.length - a.links.length)[0]?.links ?? [];
}
