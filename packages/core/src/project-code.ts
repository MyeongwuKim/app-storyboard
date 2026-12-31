import { isAbsolute, relative, resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import ts from "typescript";
import { decodeSourceId, sourceFingerprint } from "./source-id.js";
import type { SourceLocation } from "./result.js";

export function projectFile(root: string, file: string) {
  const path = relative(root, file);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep) && !path.split(sep).includes("node_modules");
}

export function sourceLocation(root: string, node: ts.Node): SourceLocation {
  const source = node.getSourceFile();
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
  return { file: relative(root, source.fileName).split(sep).join("/"), line: line + 1, column: character + 1, snippet: node.getText(source) };
}

export function resolveDeclaration(checker: ts.TypeChecker, expression: ts.Node) {
  let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expression) ? expression.name : expression);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
}

export function functionNode(node: ts.Node | undefined): ts.FunctionLikeDeclaration | undefined {
  if (node && ts.isVariableDeclaration(node)) return functionNode(node.initializer);
  if (node && ts.isPropertyAssignment(node)) return functionNode(node.initializer);
  if (node && ts.isFunctionLike(node) && "body" in node && node.body) return node;
}

/** 솔루션 tsconfig도 실제 소스가 속한 설정을 찾아 경로 별칭을 적용한다. */
export function compilerOptions(root: string, roots: string[]) {
  const configPath = ts.findConfigFile(root, ts.sys.fileExists);
  if (!configPath) return;
  const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined };
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, host);
  const expected = new Set(roots);
  const referenced = (parsed?.projectReferences ?? []).flatMap(({ path }) => {
    if (!projectFile(root, path)) return [];
    const config = ts.getParsedCommandLineOfConfigFile(path.endsWith(".json") ? path : resolve(path, "tsconfig.json"), {}, host);
    return config ? [{ config, matches: config.fileNames.filter((file) => expected.has(file)).length }] : [];
  }).sort((a, b) => b.matches - a.matches)[0];
  return referenced?.matches ? { ...referenced.config.options, ...parsed?.options,
    paths: { ...referenced.config.options.paths, ...parsed?.options.paths } } : parsed?.options;
}

/** 프로젝트의 원본과 DOM 식별자를 검증하고 같은 스냅샷에서 이벤트 선언을 찾는다. */
export function createProjectCode(root: string, files?: readonly string[], configRoot = root, snapshot?: ReadonlyMap<string, string>) {
  const allowed = snapshot && new Map([...snapshot].map(([name, text]) => [resolve(root, name), text]));
  const roots = allowed ? [...allowed.keys()] : files ? files.map((file) => resolve(root, file)) : ts.sys.readDirectory(root, [".tsx", ".jsx", ".ts", ".js", ".mjs", ".mts", ".cjs", ".cts"],
    ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/.app-storyboard/**"]);
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    ...compilerOptions(configRoot, roots), allowJs: true, jsx: ts.JsxEmit.Preserve, noEmit: true, types: [], skipLibCheck: true,
  };
  // 소스 보드에서는 import를 따라갈 때도 인벤토리에서 검사한 텍스트만 사용한다.
  const host = allowed ? ts.createCompilerHost(options) : undefined;
  if (host && allowed) {
    const read = host.readFile;
    host.readFile = path => {
      const normalized = resolve(path);
      if (allowed.has(normalized)) return allowed.get(normalized);
      if (normalized.endsWith("package.json") || /[\\/]node_modules[\\/].*\.d\.[cm]?ts$/.test(normalized)) return read(path);
    };
  }
  const program = ts.createProgram(roots, options, host);
  const checker = program.getTypeChecker();
  const sourceRoot = realpathSync(root);
  const tags = new Map<string, Map<number, ts.JsxOpeningLikeElement>>();
  const fingerprints = new Map<ts.SourceFile, string>();

  function lookup(id: string) {
    const identity = decodeSourceId(id);
    if (!identity) return;
    const [file, offset, fingerprint] = identity;
    let path: string;
    try { path = realpathSync(resolve(root, file)); } catch { return; }
    if (!projectFile(sourceRoot, path)) return;

    const source = program.getSourceFile(resolve(root, file)) ?? program.getSourceFile(path);
    if (!source) return;
    if (!fingerprints.has(source)) fingerprints.set(source, sourceFingerprint(source.text));
    if (fingerprints.get(source) !== fingerprint) return;
    let byOffset = tags.get(path);
    if (!byOffset) {
      byOffset = new Map();
      const index = byOffset;
      function visit(node: ts.Node) {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) index.set(node.getStart(source), node);
        ts.forEachChild(node, visit);
      }
      visit(source);
      tags.set(path, index);
    }
    const tag = byOffset.get(offset);
    if (!tag) return;
    const inputType = tag.tagName.getText() === "input" && tag.attributes.properties.find((value): value is ts.JsxAttribute =>
      ts.isJsxAttribute(value) && value.name.getText() === "type");
    const inputChange = inputType && inputType.initializer && ts.isStringLiteral(inputType.initializer) &&
      ["search", "file"].includes(inputType.initializer.text);
    const attribute = tag.attributes.properties.find((value): value is ts.JsxAttribute =>
      ts.isJsxAttribute(value) && value.name.getText() === (inputChange ? "onChange" : "onClick"));
    const expression = attribute?.initializer && ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : undefined;
    const handlerDeclaration = expression && resolveDeclaration(checker, expression);
    const declaration = expression && (functionNode(expression) ?? functionNode(handlerDeclaration));
    return {
      source: sourceLocation(root, tag),
      handler: declaration && projectFile(root, declaration.getSourceFile().fileName) ? sourceLocation(root, declaration) : undefined,
      function: declaration,
      expression,
      handlerDeclaration,
      customLink: tag.attributes.properties.some((property) => ts.isJsxSpreadAttribute(property) ||
        ts.isJsxAttribute(property) && /^on[A-Z]/.test(property.name.getText())),
      tag,
    };
  }

  const localSources = program.getSourceFiles().filter((source) => !source.isDeclarationFile && projectFile(root, source.fileName));
  const referenced = new Set(localSources.flatMap((source) => source.statements.filter(ts.isImportDeclaration)
    .flatMap((statement) => checker.getSymbolAtLocation(statement.moduleSpecifier)?.declarations ?? [])));
  const sources = localSources.filter((source) => !/(^|\/)vite\.config\.[cm]?[jt]s$/.test(source.fileName) || referenced.has(source));
  return { lookup, checker, program, sources };
}
