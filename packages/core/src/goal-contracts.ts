import { Kind, parse, stripIgnoredCharacters, type SelectionSetNode } from "graphql";
import ts from "typescript";
import { indexDataContracts } from "./data-contracts.js";
import type { NetworkSettings } from "./result.js";

export type GoalContractOptions = {
  projectPath: string;
  isolatedExploration?: boolean;
  goalDirected?: boolean;
  network: NetworkSettings;
  sources: readonly { path: string; content: string }[];
};
export type GoalContractReport = {
  network: NetworkSettings;
  diagnostics: { code: "goal-mock" | "goal-unverified"; message: string }[];
};
type Contract = ReturnType<typeof indexDataContracts> extends Map<string, infer T> ? T : never;
type Json = NetworkSettings["mocks"][number]["json"];
const sensitive = /auth|token|session|status|__typename|password|secret|permission|role|admin|account|login|logout|payment|checkout|purchase|billing|delete|remove|mutation|credential|cookie|email|phone|address|privilege|access|userId|viewer|currentUser|(?:^|\/)me(?:\/|$)/i;

/** 계약에 포함된 단순 타입 선언만 순회한다. 분기 값·권한·순환 타입은 추측하지 않는다. */
function sample(contract: Contract, selection?: SelectionSetNode): Json {
  const { responseAnchor, typeText, responseType } = contract;
  const input = responseAnchor ? "type FixtureRoot = " + responseType + ";\n" + typeText.slice(responseType.length) : typeText;
  const source = ts.createSourceFile("fixture.ts", input, ts.ScriptTarget.Latest, true);
  const names = new Map<string, ts.TypeAliasDeclaration | ts.InterfaceDeclaration>();
  const reject = (): never => { throw new Error("Unsupported response contract"); };
  for (const declaration of source.statements) {
    if (!(ts.isTypeAliasDeclaration(declaration) || ts.isInterfaceDeclaration(declaration)) || declaration.typeParameters ||
        ts.isInterfaceDeclaration(declaration) && declaration.heritageClauses || names.has(declaration.name.text)) reject();
    else names.set(declaration.name.text, declaration);
  }
  let remaining = 128;
  function build(node: ts.Node | undefined, key: string, fields?: SelectionSetNode, depth = 0): Json {
    if (!node || --remaining < 0 || depth > 14 || sensitive.test(key)) return reject();
    const next = (item?: ts.Node) => build(item, key, fields, depth + 1);
    if (ts.isTypeAliasDeclaration(node) || ts.isParenthesizedTypeNode(node)) return next(node.type);
    if (ts.isArrayTypeNode(node)) return [next(node.elementType)];
    if (ts.isTypeReferenceNode(node)) {
      const ref = node.typeName.getText(source);
      if (!node.typeArguments) return next(names.get(ref));
      if (ref === "Array" && node.typeArguments.length === 1 && !names.has(ref)) return [next(node.typeArguments[0])];
      return reject();
    }
    if (ts.isInterfaceDeclaration(node) || ts.isTypeLiteralNode(node)) {
      if (selection && !fields || !node.members.length) return reject();
      const result: Record<string, Json> = {};
      for (const member of node.members) {
        if (!ts.isPropertySignature(member) || !ts.isIdentifier(member.name) || member.questionToken) return reject();
        const name = member.name.text;
        if (name in Object.prototype || Object.hasOwn(result, name)) return reject();
        const field = fields?.selections.find(f => f.kind === Kind.FIELD && (f.alias?.value ?? f.name.value) === name);
        if (fields && (!field || field.kind !== Kind.FIELD || field.arguments?.length || field.directives?.length || sensitive.test(field.name.value))) return reject();
        result[name] = build(member.type, name, field?.kind === Kind.FIELD ? field.selectionSet : undefined, depth + 1);
      }
      if (fields && fields.selections.length !== node.members.length) return reject();
      return result;
    }
    if (fields) return reject();
    if (node.kind === ts.SyntaxKind.StringKeyword) return "Sample " + key;
    if (node.kind === ts.SyntaxKind.NumberKeyword) return 1;
    return reject();
  }
  const result = build(names.get(responseAnchor ? "FixtureRoot" : responseType), "record", selection);
  return typeof result === "object" && result !== null ? result : reject();
}

function property(node: ts.Expression | undefined, key: string) {
  if (!node || !ts.isObjectLiteralExpression(node) || node.properties.some(p => !ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p) ||
      ts.isComputedPropertyName(p.name))) return;
  const matches = node.properties.filter(p => p.name?.getText().replace(/["']/g, "") === key);
  const item = matches[0];
  if (matches.length === 1) return ts.isPropertyAssignment(item) ? item.initializer : ts.isShorthandPropertyAssignment(item) ? item.name : undefined;
}

/** 응답 전체를 제네릭 타입으로 단언하는 래퍼는 data 필드 계약의 근거가 될 수 없다. */
function returnsQueryData(body: ts.Block, transport: ts.CallExpression) {
  const bindings = new Map<string, ts.Expression>();
  for (const statement of body.statements.slice(0, -1)) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) return false;
    for (const item of statement.declarationList.declarations) {
      if (!ts.isIdentifier(item.name) || !item.initializer || bindings.has(item.name.text)) return false;
      bindings.set(item.name.text, item.initializer);
    }
  }
  function resolve(value: ts.Expression): ts.Expression {
    for (let i = 0; i < 12; i++) {
      if (ts.isAsExpression(value) || ts.isParenthesizedExpression(value)) value = value.expression;
      else if (ts.isIdentifier(value) && bindings.has(value.text)) value = bindings.get(value.text)!;
      else break;
    }
    return value;
  }
  const last = body.statements.at(-1);
  if (!last || !ts.isReturnStatement(last) || !last.expression) return false;
  const result = resolve(last.expression);
  if (!ts.isPropertyAccessExpression(result) || result.name.text !== "data") return false;
  const payload = resolve(result.expression);
  if (!ts.isAwaitExpression(payload)) return false;
  const decode = resolve(payload.expression);
  if (!ts.isCallExpression(decode) || decode.arguments.length || !ts.isPropertyAccessExpression(decode.expression) ||
      decode.expression.name.text !== "json") return false;
  const response = resolve(decode.expression.expression);
  return ts.isAwaitExpression(response) && resolve(response.expression) === transport;
}

/** 문서의 작업명만 보고 엔드포인트를 고르지 않는다. 같은 파일에서 query 인자가 실제 POST 본문까지 이어지는지 확인한다. */
function queryEndpoint(file: ts.SourceFile, contract: Contract, calls: ts.CallExpression[]) {
  const anchor = contract.responseAnchor;
  if (!anchor) return;
  const offset = file.getLineStarts()[anchor.line - 1] + anchor.column - 1;
  const call = calls.find(c => c.typeArguments?.some(t => t.getStart(file) === offset));
  if (!call || !ts.isIdentifier(call.expression) || call.arguments.length !== 1 ||
      !ts.isStringLiteralLike(call.arguments[0]) ||
      stripIgnoredCharacters(call.arguments[0].text) !== stripIgnoredCharacters(contract.document)) return;
  const wrappers = file.statements.filter(ts.isFunctionDeclaration).filter(fn => fn.name?.text === call.expression.getText(file));
  const fn = wrappers[0];
  if (wrappers.length !== 1 || !fn.body || fn.parameters.length !== 1 || !ts.isIdentifier(fn.parameters[0].name)) return;
  const fetches = calls.filter(c => c.expression.getText(file) === "fetch" && c.pos >= fn.body!.pos && c.end <= fn.body!.end);
  if (fetches.length !== 1 || !returnsQueryData(fn.body, fetches[0])) return;
  let scope: ts.Node = fetches[0];
  while (scope.parent && !ts.isFunctionLike(scope)) scope = scope.parent;
  if (scope !== fn || fetches[0].arguments.length !== 2) return;
  const [url, init] = fetches[0].arguments;
  const headers = property(init, "headers");
  if (!ts.isObjectLiteralExpression(init) || init.properties.length !== 3 ||
      !headers || !ts.isObjectLiteralExpression(headers) || headers.properties.length !== 1) return;
  const mime = property(headers, "Content-Type") ?? property(headers, "content-type");
  if (!mime || !ts.isStringLiteralLike(mime) || mime.text.toLowerCase() !== "application/json") return;
  const method = property(init,"method");
  const body = property(init,"body");
  if (!url || !ts.isStringLiteralLike(url) || !method || !ts.isStringLiteralLike(method) || method.text !== "POST" ||
      !body || !ts.isCallExpression(body) || body.expression.getText(file) !== "JSON.stringify" || body.arguments.length !== 1) return;
  const payload = body.arguments[0];
  const query = property(payload,"query");
  if (ts.isObjectLiteralExpression(payload) && payload.properties.length === 1 && query && ts.isIdentifier(query) &&
      query.text === fn.parameters[0].name.text) return url.text;
}

/** 명시적으로 켠 격리 실행에서만 고정 읽기 규칙을 추가한다. 응답 준비와 브라우저의 사용 증거는 별도로 기록한다. */
export function prepareGoalContracts(options: GoalContractOptions): GoalContractReport {
  const { network, projectPath, sources } = options;
  const diagnostics: GoalContractReport["diagnostics"] = [];
  if (options.isolatedExploration !== true || options.goalDirected !== true ||
      network.allowReads.length || network.allowGraphqlReads.length || network.imageOrigins.length) return {network, diagnostics};
  const mocks = [...network.mocks], graphqlMocks = [...network.graphqlMocks];
  const contracts = indexDataContracts([...sources],projectPath);
  const files = new Map<string, {file: ts.SourceFile; calls: ts.CallExpression[]}>();
  const reads = new Map<string, ts.CallExpression[]>();
  const reviewed = new Set<ts.CallExpression>();
  const ambiguous = new Set<ts.SourceFile>();
  for (const {path,content} of sources) {
    if (!/\.[cm]?[jt]sx?$/.test(path) || !/\bfetch\b|\.get\b/.test(content)) continue;
    const file = ts.createSourceFile(path,content,ts.ScriptTarget.Latest,true);
    const calls: ts.CallExpression[] = [];
    function visit(node: ts.Node) {
      if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isFunctionDeclaration(node) ||
          ts.isBindingElement(node) || ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node)) &&
          node.name && ["fetch", "JSON", "axios"].includes(node.name.getText(file)) &&
          !(ts.isImportClause(node) && node.name.getText(file) === "axios" &&
            ts.isStringLiteral(node.parent.moduleSpecifier) && node.parent.moduleSpecifier.text === "axios")) ambiguous.add(file);
      if (ts.isCallExpression(node)) {
        calls.push(node);
        if (["fetch","axios.get"].includes(node.expression.getText(file))) {
          const url = node.arguments[0];
          const key = url && ts.isStringLiteralLike(url) ? url.text : "";
          const group = reads.get(key) ?? [];
          group.push(node);
          reads.set(key,group);
        }
      }
      ts.forEachChild(node,visit);
    }
    visit(file);
    files.set(path,{file,calls});
  }
  const existing = (url: string, path: string) => new URL(url,"http://localhost").pathname === path;
  for (const contract of contracts.values()) {
    const {file: path,line} = contract.source;
    const location = path + ":" + line;
    const source = files.get(path);
    try {
      if (!source || sensitive.test(contract.operation)) throw new Error();
      const url = contract.get ?? queryEndpoint(source.file,contract,source.calls);
      if (!url || !/^\/[\w-]+(?:\/[\w-]+)*$/.test(url) || sensitive.test(url)) throw new Error();
      const transports = reads.get(url);
      if (transports?.length !== 1 || transports[0].getSourceFile() !== source.file) throw new Error();
      const call = transports[0];
      reviewed.add(call);
      if (ambiguous.has(source.file)) throw new Error();
      if (contract.get) {
        if (call.expression.getText(source.file) === "fetch") {
          const variable = call.parent.parent;
          if (!ts.isVariableDeclaration(variable) || !ts.isVariableDeclarationList(variable.parent) ||
              !(variable.parent.flags & ts.NodeFlags.Const)) throw new Error();
        } else if (!source.file.statements.some(node => ts.isImportDeclaration(node) &&
          ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "axios" && node.importClause?.name?.text === "axios")) throw new Error();
        const method = property(call.arguments[1],"method");
        if (call.arguments.length !== 1 && (!method || !ts.isStringLiteralLike(method) || method.text !== "GET") ||
            [...network.mocks,...network.requiredReads].some(rule => existing(rule.url,url))) throw new Error();
        mocks.push({url,method:"GET",status:200,generated:true,operation:contract.operation,json:sample(contract)});
      } else {
        const doc = parse(contract.document);
        const read = doc.definitions[0];
        if (doc.definitions.length !== 1 || read.kind !== Kind.OPERATION_DEFINITION || read.operation !== "query" ||
            read.name?.value !== contract.operation || read.variableDefinitions?.length || read.directives?.length ||
            network.graphqlMocks.some(rule=>existing(rule.url,url) && rule.operationName === contract.operation)) throw new Error();
        graphqlMocks.push({url,operationName:contract.operation,document:contract.document,status:200,generated:true,
          json:{data:sample(contract,read.selectionSet)}});
      }
      diagnostics.push({code:"goal-mock",message:location+" Synthetic read prepared. Runtime use is unverified."});
    } catch {
      diagnostics.push({code:"goal-unverified",message:location+" Read contract could not be uniquely verified or was already configured."});
    }
  }
  for (const group of reads.values()) for (const call of group) if (!reviewed.has(call)) {
    const file = call.getSourceFile();
    diagnostics.push({code:"goal-unverified",message:file.fileName+":"+(file.getLineAndCharacterOfPosition(call.getStart()).line+1)+" No automatic read fixture applied."});
  }
  return {network:{...network,mocks,graphqlMocks},diagnostics};
}
