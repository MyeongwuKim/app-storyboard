import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { matchRoutes } from "react-router";
import type { RouteObject } from "react-router";
import ts from "typescript";
import { createProjectCode, projectFile } from "./project-code.js";
import { indexWireframeRoutes } from "./wireframe-routes.js";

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

async function browserModules(root: string) {
  const html = await readFile(resolve(root, "index.html"), "utf8").catch(() => "");
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)];
  const paths = new Set(scripts.flatMap(([, name]) => {
    const url = URL.parse(name, "http://local.test/");
    return url?.origin === "http://local.test" ? [resolve(root, "." + url.pathname)] : [];
  }));
  const sources: ts.SourceFile[] = [];
  const options = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true };
  for (const file of paths) {
    if (!projectFile(root, file) || !/\.[cm]?[jt]sx?$/.test(file)) continue;
    const text = await readFile(file, "utf8").catch(() => undefined);
    if (text === undefined) continue;
    sources.push(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
    for (const { fileName } of ts.preProcessFile(text, true, true).importedFiles) {
      if (!fileName.startsWith(".")) continue;
      const dependency = ts.resolveModuleName(fileName, file, options, ts.sys).resolvedModule?.resolvedFileName;
      if (dependency) paths.add(dependency);
    }
  }
  return sources;
}

/**
 * 프로젝트 JSX의 BrowserRouter 선언을 읽어 순수 URL 매칭 어댑터를 만든다.
 * 소스에 근거가 없는 경로는 실제 브라우저 탐색 결과에서 개별 화면으로 유지한다.
 */
export async function createBrowserRouterAdapter(root: string) {
  const sources = await browserModules(root);
  const routes: RouteRecord[] = [];
  const basenames = new Set<string>();
  let unknownBasename = false;

  for (const source of sources) {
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
        const declaration = relative(root, source.fileName) + ":" + tag.getStart(source);
        const element = attribute(tag, "element")?.initializer;
        const component = attribute(tag, "Component")?.initializer;
        const staticElement = element && ts.isJsxExpression(element) && element.expression &&
          Boolean(jsxTag(element.expression));
        const staticComponent = component && ts.isJsxExpression(component) && component.expression && ts.isIdentifier(component.expression);
        if (attribute(tag, "index")) return staticElement || staticComponent ? [{ index: true, pattern: parent || "/", declaration }] : [];
        const nested = ts.isJsxElement(node) ? children(node.children, pattern) : [];
        if (!nested.length && (!path || (!staticElement && !staticComponent))) return [];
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
  if (sources.length && !basenames.size && !unknownBasename) {
    const code = createProjectCode(root, sources.map(({ fileName }) => relative(root, fileName)));
    const indexed = indexWireframeRoutes(root, code.checker, code.sources);
    for (const { path, factory, basename, source } of indexed.values()) {
      if (factory !== "createBrowserRouter" || !basename) continue;
      basenames.add(basename);
      routes.push({ path, pattern: path, declaration: `${source.file}:${source.line}:${source.column}:${path}` });
    }
  }

  return {
    navigationTarget(path: string, current: URL) {
      if (unknownBasename || basenames.size !== 1 || !path.startsWith("/") || path.startsWith("//")) return;
      const base = basenames.values().next().value!.replace(/\/$/, "");
      const target = URL.parse(base + path, current);
      if (target?.origin === current.origin && this.match(target).status === "matched") return target;
    },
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
