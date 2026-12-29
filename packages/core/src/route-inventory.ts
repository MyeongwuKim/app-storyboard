import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import { projectFile, resolveDeclaration } from "./project-code.js";
import { importedName } from "./state-calls.js";
import { navigationRoles } from "./role-conditions.js";
import type { AnalysisRun } from "./result.js";
import { indexWireframeRoutes, jsxAttribute, jsxValue, routerPackages } from "./wireframe-routes.js";

/** 앱 밖의 경로, 생성물, 테스트 및 심볼릭 링크를 원본 모듈로 해석하지 않는다. */
function localFile(root: string, file: string) {
  if (!projectFile(root, file) || /(?:^|[\\/])(?:\.|(?:dist|build|coverage|tests?|__tests__|e2e)[\\/])|\.(?:spec|test|stories)\./i.test(relative(root, file))) return false;
  try { return ts.sys.fileExists(file) && realpathSync(file) === resolve(file); } catch { return false; }
}

/** Vite 진입점이 명확할 때만 그 모듈에서 시작한다. 앱 전체를 훑어 다른 엔트리의 경로를 섞지 않는다. */
function entryFiles(root: string) {
  const index = resolve(root, "index.html");
  if (!ts.sys.fileExists(index)) {
    const mains = ["src/main", "main"].flatMap(name => ["tsx", "jsx", "ts", "js"].map(ext => resolve(root, name + "." + ext)));
    const found = mains.filter(file => localFile(root, file));
    return found.length === 1 ? found : [];
  }
  const html = localFile(root, index) && ts.sys.readFile(index);
  if (!html) return [];
  const files: string[] = [];
  for (const [, src] of html.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<script\b[^>]*\ssrc\s*=\s*["']([^"']+)["']/gi)) {
    const url = URL.parse(src, "http://local.test/");
    if (url?.origin !== "http://local.test" || !/\.[cm]?[jt]sx?$/.test(url.pathname)) continue;
    const file = resolve(root, "." + url.pathname);
    if (localFile(root, file)) files.push(file);
  }
  return files;
}

/** 경로 별칭과 메뉴의 리터럴 타입을 읽되 tsconfig의 include나 외부 의존성으로 탐색 범위를 넓히지 않는다. */
function routeProgram(root: string, entries: string[]) {
  const configHost = {
    ...ts.sys, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic: () => undefined,
    fileExists: (file: string) => localFile(root, file),
    readFile: (file: string) => localFile(root, file) ? ts.sys.readFile(file) : undefined,
  };
  const config = ts.getParsedCommandLineOfConfigFile(resolve(root, "tsconfig.json"), {}, configHost);
  const app = config?.projectReferences?.find(ref => ref.path === resolve(root, "tsconfig.app.json"));
  const appOptions = app && ts.getParsedCommandLineOfConfigFile(app.path, {}, configHost)?.options;
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    ...config?.options, ...appOptions,
    allowJs: true, jsx: ts.JsxEmit.Preserve, types: [], noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const lib = dirname(ts.getDefaultLibFilePath(options));
  const allowed = (file: string) => dirname(file) === lib && /[\\/]lib[.\w-]*\.d\.ts$/.test(file) ||
    /\.[cm]?[jt]sx?$/.test(file) && localFile(root, file);
  host.fileExists = file => allowed(file) && ts.sys.fileExists(file);
  host.readFile = file => allowed(file) ? ts.sys.readFile(file) : undefined;
  return ts.createProgram(entries, options, host);
}

/** 경로 상수와 객체 속성의 선언을 따라가며 실행 중 정해지는 값은 건너뛴다. */
function literal(checker: ts.TypeChecker, node: ts.Expression, depth = 0): string | undefined {
  if (depth > 12) return;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node))
    return literal(checker, node.expression, depth + 1);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literal(checker, node.left, depth + 1);
    const right = literal(checker, node.right, depth + 1);
    if (left !== undefined && right !== undefined) return left + right;
  }
  if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node)) return;
  const declaration = resolveDeclaration(checker, node);
  if (declaration && (ts.isPropertyAssignment(declaration) || ts.isVariableDeclaration(declaration) &&
      declaration.parent.flags & ts.NodeFlags.Const) && declaration.initializer)
    return literal(checker, declaration.initializer, depth + 1);
}

/** 라우터 별칭과 웹·모바일 런타임 조건으로 선택한 컴포넌트를 같은 방식으로 분류한다. */
function routerName(checker: ts.TypeChecker, tag: ts.JsxOpeningLikeElement) {
  const name = importedName(checker, tag.tagName, routerPackages);
  if (name || !/Router$/.test(tag.tagName.getText())) return name;
  const decl = resolveDeclaration(checker, tag.tagName);
  const value = decl && ts.isVariableDeclaration(decl) && decl.initializer;
  if (!value) return;
  if (!ts.isConditionalExpression(value)) return importedName(checker, value, routerPackages);
  const choices = [value.whenTrue, value.whenFalse].map(item => importedName(checker, item, routerPackages));
  if (choices.includes("BrowserRouter") && choices.includes("HashRouter")) return "BrowserRouter";
}

function rendersScreen(checker: ts.TypeChecker, tag: ts.JsxOpeningLikeElement) {
  let element = jsxValue(tag, "element") ?? jsxValue(tag, "Component");
  while (element && ts.isParenthesizedExpression(element)) element = element.expression;
  if (!element || element.kind === ts.SyntaxKind.NullKeyword || element.kind === ts.SyntaxKind.FalseKeyword) return false;
  const view = ts.isJsxElement(element) ? element.openingElement : ts.isJsxSelfClosingElement(element) ? element : undefined;
  return importedName(checker, view?.tagName ?? element, routerPackages) !== "Navigate";
}

/** 오버레이를 그리지 않는 분기는 리다이렉트 후보로 남겨 두고 기본 화면으로 직접 이동하는 키만 복원한다. */
function emptyBranches(node: ts.SwitchStatement) {
  // 로딩 UI도 같은 키로 분기하므로 본문 렌더 함수에서 반환한 null만 사용한다.
  const fn = ts.findAncestor(node, ts.isFunctionLike);
  const name = fn && (ts.isVariableDeclaration(fn.parent) ? fn.parent.name : fn.name);
  if (!name || !/^render/i.test(name.getText())) return [];
  const empty: string[] = [];
  let keys: string[] = [];
  for (const clause of node.caseBlock.clauses) {
    if (ts.isCaseClause(clause) && ts.isStringLiteralLike(clause.expression)) keys.push(clause.expression.text);
    if (!clause.statements.length) continue;
    const first = clause.statements[0];
    if (ts.isReturnStatement(first) && first.expression?.kind === ts.SyntaxKind.NullKeyword) empty.push(...keys);
    keys = [];
  }
  return empty;
}

/** 메뉴 항목의 유한한 문자열 타입만 조합해 실제 이동 버튼으로 연결된 하위 경로를 구한다. */
function childPaths(checker: ts.TypeChecker, input: ts.Expression) {
  if (!ts.isBinaryExpression(input) || input.operatorToken.kind !== ts.SyntaxKind.PlusToken) return [];
  const prefix = literal(checker, input.left);
  if (!prefix?.endsWith("/")) return [];
  let type = checker.getTypeAtLocation(input.right);
  // strict 옵션이 꺼지면 중첩 map의 매개변수가 any가 되므로 원본 튜플의 원소 타입을 확인한다.
  const key = ts.isIdentifier(input.right) && resolveDeclaration(checker, input.right);
  if (type.flags & ts.TypeFlags.Any && key && ts.isParameter(key) && key.parent.parameters[0] === key) {
    const call = key.parent.parent;
    if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "map")
      type = checker.getTypeAtLocation(call.expression.expression).getNumberIndexType() ?? type;
  }
  const keys = type.isUnion() ? type.types : [type];
  return keys.flatMap(key => key.isStringLiteral() && /^[\w-]+$/.test(key.value) ? [prefix + key.value] : []);
}

/** 경로 사전은 화면 수집과 소스 기반 진입점 해석에 동일한 상수 규칙을 사용한다. */
export function routeDictionary(checker: ts.TypeChecker, node: ts.VariableDeclaration) {
  if (ts.isIdentifier(node.name) && node.initializer &&
      /^(?:route_?paths?|route_?map|routes)$/i.test(node.name.text)) {
    let value = node.initializer;
    while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) value = value.expression;
    if (ts.isObjectLiteralExpression(value)) {
      const entries = new Map<string, string>();
      for (const prop of value.properties) {
        if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) continue;
        const path = literal(checker, prop.initializer);
        if (path?.match(/^#?\//)) entries.set(prop.name.text, path);
      }
      if (entries.size) return entries;
    }
  }
}

/** 앱에서 선언한 화면 경로를 중복 없이 반환한다. 웹과 앱이 라우터를 바꿔 쓰면 브라우저 주소를 우선한다. */
export async function routeInventory(appDirectory: string): Promise<NonNullable<AnalysisRun["routeInventory"]>> {
  const root = await realpath(appDirectory);
  const entries = entryFiles(root);
  if (!entries.length) return { paths: [], hash: false };
  const program = routeProgram(root, entries);
  const checker = program.getTypeChecker();
  const sources = program.getSourceFiles().filter(source => !source.isDeclarationFile && projectFile(root, source.fileName));
  const paths = new Set<string>();
  const dictionaries = new Map<ts.Declaration, Map<string, string>>();
  const empty = new Set<string>();
  const destinations: ts.Expression[] = [];
  const links: ts.Expression[] = [];
  const basenames = new Set<string>();
  let ambiguous = false;
  let hash = false;
  let browser = false;
  function basename(value: string | undefined) {
    if (value === undefined || value && !/^\/(?!\/)[^\\?#\s]*$/.test(value) || /(?:^|\/)\.\.?(?:\/|$)/.test(value)) {
      ambiguous = true;
    } else basenames.add(value.replace(/\/+$/, ""));
  }
  function add(path: string) {
    if (path.startsWith("#/")) { hash = true; path = path.slice(1); }
    if (/^\/(?![/\\])[^#\\\s]*$/.test(path) && !/\?(?!\/|$)|:\/\/|\/\.\.?(?:\/|$)/.test(path))
      paths.add(path.replace(/\/+$/, "") || "/");
  }

  function visit(node: ts.Node, parent = "/") {
    if (ts.isVariableDeclaration(node)) {
      const entries = routeDictionary(checker, node);
      if (entries) dictionaries.set(node, entries);
    }
    if (ts.isSwitchStatement(node) && /route/i.test(node.expression.getText()))
      for (const key of emptyBranches(node)) empty.add(key);
    if (ts.isCallExpression(node) && node.arguments[0] && /(?:^|\.)(?:goPage|navigate)$/.test(node.expression.getText()))
      destinations.push(node.arguments[0]);
    const tag = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : undefined;
    if (tag) {
      const name = routerName(checker, tag);
      if (name === "Link" || name === "NavLink" || tag.tagName.getText() === "a") {
        const destination = jsxValue(tag, name ? "to" : "href");
        if (destination) links.push(destination);
      }
      if (name === "MemoryRouter") return;
      if (name === "HashRouter" || name === "BrowserRouter") {
        hash ||= name === "HashRouter";
        browser ||= name === "BrowserRouter";
        const base = jsxValue(tag, "basename");
        if (tag.attributes.properties.some(ts.isJsxSpreadAttribute) || !base && jsxAttribute(tag, "basename")) ambiguous = true;
        basename(base ? literal(checker, base) : "/");
      }
      if (name === "Route") {
        const path = jsxValue(tag, "path");
        const segment = path && literal(checker, path);
        if (tag.attributes.properties.some(ts.isJsxSpreadAttribute) || jsxAttribute(tag, "path") && segment === undefined) return;
        const full = segment === undefined ? parent : /^#?\//.test(segment) ? segment :
          parent.replace(/\/$/, "") + "/" + segment;
        if ((path || jsxAttribute(tag, "index")) && rendersScreen(checker, tag)) add(full);
        if (ts.isJsxElement(node)) for (const child of node.children) visit(child, full);
        return;
      }
    }
    ts.forEachChild(node, child => visit(child, parent));
  }
  for (const source of sources) visit(source);
  // 객체형 라우터는 와이어프레임과 같은 선언 해석을 사용하고 주소창으로 진입할 수 없는 메모리 경로는 제외한다.
  if (sources.some(source => /\b(?:createBrowserRouter|createHashRouter|useRoutes)\b/.test(source.text))) {
    for (const route of indexWireframeRoutes(root, checker, sources).values()) {
      if (!route.factory || route.factory === "createMemoryRouter") continue;
      hash ||= route.factory === "createHashRouter";
      browser ||= route.factory === "createBrowserRouter";
      if (route.factory !== "useRoutes") basename(route.basename);
      add(route.path);
    }
  }
  if (hash && dictionaries.size) {
    for (const entries of dictionaries.values())
      for (const [key, path] of entries) if (!empty.has(key)) add(path);
    for (const input of destinations) {
      if (ts.isPropertyAccessExpression(input) || ts.isElementAccessExpression(input)) {
        const dictionary = resolveDeclaration(checker, input.expression);
        const key = ts.isPropertyAccessExpression(input) ? input.name.text : literal(checker, input.argumentExpression);
        const path = dictionary && key && dictionaries.get(dictionary)?.get(key);
        if (path) add(path);
      } else if (ts.isIdentifier(input) && /_?route_?path$/i.test(input.text)) {
        const path = literal(checker, input);
        if (path) add(path);
      }
    }
    for (const input of destinations)
      for (const path of childPaths(checker, input))
        if (paths.has(path.slice(0, path.lastIndexOf("/")))) add(path);
  }
  if (ambiguous || basenames.size > 1 || hash && browser) return { paths: [], hash: hash && !browser };
  const [base = ""] = basenames;
  const full = (path: string) => base && path === "/" ? base : base + path;
  const roleHints = [...links, ...destinations].flatMap(input => {
    const roles = navigationRoles(root, checker, input);
    if (!roles.length) return [];
    const path = literal(checker, input)?.replace(/^#\//, "/").replace(/\/$/, "");
    return path && paths.has(path) ? roles.map(role => ({ path: full(path), ...role })) : [];
  });
  const unique = [...new Map(roleHints.map(hint => [JSON.stringify(hint), hint])).values()];
  return { paths: [...paths].map(full).sort(), hash, ...(unique.length ? { roleHints: unique } : {}) };
}
