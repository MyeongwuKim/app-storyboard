import { getOperationAST, Kind, parse, print, stripIgnoredCharacters } from "graphql";
import { createHash } from "node:crypto";
import { resolve, relative, sep } from "node:path";
import ts from "typescript";
import { compilerOptions, functionNode, projectFile, resolveDeclaration, sourceLocation } from "./project-code.js";
import type { DataProfile } from "./plan.js";
import { typedRestContract } from "./rest-contracts.js";

type Source = { path: string; content: string };
type Contract = DataProfile["contracts"][number] & { typeText: string };

/** 조회문을 상수, import, 템플릿 조각으로 복원하고 호출 위치의 응답 타입과 연결한다. 앱 코드는 실행하지 않는다. */
export function inlineGraphqlContracts(sources: Source[], root: string, observed: ReadonlySet<string>) {
  const inputs = new Map(sources.filter(({ path }) => /\.[cm]?[jt]sx?$/.test(path))
    .map(({ path, content }) => [resolve(root, path), content]));
  const candidates = [...inputs].filter(([, content]) => /\bquery\s+[_A-Za-z]/.test(content) || /<[^>]+>\s*\(/.test(content));
  if (!candidates.length) return [];
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, ...compilerOptions(root, [...inputs.keys()]),
    jsx: ts.JsxEmit.Preserve, allowJs: true, types: [], noEmit: true };
  const host = ts.createCompilerHost(options);
  const read = host.readFile.bind(host);
  const exists = host.fileExists.bind(host);
  host.readFile = (path) => inputs.get(path) ?? read(path);
  host.fileExists = (path) => inputs.has(path) || exists(path);
  const directories = new Set([...inputs.keys()].flatMap((path) => {
    const parts = path.split(sep);
    return parts.slice(1, -1).map((_, index) => parts.slice(0, index + 2).join(sep));
  }));
  const directoryExists = host.directoryExists?.bind(host);
  host.directoryExists = (path) => directories.has(path) || directoryExists?.(path) === true;
  const program = ts.createProgram([...inputs.keys()], options, host);
  const checker = program.getTypeChecker();
  const contracts: Contract[] = [];

  /** 응답에 참조된 원본 선언을 제한된 크기로 포함해 에이전트가 중첩 타입과 리터럴 값을 확인할 수 있게 한다. */
  function responseDescription(type: ts.TypeNode) {
    const declarations = new Set<ts.Node>([type]);
    const excerpts: string[] = [];
    let remaining = 18_000;
    function visit(node: ts.Node) {
      if (ts.isTypeReferenceNode(node)) {
        const declaration = resolveDeclaration(checker, node.typeName);
        if (declaration && inputs.has(declaration.getSourceFile().fileName)) declarations.add(declaration);
      }
      ts.forEachChild(node, visit);
    }
    for (const declaration of declarations) {
      const excerpt = declaration.getText();
      if (excerpt.length > remaining) continue;
      excerpts.push(excerpt);
      remaining -= excerpt.length;
      visit(declaration);
    }
    return excerpts.join("\n\n");
  }

  function constant(node: ts.Expression, depth = 0): string | undefined {
    if (depth > 12) return;
    const next = (value: ts.Expression) => constant(value, depth + 1);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return next(node.expression);
    if (ts.isTaggedTemplateExpression(node)) return next(node.template);
    if (ts.isTemplateExpression(node)) {
      let value = node.head.text;
      for (const span of node.templateSpans) {
        const part = next(span.expression);
        if (part === undefined || value.length > 80_000) return;
        value += part + span.literal.text;
      }
      return value;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = next(node.left), right = next(node.right);
      return left !== undefined && right !== undefined && left.length + right.length <= 80_000 ? left + right : undefined;
    }
    const declaration = resolveDeclaration(checker, node);
    if (declaration && inputs.has(declaration.getSourceFile().fileName) && ts.isVariableDeclaration(declaration) &&
        declaration.parent.flags & ts.NodeFlags.Const && declaration.initializer) return next(declaration.initializer);
  }

  function reachesTransport(call: ts.CallExpression, argument: number, seen: ReadonlySet<ts.Node> = new Set()): boolean {
    const expression = call.expression;
    const symbol = resolveDeclaration(checker, expression);
    if (ts.isIdentifier(expression) && expression.text === "fetch" && (!symbol || symbol.getSourceFile().isDeclarationFile)) return true;
    const fn = functionNode(symbol);
    const parameter = fn?.parameters[argument];
    if (!fn?.body || !parameter || !ts.isIdentifier(parameter.name) || seen.has(fn) || seen.size >= 8 ||
        !projectFile(root, fn.getSourceFile().fileName)) return false;
    function referencesParameter(node: ts.Node, aliases: ReadonlySet<ts.Node> = new Set()): boolean {
      if (ts.isIdentifier(node)) {
        const binding = ts.isShorthandPropertyAssignment(node.parent)
          ? checker.getShorthandAssignmentValueSymbol(node.parent)?.valueDeclaration : resolveDeclaration(checker, node);
        if (binding === parameter) return true;
        if (binding && ts.isVariableDeclaration(binding) && binding.getSourceFile() === fn!.getSourceFile() &&
            binding.parent.flags & ts.NodeFlags.Const && binding.initializer && !aliases.has(binding) && aliases.size < 8)
          return referencesParameter(binding.initializer, new Set([...aliases, binding]));
      }
      return ts.forEachChild(node, (child) => referencesParameter(child, aliases)) === true;
    }
    const next = new Set([...seen, fn]);
    function visit(node: ts.Node): boolean {
      if (ts.isCallExpression(node) && node.arguments.some((value, index) => referencesParameter(value) &&
          reachesTransport(node, index, next))) return true;
      return ts.forEachChild(node, visit) === true;
    }
    return visit(fn.body);
  }

  for (const [path] of candidates) {
    const file = program.getSourceFile(path);
    if (!file) continue;
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.typeArguments?.length) {
        const rest = typedRestContract(root, checker, node, responseDescription);
        if (rest) contracts.push(rest);
        const query = node.arguments.map((argument, index) => ({ argument, index, text: constant(argument) }))
          .find(({ text }) => text && /\bquery\s+[_A-Za-z]/.test(text));
        if (query?.text && query.text.length <= 80_000) try {
          const document = parse(query.text);
          const read = getOperationAST(document);
          const signature = checker.getResolvedSignature(node);
          const result = signature && checker.getAwaitedType(checker.getReturnTypeOfSignature(signature));
          const selections = read?.selectionSet.selections.flatMap((selection) =>
            selection.kind === Kind.FIELD ? selection.alias?.value ?? selection.name.value : []);
          const type = node.typeArguments.find((type) => {
            const response = checker.getTypeFromTypeNode(type);
            return selections?.length && selections.every((field) => checker.getPropertyOfType(response, field)) &&
              (!result || result.flags & ts.TypeFlags.Any || selections.every((field) => checker.getPropertyOfType(result, field)));
          });
          const namedRead = read?.operation === "query" && read.name &&
            !document.definitions.some((part) => part.kind === Kind.OPERATION_DEFINITION && part.operation !== "query");
          const queryHash = namedRead ? createHash("sha256").update(stripIgnoredCharacters(query.text)).digest("hex") : undefined;
          const transport = namedRead && type && reachesTransport(node, query.index);
          if (namedRead && read.name && type && (transport || queryHash && observed.has(queryHash))) {
            const { file: responseFile, line, column } = sourceLocation(root, type);
            const source = sourceLocation(root, query.argument);
            const quote = source.snippet.split(/\r?\n/).map((value) => value.trim())
              .find((value) => value.includes(read.name!.value));
            const queryLine = quote ? query.argument.getText().split(/\r?\n/).findIndex((value) => value.includes(quote)) : -1;
            const responseType = type.getText(file);
            contracts.push({ operation: read.name.value, document: print(document), responseFile, responseType,
              ...(transport ? {} : { documentHash: queryHash }),
              responseAnchor: { line, column }, typeText: responseDescription(type),
              source: { file: relative(root, path).split(sep).join("/"), line: source.line + Math.max(0, queryLine),
                quote: quote ?? source.snippet.split(/\r?\n/)[0] } });
          }
        } catch {
          // 실행 시에만 결정되는 문서와 잘못된 GraphQL은 계약으로 등록하지 않는다.
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  return contracts;
}
