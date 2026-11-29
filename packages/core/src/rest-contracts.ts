import ts from "typescript";
import { functionNode, resolveDeclaration, sourceLocation } from "./project-code.js";
import { importedName } from "./state-calls.js";
import type { DataProfile } from "./plan.js";

type Contract = DataProfile["contracts"][number] & { typeText: string };

/** 소스의 고정 문자열과 래퍼 인자를 REST Mock 계약에 보존한다. */
function readTemplate(node: ts.Expression, checker: ts.TypeChecker, bindings: ReadonlyMap<ts.Node, string>, depth = 0): string | undefined {
  if (depth > 10) return;
  const next = (item: ts.Expression) => readTemplate(item, checker, bindings, depth + 1);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return next(node.expression);
  if (ts.isIdentifier(node)) {
    const binding = resolveDeclaration(checker, node);
    const supplied = binding && bindings.get(binding);
    if (supplied !== undefined) return supplied;
    if (binding && ts.isVariableDeclaration(binding) && binding.initializer && binding.parent.flags & ts.NodeFlags.Const) {
      return next(binding.initializer) ?? ":" + node.text;
    }
    return ":" + node.text;
  }
  if (ts.isPropertyAccessExpression(node)) return ":" + node.name.text;
  if (ts.isTemplateExpression(node)) {
    const spans = node.templateSpans.map(({ expression, literal }) => [next(expression), literal.text]);
    if (spans.every(([value]) => value !== undefined)) return node.head.text + spans.map((span) => span.join("")).join("");
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = next(node.left), right = next(node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  if (ts.isCallExpression(node) && node.expression.getText() === "encodeURIComponent" && node.arguments[0]) return next(node.arguments[0]);
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "toString" &&
      ts.isNewExpression(node.expression.expression) && node.expression.expression.expression.getText() === "URLSearchParams") {
    const options = node.expression.expression.arguments?.[0];
    if (!options || !ts.isObjectLiteralExpression(options)) return;
    const parts = options.properties.map((item) => {
      if (!ts.isPropertyAssignment(item) && !ts.isShorthandPropertyAssignment(item) || !/^[\w-]+$/.test(item.name.getText())) return;
      const value = next(ts.isPropertyAssignment(item) ? item.initializer : item.name);
      return value === undefined ? undefined : item.name.getText() + "=" + (/^:[\w-]+$/.test(value) ? value : encodeURIComponent(value));
    });
    if (parts.every((value) => value !== undefined)) return parts.join("&");
  }
}

function isFetchRead(call: ts.CallExpression, checker: ts.TypeChecker) {
  if (call.expression.getText() !== "fetch") return false;
  const symbol = resolveDeclaration(checker, call.expression);
  if (symbol && !symbol.getSourceFile().isDeclarationFile) return false;
  const init = call.arguments[1];
  if (!init) return true;
  if (!ts.isObjectLiteralExpression(init) || init.properties.some(ts.isSpreadAssignment)) return false;
  const method = init.properties.find((item) => item.name?.getText().replace(/^['"]|['"]$/g, "") === "method");
  return !method || ts.isPropertyAssignment(method) && ts.isStringLiteralLike(method.initializer) && method.initializer.text === "GET";
}

function readArgument(call: ts.CallExpression, checker: ts.TypeChecker): number | undefined {
  if (isFetchRead(call, checker)) return 0;
  const member = call.expression;
  if (!ts.isPropertyAccessExpression(member)) return;
  const type = checker.getTypeAtLocation(member.expression);
  const name = type.aliasSymbol?.name ?? type.symbol?.name;
  if (member.name.text === "get" && (importedName(checker, member.expression, ["axios"]) ||
      name && ["Axios", "AxiosInstance", "AxiosStatic"].includes(name))) return 0;
  if (member.name.text === "open" && name === "XMLHttpRequest" && call.arguments[0] &&
      ts.isStringLiteralLike(call.arguments[0]) && call.arguments[0].text === "GET") return 1;
}

function tracedReads(call: ts.CallExpression, checker: ts.TypeChecker, bindings: ReadonlyMap<ts.Node, string>,
  seen: ReadonlySet<ts.Node> = new Set()): string[] {
  const index = readArgument(call, checker);
  if (index !== undefined) {
    const template = call.arguments[index] && readTemplate(call.arguments[index], checker, bindings);
    return template && /^\/(?![\/:\\])[^#\\\s]+$/.test(template) ? [template] : [];
  }
  const fn = functionNode(resolveDeclaration(checker, call.expression));
  if (!fn?.body || seen.has(fn) || seen.size >= 7 || fn.getSourceFile().isDeclarationFile) return [];
  const next = new Set([...seen, fn]);
  const scoped = new Map(bindings);
  for (const [index, argument] of call.arguments.entries()) {
    const parameter = fn.parameters[index];
    const value = parameter && readTemplate(argument, checker, bindings);
    if (value !== undefined) scoped.set(parameter, value);
  }
  const reads: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) reads.push(...tracedReads(node, checker, scoped, next));
    if (node === fn!.body || !ts.isFunctionLike(node)) ts.forEachChild(node, visit);
  }
  visit(fn.body);
  return reads;
}

/** 타입 인자를 받는 실제 읽기 호출을 찾고 재export된 공통 요청 함수까지 근거를 검증한다. */
export function typedRestContract(root: string, checker: ts.TypeChecker, call: ts.CallExpression,
  responseDescription: (type: ts.TypeNode) => string): Contract | undefined {
  const type = call.typeArguments?.[0];
  if (!type || checker.getTypeFromTypeNode(type).flags & (ts.TypeFlags.TypeParameter | ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return;
  const reads = [...new Set(tracedReads(call, checker, new Map()))];
  if (reads.length !== 1) return;
  const [template] = reads;
  const source = sourceLocation(root, call);
  const anchor = sourceLocation(root, type);
  return { operation: "GET " + template, get: template, document: "", source: { file: source.file, line: source.line,
    quote: source.snippet.split("\n", 1)[0] }, responseFile: anchor.file, responseType: type.getText(),
    responseAnchor: { line: anchor.line, column: anchor.column }, typeText: responseDescription(type) };
}
