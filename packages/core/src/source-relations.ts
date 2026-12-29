import { dirname, relative, resolve } from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { matchPath } from "react-router";
import ts from "typescript";
import { integrationCall } from "./integration-calls.js";
import { callbackFunction } from "./jsx-callbacks.js";
import { createProjectCode, functionNode, projectFile, resolveDeclaration, sourceLocation } from "./project-code.js";
import { importedName, isStateUpdate, isStoreDeclaration, resolveStoreAction } from "./state-calls.js";
import { indexWireframeRoutes, renderFunction } from "./wireframe-routes.js";
import type { RenderEntry } from "./wireframe-routes.js";
import { indexSourceNavigation } from "./source-navigation.js";
import type { CodeNode, CodeRelation } from "./structure.js";
import type { PlannedTarget } from "./plan.js";

type Evidence = PlannedTarget["evidence"][number];
type DeclaredRoute = { path: string; evidence: Evidence; requiresAuth?: boolean };
type Kind = CodeNode["kind"];
type Relation = CodeRelation["kind"];
type Trace = { entryId: string; relationIds: string[]; anchors: string[] };

function componentTag(node: ts.Node) {
  return (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && /^[A-Z]/.test(node.tagName.getText());
}

function namedOwner(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  for (let parent: ts.Node | undefined = node; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent) && "body" in parent && parent.body &&
      (parent.name || ts.isVariableDeclaration(parent.parent))) return parent;
  }
}

function enclosingCondition(node: ts.Node, owner: ts.Node): ts.Expression | undefined {
  for (let parent = node.parent; parent && parent !== owner; parent = parent.parent) {
    if (ts.isConditionalExpression(parent)) return parent.condition;
    if (ts.isIfStatement(parent)) return parent.expression;
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return parent.left;
  }
}

/** Records the branch that contains the JSX or call without scheduling any other branches. */
function guardedBranch(node: ts.Node, owner: ts.Node) {
  for (let child = node, parent = node.parent; parent && parent !== owner; child = parent, parent = parent.parent) {
    if (ts.isConditionalExpression(parent) && child !== parent.condition)
      return { expression: parent.condition, label: child === parent.whenTrue ? "When true" : "When false" };
    if (ts.isIfStatement(parent) && child !== parent.expression)
      return { expression: parent.expression, label: child === parent.thenStatement ? "When true" : "When false" };
    if (ts.isBinaryExpression(parent) && child === parent.right && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
      return { expression: parent.left, label: "When true" };
  }
}

/** 라우트 선언을 인용한 구체적인 진입점은 같은 선언의 미분석 후보를 대신한다. */
export function coversDeclaredRoute(target: PlannedTarget, declaration: DeclaredRoute) {
  if (target.kind !== "route" || !target.path) return false;
  if (target.path === declaration.path) return true;
  const { file, line, quote } = declaration.evidence;
  return target.evidence.some((part) => part.file === file && part.line === line && part.quote.includes(quote)) &&
    Boolean(matchPath({ path: declaration.path, caseSensitive: true }, new URL(target.path, "http://localhost").pathname));
}

/** 인벤토리의 JS/TS 파일에서 내부 의존성, 화면 구성, 실제 선언에 연결되는 호출을 추출한다. */
export function indexSourceRelations(root: string, files: readonly string[],
  options: { wireframes?: boolean; codeFlow?: boolean; appDirectory?: string } = {}) {
  const localPaths = new Set(files);
  const eligible = new Set(files.filter((file) => /\.[cm]?[jt]sx?$/i.test(file)));
  const { checker, sources } = createProjectCode(root, [...eligible], options.appDirectory);
  const byFile = new Map(sources.map((source) => [relative(root, source.fileName).replaceAll("\\", "/"), source] as const)
    .filter(([file]) => eligible.has(file)));
  const local = new Set(options.codeFlow ? sources.filter((file) => {
    try { return projectFile(root, realpathSync(file.fileName)); } catch { return false; }
  }) : byFile.values());
  const nodes = new Map<string, CodeNode>();
  const relations = new Map<string, CodeRelation>();
  const dependencies = new Map<string, string[]>();
  const outgoing = new Map<string, { edges: string[]; children: [string, ts.Node, number][] }>();
  const declaredRoutes = new Map<string, DeclaredRoute>();
  const routers = ["react-router", "react-router-dom"];
  const inApp = (source: ts.SourceFile) => !options.appDirectory || projectFile(options.appDirectory, source.fileName);
  const localImport = (from: string, specifier: string) => {
    const path = specifier.split(/[?#]/, 1)[0];
    const target = relative(root, path.startsWith("/") ? resolve(root, "." + path) : resolve(root, dirname(from), path)).replaceAll("\\", "/");
    const entries = [target, ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"].flatMap((extension) =>
      [target + extension, target + "/index" + extension])];
    return entries.find((candidate) => localPaths.has(candidate));
  };

  for (const [file, source] of byFile) {
    const deps = new Set<string>();
    function visit(node: ts.Node) {
      const value = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier :
        ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          ts.isIdentifier(node.expression) && node.expression.text === "require") ? node.arguments[0] : undefined;
      if (value && ts.isStringLiteralLike(value)) {
        const resolved = checker.getSymbolAtLocation(value)?.declarations?.[0]?.getSourceFile();
        const resolvedPath = resolved && relative(root, resolved.fileName).replaceAll("\\", "/");
        const connected = resolvedPath && localPaths.has(resolvedPath) ? resolvedPath : value.text.startsWith(".") || /^\/(?!\/)/.test(value.text) ?
          localImport(file, value.text) : undefined;
        if (connected && connected !== file) deps.add(connected);
      }
      if (inApp(source) && (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && importedName(checker, node.tagName, routers) === "Route") {
        const pathAttr = node.attributes.properties.find((item) => ts.isJsxAttribute(item) && item.name.getText() === "path");
        const attrs = node.attributes.properties;
        const value = pathAttr && ts.isJsxAttribute(pathAttr) ? pathAttr.initializer : undefined;
        const element = attrs.find((item) => ts.isJsxAttribute(item) && ["Component", "element"].includes(item.name.getText()));
        const jsx = element && ts.isJsxAttribute(element) && element.initializer && ts.isJsxExpression(element.initializer) ? element.initializer.expression : undefined;
        const redirect = jsx && (ts.isJsxElement(jsx) || ts.isJsxSelfClosingElement(jsx)) &&
          importedName(checker, ts.isJsxElement(jsx) ? jsx.openingElement.tagName : jsx.tagName, routers) === "Navigate";
        if (value && ts.isStringLiteral(value) && /^\/(?:[^/\\\s#][^\\\s#]*)?$/.test(value.text) && jsx && !redirect &&
            !/(^|\/)(test[s]?|__tests__|fixtures)(\/|$)/i.test(file)) {
          const line = source.getLineAndCharacterOfPosition(value.getStart(source)).line + 1;
          declaredRoutes.set(value.text, { path: value.text, evidence: { file, line, quote: value.getText(source) } });
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    dependencies.set(file, [...deps].sort());
  }
  for (const file of files.filter((path) => /\.html?$/i.test(path))) {
    const absolute = resolve(root, file);
    try {
      if (!projectFile(root, absolute) || realpathSync(absolute) !== absolute) continue;
      const html = readFileSync(absolute, "utf8");
      const linked = [...html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)]
        .flatMap(([, specifier]) => !/^(?:\/\/|\w+:)/.test(specifier) ? localImport(file, specifier) ?? [] : []);
      dependencies.set(file, [...new Set(linked)].sort());
    } catch { /* 사라진 문서에는 현재 의존 관계가 없다. */ }
  }

  function atOffset(source: ts.SourceFile, offset: number): ts.Node {
    let result: ts.Node = source;
    for (;;) {
      const next: ts.Node | undefined = ts.forEachChild(result, (child) => child.getFullStart() <= offset && offset < child.end ? child : undefined);
      if (!next) return result;
      result = next;
    }
  }

  function location(node: ts.Node) {
    const value = sourceLocation(root, node);
    return { ...value, snippet: value.snippet.slice(0, options.codeFlow ? 1600 : 420) };
  }

  function nodeFor(node: ts.Node, kind: Kind, name: string) {
    const source = location(node);
    const id = `${kind}:${source.file}:${source.line}:${source.column}`;
    if (!nodes.has(id)) nodes.set(id, { id, kind, name: name.replace(/\s+/g, " ").slice(0, 105), source });
    return id;
  }

  function connect(from: string, to: string, kind: Relation, label: string, at: ts.Node, provenance: CodeRelation["provenance"] = "source") {
    const source = location(at);
    const id = JSON.stringify([from, to, kind, source.line, source.column]);
    if (!relations.has(id)) relations.set(id, { id, from, to, kind, label, source, provenance });
    return id;
  }

  function nameOf(fn: ts.FunctionLikeDeclaration) {
    return fn.name?.getText() ?? (ts.isVariableDeclaration(fn.parent) || ts.isPropertyAssignment(fn.parent) ? fn.parent.name.getText() : "Callback");
  }

  function fnNode(fn: ts.FunctionLikeDeclaration) {
    const name = nameOf(fn);
    const kind = /^use[A-Z]/.test(name) ? "hook" : /^[A-Z]/.test(name) ? "component" : "function";
    return nodeFor(fn, kind, name);
  }

  /** Returns the properties a hook actually returns, excluding returns in nested callbacks. */
  function returnedProperties(fn: ts.FunctionLikeDeclaration) {
    const properties: (ts.PropertyAssignment | ts.ShorthandPropertyAssignment)[] = [];
    function visit(node: ts.Node) {
      if (ts.isFunctionLike(node)) return;
      const expression = ts.isReturnStatement(node) ? node.expression : node === fn.body && ts.isExpression(node) ? node : undefined;
      let value = expression;
      while (value && ts.isParenthesizedExpression(value)) value = value.expression;
      if (value && ts.isObjectLiteralExpression(value)) {
        properties.push(...value.properties.filter((item) => ts.isPropertyAssignment(item) || ts.isShorthandPropertyAssignment(item)));
      }
      ts.forEachChild(node, visit);
    }
    if (fn.body) visit(fn.body);
    return properties;
  }

  function scan(owner: ts.Node, from: string, follow: (id: string, child: ts.Node, priority: number) => void) {
    const saved = outgoing.get(from);
    if (saved) {
      for (const [id, child, priority] of saved.children) follow(id, child, priority);
      return saved.edges;
    }
    const edges: string[] = [];
    const children: [string, ts.Node, number][] = [];
    const values = new Map<ts.Symbol, string>();
    const edgeLimit = options.codeFlow ? 115 : 40;
    outgoing.set(from, { edges, children });
    function enqueue(id: string, child: ts.Node, priority = 0) {
      children.push([id, child, priority]);
      follow(id, child, priority);
    }
    function add(id: string, kind: Relation, label: string, site: ts.Node, child?: ts.Node, priority = 0) {
      if (edges.length >= edgeLimit) return;
      edges.push(connect(from, id, kind, label, site));
      if (child) enqueue(id, child, priority);
    }
    function bind(name: ts.Node, id: string) {
      const symbol = checker.getSymbolAtLocation(name);
      if (symbol) values.set(symbol, id);
    }
    function sourcesOf(node: ts.Node) {
      const ids = new Set<string>();
      function collect(at: ts.Node) {
        if (ts.isIdentifier(at)) {
          const symbol = ts.isShorthandPropertyAssignment(at.parent) && at.parent.name === at
            ? checker.getShorthandAssignmentValueSymbol(at.parent) : checker.getSymbolAtLocation(at);
          const id = symbol && values.get(symbol);
          if (id) ids.add(id);
        }
        ts.forEachChild(at, collect);
      }
      collect(node);
      return ids;
    }
    function traceValue(node: ts.VariableDeclaration) {
      const value = node.initializer;
      if (!value) return;
      const sources = sourcesOf(value);
      if (sources.size) {
        const id = nodeFor(node, "state", node.name.getText());
        for (const input of sources) edges.push(connect(input, id, "passes", "Derives data", value));
        if (ts.isIdentifier(node.name)) bind(node.name, id);
        return;
      }
      if (!ts.isCallExpression(value) || !ts.isObjectBindingPattern(node.name) || !/^use[A-Z]/.test(value.expression.getText())) return;
      const hook = functionNode(resolveDeclaration(checker, value.expression));
      if (!hook || !local.has(hook.getSourceFile())) return;
      for (const item of node.name.elements) {
        const name = (item.propertyName ?? item.name).getText();
        const property = returnedProperties(hook).find((part) => part.name.getText() === name);
        if (property && ts.isIdentifier(item.name)) bind(item.name, nodeFor(property, "state", name));
      }
    }
    function connectGuard(id: string, site: ts.Node) {
      const branch = guardedBranch(site, owner);
      if (!branch) return;
      const { expression, label } = branch;
      const condition = nodeFor(expression, "condition", expression.getText());
      add(condition, "uses", "Checks condition", expression);
      for (const input of sourcesOf(expression)) edges.push(connect(input, condition, "reads", "Reads condition input", expression));
      edges.push(connect(condition, id, "guards", label, site));
    }
    function visit(node: ts.Node) {
      if (edges.length >= edgeLimit) return;
      if (node !== owner && ts.isFunctionLike(node)) return;
      if (options.codeFlow && ts.isVariableDeclaration(node)) traceValue(node);
      if (componentTag(node) && (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))) {
        const fn = callbackFunction(checker, node.tagName);
        const target = fn && local.has(fn.getSourceFile()) ? fn : undefined;
        const child = target ? fnNode(target) : nodeFor(node, "component", node.tagName.getText());
        add(child, "renders", "Renders", node, target);
        const guard = options.codeFlow ? undefined : enclosingCondition(node, owner);
        if (guard) {
          const condition = nodeFor(guard, "condition", guard.getText());
          add(condition, "uses", "Checks condition", guard);
          if (edges.length < edgeLimit) edges.push(connect(condition, child, "guards", "Controls visibility", node));
        }
        if (options.codeFlow) connectGuard(child, node);
      }
      if (ts.isJsxAttribute(node) && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
        const value = node.initializer.expression;
        const name = node.name.getText();
        if (/^on[A-Z]/.test(name)) {
          const fn = callbackFunction(checker, value);
          const target = fn && local.has(fn.getSourceFile()) ? fn : undefined;
          const event = nodeFor(node, "event", name);
          add(event, "handles", "Defines event", node);
          if (target) {
            const id = fnNode(target);
            if (edges.length < edgeLimit) edges.push(connect(event, id, "calls", "Invokes handler", node));
            enqueue(id, target, 1);
          }
          return;
        }
        if (!/^aria-|^data-|^(style|className|key|ref)$/.test(name) && componentTag(node.parent.parent) && !ts.isJsxElement(value) && !ts.isJsxSelfClosingElement(value)) {
          const consumer = node.parent.parent;
          if (ts.isJsxOpeningElement(consumer) || ts.isJsxSelfClosingElement(consumer)) {
            const fn = callbackFunction(checker, consumer.tagName);
            const child = fn && local.has(fn.getSourceFile()) ? fnNode(fn) : nodeFor(consumer, "component", consumer.tagName.getText());
            const data = nodeFor(value, "state", `${name} = ${value.getText()}`);
            add(data, "reads", "Reads prop value", value);
            if (edges.length < edgeLimit) edges.push(connect(data, child, "passes", `Passes ${name}`, node));
            if (options.codeFlow) for (const input of sourcesOf(value)) edges.push(connect(input, data, "passes", "Supplies prop", value));
          }
        }
      }
      if (ts.isCallExpression(node)) {
        const expression = node.expression;
        const declaration = resolveDeclaration(checker, expression);
        const store = resolveStoreAction(checker, declaration);
        const boundary = integrationCall(checker, expression);
        const react = importedName(checker, expression, ["react"]);
        const query = importedName(checker, expression, ["@tanstack/react-query", "@apollo/client", "swr"]);
        const effect = options.codeFlow && (react === "useEffect" || react === "useLayoutEffect" || react === "useInsertionEffect");
        const queryId = options.codeFlow && query && query !== "useQueryClient" ? nodeFor(node, "hook", expression.getText()) : undefined;
        const fn = functionNode(declaration);
        if (effect) {
          const id = nodeFor(node, "hook", expression.getText());
          add(id, "uses", "Registers effect", node);
          const argument = node.arguments[0];
          const callback = argument && callbackFunction(checker, argument);
          if (callback && local.has(callback.getSourceFile())) {
            const child = fnNode(callback);
            edges.push(connect(id, child, "calls", "Effect callback", argument));
            enqueue(child, callback, 2);
          }
        } else if (queryId) {
          add(queryId, "uses", "Configures query", node);
          if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) bind(node.parent.name, queryId);
        } else if (boundary?.kind === "state-update") {
          add(nodeFor(node, "state", expression.getText()), "writes", "Updates query state", node);
        } else if (boundary) {
          const id = nodeFor(node, boundary.kind === "router" ? "route" : boundary.kind, expression.getText());
          add(id, boundary.kind === "api" ? "request" : "calls", boundary.kind === "api" ? "Requests data" : "Calls", node);
          if (options.codeFlow) connectGuard(id, node);
        }
        else if (isStateUpdate(checker, declaration) || store) {
          const target = store?.action;
          add(nodeFor(target ?? node, store ? "store" : "state", expression.getText()), "writes", "Updates state", node,
            target && local.has(target.getSourceFile()) ? target : undefined);
        } else if (declaration && local.has(declaration.getSourceFile()) && isStoreDeclaration(checker, declaration)) {
          add(nodeFor(declaration, "store", expression.getText()), "reads", "Reads store", node);
        } else if (fn && local.has(fn.getSourceFile())) {
          const id = fnNode(fn);
          const hook = nodes.get(id)?.kind === "hook";
          add(id, hook ? "uses" : "calls", hook ? "Uses hook" : "Calls", node, fn, hook ? 3 : 1);
          if (options.codeFlow) connectGuard(id, node);
        } else if (react === "useState" || react === "useReducer" || react === "useContext" || query) {
          add(nodeFor(node, "hook", expression.getText()), "reads", query ? "Reads query state" : options.codeFlow ? "Initializes state or context" : "Reads state", node);
        }
        for (const argument of node.arguments) {
          const callback = functionNode(argument);
          if (callback && ts.isPropertyAccessExpression(expression) && ["map", "flatMap"].includes(expression.name.text)) {
            add(fnNode(callback), "uses", "Renders collection items", argument, callback, 1);
          }
          if (callback && !effect && (react === "useEffect" || query)) {
            const id = fnNode(callback);
            add(id, "uses", "Registers callback", argument, callback);
          }
          if (query && ts.isObjectLiteralExpression(argument)) {
            for (const property of argument.properties) {
              if (!ts.isPropertyAssignment(property)) continue;
              const name = property.name.getText();
              if (queryId && name === "enabled") {
                const condition = nodeFor(property.initializer, "condition", property.initializer.getText());
                add(condition, "uses", "Reads query condition", property);
                edges.push(connect(condition, queryId, "guards", "Enables query", property));
              }
              if (name !== "queryFn" && !(queryId && name === "select")) continue;
              const handler = functionNode(property.initializer) ?? functionNode(resolveDeclaration(checker, property.initializer));
              if (handler && local.has(handler.getSourceFile())) {
                const id = fnNode(handler);
                if (queryId) {
                  edges.push(connect(queryId, id, "calls", name === "select" ? "Selects query result" : "Runs query function", property));
                  enqueue(id, handler, 4);
                } else add(id, "reads", "Uses query function", property, handler);
              }
            }
          }
          if (options.codeFlow && !query && ts.isObjectLiteralExpression(argument)) {
            for (const property of argument.properties) {
              if (!ts.isPropertyAssignment(property)) continue;
              const handler = functionNode(property.initializer);
              if (handler) add(fnNode(handler), "passes", `Passes ${property.name.getText()} callback`, property, handler, 4);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(owner);
    if (options.codeFlow && ts.isFunctionLike(owner) && "body" in owner) {
      for (const property of returnedProperties(owner)) {
        for (const input of sourcesOf(ts.isPropertyAssignment(property) ? property.initializer : property.name)) {
          const id = nodeFor(property, "state", property.name.getText());
          if (input !== id) edges.push(connect(input, id, "passes", "Returns data", property));
        }
      }
    }
    return edges;
  }

  /** 후보의 원본 인용 줄을 AST에 연결하고 관계를 화면 단위로 제한해 저장한다. */
  function trace(target: PlannedTarget): Trace {
    const entryId = `screen:${target.id}`;
    const first = target.evidence[0];
    nodes.set(entryId, { id: entryId, name: target.title, kind: "screen", source: first && reference(first) });
    const relationIds = new Set<string>();
    const anchors = new Set<string>();
    const queued = new Set<string>();
    const queue: { id: string; node: ts.Node; depth: number; priority: number }[] = [];
    const schedule = (id: string, node: ts.Node, depth: number, priority = 0) => {
      if (queued.has(id) || depth > (options.codeFlow ? 8 : 4) || queued.size >= (options.codeFlow ? 160 : 30)) return;
      queued.add(id);
      queue.push({ id, node, depth, priority });
    };
    for (const item of target.evidence.slice(0, 8)) {
      const source = byFile.get(item.file);
      const start = source?.getLineStarts()[item.line - 1];
      if (!source || start === undefined) continue;
      const line = source.text.slice(start, source.getLineStarts()[item.line] ?? source.end);
      const offset = line.indexOf(item.quote);
      if (offset < 0) continue;
      const site = atOffset(source, start + offset);
      const owner = namedOwner(site);
      let tag: ts.Node | undefined = site;
      while (tag && tag !== owner && !ts.isJsxOpeningElement(tag) && !ts.isJsxSelfClosingElement(tag)) tag = tag.parent;
      const isRoute = target.kind === "route" && tag && (ts.isJsxOpeningElement(tag) || ts.isJsxSelfClosingElement(tag)) &&
        tag.attributes.properties.some((attr) => ts.isJsxAttribute(attr) && attr.name.getText() === "path" &&
          attr.initializer && ts.isStringLiteral(attr.initializer) && attr.initializer.text === target.path);
      const anchor = isRoute ? tag : owner;
      if (!anchor) continue;
      const id = isRoute ? nodeFor(anchor, "route", target.path ?? target.title) : fnNode(owner!);
      anchors.add(id);
      relationIds.add(connect(entryId, id, "enters", isRoute ? "Declared route" : "Related declaration", site, isRoute ? "source" : "inferred"));
      schedule(id, anchor, 0, 5);
    }
    while (queue.length) {
      if (relationIds.size >= (options.codeFlow ? 630 : 95)) break;
      if (options.codeFlow) queue.sort((a, b) => b.priority - a.priority || a.depth - b.depth);
      const { id, node, depth } = queue.shift()!;
      for (const edge of scan(node, id, (childId, child, priority) => schedule(childId, child, depth + 1, priority))) {
        relationIds.add(edge);
      }
    }
    return { entryId, relationIds: [...relationIds], anchors: [...anchors].sort() };
  }

  const indexedRoutes = indexWireframeRoutes(root, checker, [...byFile.values()].filter((source) => inApp(source) &&
    !/(^|\/)(tests?|__tests__|fixtures|examples)\//i.test(relative(root, source.fileName).replaceAll("\\", "/"))));
  for (const { path, factory, basename, entries, source: { file, line, snippet } } of indexedRoutes.values()) {
    if (factory === "createHashRouter" || factory === "createMemoryRouter") continue;
    const address = (basename && basename !== "/" ? basename.replace(/\/$/, "") : "") + path;
    const requiresAuth = entries.some(({ node }) => {
      const tag = ts.isJsxElement(node) ? node.openingElement.tagName : ts.isJsxSelfClosingElement(node) ? node.tagName : node;
      if (/^(?:Require(?:Auth|Login|Session)|Protected(?:Route|Layout)|(?:Auth|Login|Session)Guard|AuthenticatedRoute)$/i.test(tag.getText())) return true;
      const fn = renderFunction(checker, tag);
      if (!fn?.body || !projectFile(root, fn.getSourceFile().fileName)) return false;
      const body = fn.body.getText();
      return /\b(?:isAuthenticated|isLoggedIn|useAuth|useSession|authStore|AuthContext|currentUser)\b/i.test(body) &&
        /(?:<Navigate\b|\b(?:redirect|navigate|replace)\s*\(|\b(LoginRequired|SignInRequired)\b)/.test(body) &&
        /\b(?:login|sign[ -]?in|unauthenticated|auth[ -]?required)\b/i.test(body);
    });
    declaredRoutes.set(address, { path: address, evidence: { file, line, quote: snippet.slice(0, 240) }, requiresAuth });
  }
  const wireframeRoutes = options.wireframes ? Array.from(indexedRoutes.values(),
    ({ path, source: { file, line, snippet } }) => ({ path, evidence: { file, line, quote: snippet.slice(0, 240) } })) : undefined;
  /** 라우트의 실제 JSX 자식부터 읽는다. Suspense의 fallback 속성은 본문 진입점과 구분한다. */
  function renderedFiles({ node, component }: RenderEntry) {
    const files = new Set<string>();
    function resolveComponent(expression: ts.Node) {
      const fn = renderFunction(checker, expression);
      const file = fn && relative(root, fn.getSourceFile().fileName).replaceAll("\\", "/");
      if (file && localPaths.has(file)) files.add(file);
    }
    function rendered(expression: ts.Node) {
      if (ts.isJsxElement(expression)) {
        resolveComponent(expression.openingElement.tagName);
        for (const child of expression.children) rendered(child);
      } else if (ts.isJsxSelfClosingElement(expression)) resolveComponent(expression.tagName);
      else if (ts.isJsxFragment(expression)) for (const child of expression.children) rendered(child);
      else if (ts.isJsxExpression(expression) && expression.expression) rendered(expression.expression);
      else if (ts.isParenthesizedExpression(expression)) rendered(expression.expression);
      else if (ts.isConditionalExpression(expression)) { rendered(expression.whenTrue); rendered(expression.whenFalse); }
      else if (ts.isBinaryExpression(expression)) rendered(expression.right);
    }
    if (component) resolveComponent(node);
    else rendered(node);
    return [...files];
  }
  const routeSources = new Map([...indexedRoutes].map(([path, { entries, source }]) => [path, {
    declaration: source.file, entryComponents: entries.length ? renderedFiles(entries.at(-1)!) : [],
    components: [...new Set([...entries].reverse().flatMap(renderedFiles))],
  }]));
  const routeComponents = new Map<string, Set<string>>();
  for (const { declaration, components } of routeSources.values()) {
    const known = routeComponents.get(declaration) ?? new Set<string>();
    for (const component of components) known.add(component);
    routeComponents.set(declaration, known);
  }
  for (const entry of routeSources.values()) {
    // 라우터에서 직접 가져오는 공통 provider 등은 각 진입점에 적용한다. 다른 라우트의 독립 화면은 제외한다.
    const declared = routeComponents.get(entry.declaration);
    for (const dependency of dependencies.get(entry.declaration) ?? []) {
      if (!declared?.has(dependency)) entry.components.push(dependency);
    }
  }
  return { trace, nodes, relations, dependencies, declaredRoutes, wireframeRoutes, routeSources,
    navigation: indexSourceNavigation(root, checker, indexedRoutes, new Map([...byFile].filter(([, source]) => inApp(source)))) };
}

function reference(item: Evidence) {
  return { file: item.file, line: item.line, column: 1, snippet: item.quote };
}
