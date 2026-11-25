import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import { matchRoutes } from "react-router";
import type { RouteObject } from "react-router";
import ts from "typescript";

type RouteRecord = RouteObject & { pattern: string; children?: RouteRecord[]; declaration: string };
type RouteMatch =
  | { status: "matched"; pattern: string; key: string; params: Record<string, string> }
  | { status: "unknown"; reason: string };

function attribute(tag: ts.JsxOpeningLikeElement, name: string) {
  return tag.attributes.properties.find((item): item is ts.JsxAttribute =>
    ts.isJsxAttribute(item) && item.name.getText() === name);
}

function literal(item: ts.JsxAttribute | undefined) {
  const value = item?.initializer;
  if (!value) return undefined;
  if (ts.isStringLiteral(value)) return value.text;
  if (ts.isJsxExpression(value) && value.expression && ts.isStringLiteralLike(value.expression)) return value.expression.text;
}

function jsxTag(node: ts.Node) {
  if (ts.isJsxElement(node)) return node.openingElement;
  if (ts.isJsxSelfClosingElement(node)) return node;
}

/**
 * 프로젝트 JSX의 BrowserRouter 선언을 읽어 순수 URL 매칭 어댑터를 만든다.
 * 소스에 근거가 없는 경로는 실제 브라우저 탐색 결과에서 개별 화면으로 유지한다.
 */
export async function createBrowserRouterAdapter(root: string) {
  const files = ts.sys.readDirectory(root, [".tsx", ".jsx"], ["**/node_modules/**", "**/dist/**", "**/.git/**", "**/.app-storyboard/**"]);
  const routes: RouteRecord[] = [];
  const basenames = new Set<string>();
  let unknownBasename = false;

  for (const file of files) {
    const source = ts.createSourceFile(file, await readFile(file, "utf8"), ts.ScriptTarget.Latest, true);
    const aliases = new Map<string, string>();
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      if (!["react-router", "react-router-dom"].includes(statement.moduleSpecifier.text)) continue;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const binding of bindings.elements) aliases.set(binding.name.text, binding.propertyName?.text ?? binding.name.text);
      }
    }

    function children(nodes: ts.NodeArray<ts.JsxChild>, parent: string): RouteRecord[] {
      return nodes.flatMap((node) => {
        if (ts.isJsxFragment(node)) return children(node.children, parent);
        const tag = jsxTag(node);
        if (!tag || aliases.get(tag.tagName.getText()) !== "Route" || tag.attributes.properties.some(ts.isJsxSpreadAttribute)) return [];
        const path = literal(attribute(tag, "path"));
        if (path === undefined && attribute(tag, "path")) return [];
        const pattern = path?.startsWith("/") ? path : [parent.replace(/\/$/, ""), path].filter(Boolean).join("/") || "/";
        const declaration = relative(root, file) + ":" + tag.getStart(source);
        if (attribute(tag, "index")) return [{ index: true, pattern: parent || "/", declaration }];
        const nested = ts.isJsxElement(node) ? children(node.children, pattern) : [];
        if (!path && !nested.length) return [];
        return [{ path, children: nested, pattern, declaration }];
      });
    }

    function visit(node: ts.Node) {
      const tag = jsxTag(node);
      const name = tag && aliases.get(tag.tagName.getText());
      if (tag && name === "BrowserRouter") {
        const basename = attribute(tag, "basename");
        const value = literal(basename);
        if ((basename && value === undefined) || tag.attributes.properties.some(ts.isJsxSpreadAttribute)) unknownBasename = true;
        else basenames.add(value || "/");
      }
      if (name === "Routes" && ts.isJsxElement(node)) routes.push(...children(node.children, ""));
      ts.forEachChild(node, visit);
    }
    visit(source);
  }

  return {
    match(url: URL): RouteMatch {
      if (unknownBasename || basenames.size > 1) return { status: "unknown", reason: "BrowserRouter basename is ambiguous." };
      const basename = basenames.values().next().value;
      if (!basename) return { status: "unknown", reason: "No statically confirmed BrowserRouter declaration." };
      try {
        const matches = matchRoutes(routes, url.pathname, basename);
        const leaf = matches?.at(-1);
        if (!leaf) return { status: "unknown", reason: "No statically confirmed route matches this pathname." };
        const pattern = (basename === "/" ? "" : basename.replace(/\/$/, "")) + leaf.route.pattern;
        const params = Object.fromEntries(Object.entries(leaf.params).filter((entry): entry is [string, string] => entry[1] !== undefined));
        return { status: "matched", pattern, params, key: leaf.route.declaration };
      } catch {
        return { status: "unknown", reason: "BrowserRouter declarations could not be matched safely." };
      }
    },
  };
}
