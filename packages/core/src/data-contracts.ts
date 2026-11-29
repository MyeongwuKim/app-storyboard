import { getOperationAST, parse, print } from "graphql";
import type { DocumentNode } from "graphql";
import { dirname, resolve } from "node:path";
import ts from "typescript";
import type { DataProfile } from "./plan.js";
import { inlineGraphqlContracts } from "./graphql-contracts.js";
import { compilerOptions } from "./project-code.js";
import { httpReadMatches } from "./http-read.js";

type Source = { path: string; content: string };
type Contract = DataProfile["contracts"][number];
type DraftFixture = DataProfile["fixtures"][number];
type IndexedContract = Contract & { typeText: string };
type ResponseDeclaration = ts.TypeAliasDeclaration | ts.InterfaceDeclaration | ts.EnumDeclaration;

export function importsIn(content: string) {
  return ts.preProcessFile(content, true, true).importedFiles.map(({ fileName }) => fileName);
}

/** 생성된 AST나 정적 GraphQL 문자열을 읽고, 같은 파일의 조회 응답 타입을 연결한다. 대상 소스는 실행하지 않는다. */
export function indexDataContracts(sources: Source[], root = process.cwd(), observed: ReadonlySet<string> = new Set()) {
  const matches = new Map<string, IndexedContract>();
  const ambiguous = new Set<string>();
  function register(contract: IndexedContract) {
    const old = matches.get(contract.operation);
    if (old && (old.document !== contract.document || old.get !== contract.get ||
        old.typeText !== contract.typeText && !(old.get && old.responseFile === contract.responseFile && old.responseType === contract.responseType))) {
      ambiguous.add(contract.operation);
    }
    if (!old || old.responseAnchor && !contract.responseAnchor) matches.set(contract.operation, contract);
  }
  for (const { path, content } of sources) {
    if (!/\.[cm]?[jt]sx?$/.test(path) || !/\b(?:query |DocumentNode|fetch\s*\(|\.get\s*<)/.test(content)) continue;
    const file = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
    const types = new Map(file.statements.filter((node) => ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isEnumDeclaration(node))
      .map((node) => [node.name.text, node]));
    function responseText(root: ResponseDeclaration) {
      const dependencies = new Set([root]);
      const declarations: string[] = [];
      let size = 0;
      function visit(node: ts.Node) {
        if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
          const declared = types.get(node.typeName.text);
          if (declared) dependencies.add(declared);
        }
        ts.forEachChild(node, visit);
      }
      for (const declaration of dependencies) {
        const text = declaration.getText(file);
        if (declarations.length && size + text.length > 18_000) continue;
        declarations.push(text);
        size += text.length;
        visit(declaration);
      }
      return declarations.join("\n");
    }
    function readContract(call: ts.CallExpression, type: ts.TypeNode | undefined) {
      const url = call.arguments[0];
      if (!url || !ts.isStringLiteralLike(url) || !/^\/(?![\/\\])[^#\\\s]+$/.test(url.text) ||
          !type || !ts.isTypeReferenceNode(type) || type.typeArguments?.length) return;
      const definition = types.get(type.typeName.getText(file));
      if (!definition) return;
      const operation = "GET " + url.text;
      register({ operation, get: url.text, document: "", responseFile: path, responseType: definition.name.text,
        source: { file: path, line: file.getLineAndCharacterOfPosition(url.getStart(file)).line + 1, quote: url.getText(file) },
        typeText: responseText(definition) });
    }
    function visitHttp(node: ts.Node) {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "get" &&
          /axios/i.test(node.expression.expression.getText(file))) {
        readContract(node, node.typeArguments?.[0]);
      }
      // const response = await fetch("/path"); const data: Type = await response.json()
      if (ts.isVariableDeclaration(node) && node.type && node.initializer && ts.isAwaitExpression(node.initializer)) {
        const json = node.initializer.expression;
        if (ts.isCallExpression(json) && ts.isPropertyAccessExpression(json.expression) && json.expression.name.text === "json" &&
            ts.isVariableDeclarationList(node.parent) && ts.isVariableStatement(node.parent.parent) && ts.isBlock(node.parent.parent.parent)) {
          const receiver = json.expression.expression.getText(file);
          for (const statement of node.parent.parent.parent.statements) {
            if (statement === node.parent.parent) break;
            if (!ts.isVariableStatement(statement)) continue;
            for (const candidate of statement.declarationList.declarations) {
              if (candidate.name.getText(file) !== receiver || !candidate.initializer || !ts.isAwaitExpression(candidate.initializer)) continue;
              const fetch = candidate.initializer.expression;
              if (ts.isCallExpression(fetch) && fetch.expression.getText(file) === "fetch" &&
                  (fetch.arguments.length === 1 || (fetch.arguments[1] && /^\{\s*method:\s*["']GET["']\s*,?\s*\}$/.test(fetch.arguments[1].getText(file))))) readContract(fetch, node.type);
            }
          }
        }
      }
      ts.forEachChild(node, visitHttp);
    }
    if (/\b(?:fetch\s*\(|\.get\s*<)/.test(content)) visitHttp(file);
    for (const statement of file.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        let initializer = declaration.initializer;
        let responseType: string | undefined;
        while (initializer && (ts.isAsExpression(initializer) || ts.isSatisfiesExpression(initializer))) {
          const reference = initializer.type;
          if (ts.isTypeReferenceNode(reference) && reference.typeArguments?.length) responseType = reference.typeArguments[0].getText(file);
          initializer = initializer.expression;
        }
        if (!initializer) continue;
        try {
          let document: DocumentNode;
          if (ts.isObjectLiteralExpression(initializer) && initializer.getText(file).includes('"kind":"Document"')) {
            document = JSON.parse(initializer.getText(file));
          } else if (ts.isTaggedTemplateExpression(initializer) && /^(gql|graphql)$/.test(initializer.tag.getText(file)) && ts.isNoSubstitutionTemplateLiteral(initializer.template)) {
            document = parse(initializer.template.text);
          } else if (ts.isCallExpression(initializer) && /^(gql|graphql)$/.test(initializer.expression.getText(file)) &&
            initializer.arguments[0] && ts.isStringLiteralLike(initializer.arguments[0])) {
            document = parse(initializer.arguments[0].text);
          } else continue;
          const selected = getOperationAST(document);
          if (selected?.operation !== "query" || !selected.name) continue;
          const operation = selected.name.value;
          const type = types.get(responseType ?? operation + "Query");
          if (!type) continue;
          const line = file.getLineAndCharacterOfPosition(declaration.getStart(file)).line + 1;
          const query = print(document);
          register({ operation, document: query, responseFile: path, responseType: type.name.text,
            source: { file: path, line, quote: declaration.name.getText(file) }, typeText: responseText(type) });
        } catch {
          // 실행 없이 확인할 수 없는 문서나 JSON이 아닌 객체 초기값은 제외한다.
        }
      }
    }
  }
  for (const contract of inlineGraphqlContracts(sources, root, observed)) register(contract);
  for (const operation of ambiguous) matches.delete(operation);
  return matches;
}

/** 이름이 없는 HTTP 관찰은 같은 경로를 가리키는 읽기 계약이 하나일 때만 채택한다. */
export function observedReadContract(contracts: ReturnType<typeof indexDataContracts>, operation: string, queryKeys: readonly string[] = []) {
  const exact = contracts.get(operation);
  if (exact || !operation.startsWith("GET /")) return exact;
  const path = operation.slice(4);
  const matches = [...contracts.values()].filter(({ get }) => get && httpReadMatches(get, path, queryKeys));
  return matches.length === 1 ? matches[0] : undefined;
}

/** JSON Pointer로 지정한 목록 ID가 요청 변수와 상세 응답의 같은 값으로 이어지는지 확인한다. */
export function fixturePointer(value: unknown, pointer: string): unknown {
  if (!pointer) return value;
  if (!pointer.startsWith("/")) return undefined;
  for (const segment of pointer.slice(1).split("/")) {
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** GraphQL의 data를 원본 응답 타입에 대입해 중첩 필드, null, 배열, enum을 검사한다. 앱 코드는 빌드하거나 실행하지 않는다. */
export function validateResponseTypes(root: string, fixtures: { contract: Contract; fixture: DraftFixture; data: unknown }[]) {
  if (!fixtures.length) return;
  const named = fixtures.filter(({ contract }) => !contract.responseAnchor);
  for (const item of fixtures) if (item.contract.responseAnchor) validateInlineResponse(root, item);
  if (!named.length) return;
  const virtualFile = resolve(root, ".storyboard-data-check.ts");
  const content = named.map(({ contract, data }, index) =>
    `const fixture${index}: import(${JSON.stringify("./" + contract.responseFile.replace(/\.[cm]?[jt]sx?$/, ""))}).${contract.responseType} = ${JSON.stringify(data)};`).join("\n");
  const options: ts.CompilerOptions = { noEmit: true, skipLibCheck: true, strict: true, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, types: [] };
  const host = ts.createCompilerHost(options);
  const readSource = host.getSourceFile.bind(host);
  host.getSourceFile = (file, version, ...args) => file === virtualFile
    ? ts.createSourceFile(file, content, version, true) : readSource(file, version, ...args);
  const program = ts.createProgram([virtualFile], options, host);
  const source = program.getSourceFile(virtualFile)!;
  // 모듈의 타입이 any로 해석되면 응답의 유효성을 확인할 수 없다.
  const checker = program.getTypeChecker();
  source.statements.forEach((statement, index) => {
    if (ts.isVariableStatement(statement) && checker.getTypeAtLocation(statement.declarationList.declarations[0].name).flags & ts.TypeFlags.Any) {
      throw new Error(named[index].fixture.operation + ": response type could not be resolved.");
    }
  });
  const diagnostic = [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)][0];
  if (diagnostic) {
    const index = source.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line;
    throw new Error((named[index]?.fixture.operation ?? "Fixture") + ": " + ts.flattenDiagnosticMessageText(diagnostic.messageText, " "));
  }
}

/** 인라인 응답 타입은 원래 호출 범위에서만 해석되는 이름을 포함할 수 있어 그 자리에서 fixture를 검사한다. */
function validateInlineResponse(root: string, { contract, fixture, data }: { contract: Contract; fixture: DraftFixture; data: unknown }) {
  const file = resolve(root, contract.responseFile);
  const raw = ts.sys.readFile(file);
  const anchor = contract.responseAnchor!;
  if (raw === undefined) throw new Error(fixture.operation + ": response source is unavailable.");
  const original = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true);
  const lineStart = original.getLineStarts()[anchor.line - 1];
  const offset = (lineStart ?? -1) + anchor.column - 1;
  function find(node: ts.Node): ts.CallExpression | undefined {
    if (offset < node.getStart(original) || offset >= node.getEnd()) return;
    if (ts.isCallExpression(node) && node.typeArguments?.some((type) =>
      type.getStart(original) === offset && type.getText(original) === contract.responseType)) return node;
    return ts.forEachChild(node, find);
  }
  const call = lineStart === undefined ? undefined : find(original);
  if (!call) throw new Error(fixture.operation + ": response type location changed.");
  const start = call.getStart(original);
  const value = "(" + JSON.stringify(data) + " satisfies " + contract.responseType + ")";
  const content = raw.slice(0, start) + "([" + value + ", " + raw.slice(start, call.getEnd()) + "] as const)[1]" + raw.slice(call.getEnd());
  const options: ts.CompilerOptions = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ESNext, ...compilerOptions(dirname(file), [file]), strict: true, skipLibCheck: true, noEmit: true,
    types: [] };
  const host = ts.createCompilerHost(options);
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) => name === file ? ts.createSourceFile(file, content, version, true) : read(name, version, ...rest);
  const program = ts.createProgram([file], options, host);
  const source = program.getSourceFile(file)!;
  const diagnostic = [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)]
    .find(({ start: position }) => position !== undefined && position > start && position <= start + value.length + 2);
  if (diagnostic) throw new Error(fixture.operation + ": " + ts.flattenDiagnosticMessageText(diagnostic.messageText, " "));
}
