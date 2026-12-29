import { relative, sep } from "node:path";
import { matchPath } from "react-router";
import ts from "typescript";
import { resolveDeclaration, type createProjectCode } from "./project-code.js";
import { encodeSourceId, sourceAttribute, sourceFingerprint } from "./source-id.js";
import { importedName, returnedExpression } from "./state-calls.js";
import { jsxAttribute, jsxValue, renderFunction, routerPackages } from "./wireframe-routes.js";
import type { Screen } from "./result.js";
import type { ComponentGraph } from "./structure.js";

type Component = ComponentGraph["components"][number];
type Input = Component["inputs"][number];
type Call = Component["calls"][number];
type Prop = Call["props"][number];
type Project = ReturnType<typeof createProjectCode>;
type Fn = ts.FunctionLikeDeclaration;
type Position = Component["source"];
type Tag = ts.JsxOpeningLikeElement;
const sensitive = /token|secret|cookie|password|api.?key|authorization|credential|passcode|sessionid/i;
const customTag = (tag: Tag) => /^[A-Z]/.test(tag.tagName.getText()) || ts.isPropertyAccessExpression(tag.tagName);

function unwrap(node: ts.Node) {
  while (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node) ||
         ts.isNonNullExpression(node)) node = node.expression;
  return node;
}

/** 상수·주석·JSX 본문을 복사하지 않고 표현식의 참조와 연산 형태만 남긴다. */
export function expression(node: ts.Node, depth = 0): string {
  if (depth > 6) return "…";
  const part = (child: ts.Node) => expression(child, depth + 1);
  if (ts.isJsxExpression(node) && node.expression) return part(node.expression);
  if (ts.isParenthesizedExpression(node)) return "(" + part(node.expression) + ")";
  if (unwrap(node) !== node) return part(unwrap(node));
  if (ts.isIdentifier(node)) return node.text.slice(0, 96);
  if (ts.isPropertyAccessExpression(node)) return part(node.expression) + (node.questionDotToken ? "?." : ".") + part(node.name);
  if (ts.isElementAccessExpression(node)) return part(node.expression) + "[" + part(node.argumentExpression) + "]";
  if (ts.isCallExpression(node)) return part(node.expression) + (node.questionDotToken ? "?." : "") +
    "(" + node.arguments.slice(0, 3).map(part).join(", ") + (node.arguments.length > 3 ? ", …" : "") + ")";
  if (ts.isArrowFunction(node)) return "(" + node.parameters.slice(0, 4).map(p => part(p.name)).join(", ") + ") => " + part(node.body);
  if (ts.isFunctionExpression(node)) return "function (…) {…}";
  if (ts.isBlock(node) || ts.isObjectLiteralExpression(node)) return "{…}";
  if (ts.isArrayLiteralExpression(node)) return "[…]";
  if (ts.isBinaryExpression(node)) return part(node.left) + " " + node.operatorToken.getText() + " " + part(node.right);
  if (ts.isConditionalExpression(node)) return part(node.condition) + " ? " + part(node.whenTrue) + " : " + part(node.whenFalse);
  if (ts.isPrefixUnaryExpression(node)) return (ts.tokenToString(node.operator) ?? "…") + part(node.operand);
  if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || ts.isJsxText(node)) return '"…"';
  if (ts.isNumericLiteral(node) && /^\d{1,3}$/.test(node.text)) return node.text;
  if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind)) return node.getText();
  if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node))
    return "<" + part(ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName) + " />";
  return "…";
}

/** JSX 바로 위 분기를 안쪽에서 바깥쪽으로 따라가 참·거짓 가지를 구별한다. */
export function guards(tag: Tag, owner: Fn) {
  const result: string[] = [];
  for (let child: ts.Node = tag, node = tag.parent; node && node !== owner; child = node, node = node.parent) {
    if (ts.isConditionalExpression(node) && child !== node.condition) {
      const test = expression(node.condition);
      result.push(child === node.whenTrue ? test : "!(" + test + ")");
    } else if (ts.isIfStatement(node) && child !== node.expression) {
      const test = expression(node.expression);
      result.push(child === node.thenStatement ? test : "!(" + test + ")");
    } else if (ts.isBinaryExpression(node) && child === node.right) {
      if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) result.push(expression(node.left));
      if (node.operatorToken.kind === ts.SyntaxKind.BarBarToken) result.push("!(" + expression(node.left) + ")");
      if (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) result.push(expression(node.left) + " == null");
    } else if (ts.isCaseClause(node) && ts.isSwitchStatement(node.parent.parent)) {
      result.push("switch (" + expression(node.parent.parent.expression) + ") · case @" +
        (node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1));
    }
  }
  return result.reverse().map(item => item.slice(0, 160));
}

function fnName(fn: Fn): string | undefined {
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  let parent = fn.parent;
  while (ts.isCallExpression(parent) || ts.isParenthesizedExpression(parent)) parent = parent.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (ts.isExportAssignment(parent) || ts.isFunctionDeclaration(fn) &&
    fn.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword)) return "default";
}

/** 익명 map 또는 이벤트 콜백을 소유 컴포넌트로 오인하지 않는다. */
function ownerOf(tag: Tag) {
  for (let node: ts.Node = tag.parent; node; node = node.parent) {
    if (ts.isFunctionLike(node) && "body" in node && node.body) {
      const name = fnName(node);
      if (name === "default" || name && /^[A-Z]/.test(name)) return node;
    }
  }
}

/** 하나의 라우터 함수가 선언하는 형제 화면을 분리한다. 해석 가능한 JSX 경로만 사용한다. */
function routeScreens(tag: Tag, owner: Fn, checker: ts.TypeChecker, screens: readonly Pick<Screen,"id"|"pathname">[]) {
  let path = "";
  let layout = false;
  let index = false;
  for (let node: ts.Node = tag; node && node !== owner; node = node.parent) {
    if (ts.isJsxElement(node) && node.openingElement === tag) continue;
    const current = ts.isJsxElement(node) ? node.openingElement : node;
    if ((!ts.isJsxOpeningElement(current) && !ts.isJsxSelfClosingElement(current)) ||
        importedName(checker, current.tagName, routerPackages) !== "Route") continue;
    if (jsxAttribute(current, "index") && jsxValue(current, "index")?.kind !== ts.SyntaxKind.FalseKeyword) index = true;
    const value = jsxValue(current, "path");
    if (value) {
      const type = ts.isStringLiteralLike(value) ? undefined : checker.getTypeAtLocation(value);
      const segment = ts.isStringLiteralLike(value) ? value.text : type?.isStringLiteral() ? type.value : undefined;
      if (segment === undefined) return;
      if (!path) layout = ts.isJsxOpeningElement(current);
      path = segment.replace(/\/$/, "") + (path ? "/" + path : "") || "/";
      if (path.startsWith("/")) break;
    }
  }
  if (!path && !index) return;
  return screens.filter(screen => screen.pathname === path || matchPath({ path: path || "/", end: index || !layout }, screen.pathname))
    .map(screen => screen.id);
}

function propertyName(node: ts.Node) {
  return ts.isIdentifier(node) || ts.isStringLiteral(node) && /^[\w$-]+$/.test(node.text) ? node.text : undefined;
}

/** 매개변수에서 구조 분해한 이름은 기호로 대조해 안쪽 스코프에 있는 동명 변수를 제외한다. */
function inputBindings(fn: Fn, checker: ts.TypeChecker, position: (node: ts.Node) => Position) {
  const bindings = new Map<ts.Symbol, string>();
  const forwards = new Map<ts.Node, string>();
  const names = new Set<string>();
  const inputs = new Map<string, Input>();
  const parameter = fn.parameters[0];
  const input = (name: string): Input => {
    if (!inputs.has(name)) inputs.set(name, { name, uses: [] });
    return inputs.get(name)!;
  };
  function bindPattern(pattern: ts.ObjectBindingPattern) {
    for (const part of pattern.elements) {
      if (part.dotDotDotToken) continue;
      const name = propertyName(part.propertyName ?? part.name);
      if (!name) continue;
      const field = input(name);
      field.source = position(part);
      if (ts.isIdentifier(part.name)) {
        field.local = part.name.text;
        names.add(part.name.text);
        const symbol = checker.getSymbolAtLocation(part.name);
        if (symbol) bindings.set(symbol, name);
      }
      if (part.initializer) field.defaultValue = sensitive.test(name) ? "…" : expression(part.initializer).slice(0, 160);
    }
  }
  if (parameter) {
    if (parameter.type) {
      const type = checker.getTypeAtLocation(parameter);
      for (const symbol of checker.getPropertiesOfType(type)) {
        const declaration = symbol.declarations?.[0];
        if (!declaration || !/^[\w$-]+$/.test(symbol.name) || symbol.name === "key") continue;
        const field = input(symbol.name);
        field.optional = Boolean(symbol.flags & ts.SymbolFlags.Optional);
        const value = checker.getTypeOfSymbolAtLocation(symbol, parameter);
        // 인덱스로 꺼낸 레코드 타입은 검사기가 객체 전체로 펼칠 수 있어 선언에 쓴 별칭을 우선한다.
        const annotation = ts.isPropertySignature(declaration) ? declaration.type : undefined;
        const alias = annotation && ts.isTypeReferenceNode(annotation) && !annotation.typeArguments &&
          ts.isIdentifier(annotation.typeName) && checker.getSymbolAtLocation(annotation.typeName);
        const printed = alias && alias.flags & ts.SymbolFlags.TypeAlias ? alias.name : checker.typeToString(value, parameter);
        if (printed !== "any" && !sensitive.test(field.name) && !/[`'"]/.test(printed)) {
          field.type = printed.length > 160 ? printed.slice(0, 159) + "…" : printed;
        }
        if (ts.isIdentifier(parameter.name)) field.local = parameter.name.text + "." + symbol.name;
      }
    }
    if (ts.isObjectBindingPattern(parameter.name)) bindPattern(parameter.name);
  }

  function isObject(node: ts.Node) {
    return parameter && ts.isIdentifier(parameter.name) && ts.isIdentifier(node) && parameter.name.text === node.text &&
      resolveDeclaration(checker, node) === parameter;
  }

  function reference(node: ts.Node): string | undefined {
    node = unwrap(node);
    if (ts.isPropertyAccessExpression(node) && isObject(node.expression)) return node.name.text;
    if (ts.isElementAccessExpression(node) && isObject(node.expression) && ts.isStringLiteral(node.argumentExpression))
      return propertyName(node.argumentExpression);
    if (!ts.isIdentifier(node) || !names.has(node.text)) return;
    const symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
    return symbol && bindings.get(symbol);
  }
  function visit(node: ts.Node) {
    if (!parameter) return;
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer &&
        isObject(node.initializer) && (node.parent.flags & ts.NodeFlags.Const)) bindPattern(node.name);
    if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
    if (ts.isBindingElement(node.parent) || ts.isJsxAttribute(node.parent) && node.parent.name === node) return;
    const name = reference(node);
    if (!name) return;
    const field = input(name);
    field.source ??= position(node);
    if (!field.local && ts.isIdentifier(parameter.name)) field.local = parameter.name.text + "." + name;
    let value: ts.Node = node;
    while (ts.isParenthesizedExpression(value.parent) || ts.isAsExpression(value.parent) || ts.isNonNullExpression(value.parent)) value = value.parent;
    const parent = value.parent;
    const target = forwards.get(node);
    if (ts.isCallExpression(parent) && parent.expression === value) field.uses.push({ kind: "call", source: position(node) });
    else if (target) field.uses.push({ kind: "forward", target, source: position(node) });
    else field.uses.push({ kind: "read", source: position(node) });
  }
  return { inputs, visit, reference, forwards };
}

function callProps(tag: Tag, { reference, forwards }: ReturnType<typeof inputBindings>, position: (node: ts.Node) => Position) {
  const props: Prop[] = [];
  const values: (ts.Node | undefined)[] = [];
  function add(name: string, kind: Prop["kind"], site: ts.Node, value?: ts.Node) {
    if (name === "key") return;
    values.push(value);
    props.push({ name, kind, source: position(site), status: name === "..." ? "unknown" : "supplied",
      fromProp: value && !sensitive.test(name) ? reference(value) : undefined,
      expression: sensitive.test(name) ? "…" : value ? expression(value).slice(0, 160) : "true" });
  }
  // 펼친 객체가 리터럴이 아닌 경우에는 실제 키나 대입 우선순위를 타입에서 추정하지 않는다.
  function spread(raw: ts.Expression, site: ts.Node) {
    const value = unwrap(raw);
    if (!ts.isObjectLiteralExpression(value)) return add("...", "spread", site, raw);
    for (const member of value.properties) {
      if (ts.isSpreadAssignment(member)) {
        spread(member.expression, member);
        continue;
      }
      const name = member.name && propertyName(member.name);
      if (name && ts.isPropertyAssignment(member)) add(name, "spread", member, member.initializer);
      else if (name && ts.isShorthandPropertyAssignment(member)) add(name, "spread", member, member.name);
      else add("...", "spread", member, member);
    }
  }
  for (const attr of tag.attributes.properties) {
    if (ts.isJsxSpreadAttribute(attr)) spread(attr.expression, attr);
    else {
      const value = attr.initializer;
      add(attr.name.getText(), "attribute", attr, value && ts.isJsxExpression(value) ? value.expression : value);
    }
  }
  if (ts.isJsxOpeningElement(tag)) {
    const children = tag.parent.children.filter(child =>
      ts.isJsxText(child) ? !child.containsOnlyTriviaWhiteSpaces || !/[\r\n]/.test(child.text) :
        !ts.isJsxExpression(child) || child.expression);
    if (children.length) {
      const first = children[0];
      add("children", "children", first, children.length > 1 ? tag.parent :
        ts.isJsxExpression(first) ? first.expression : first);
      if (children.length > 1) props[props.length - 1].expression = "[" +
        children.slice(0, 5).map(child => expression(child)).join(", ").slice(0, 140) + (children.length > 5 ? ", …" : "") + "]";
    }
  }
  const supplied = new Set<string>();
  let unknown = false;
  for (let i = props.length - 1; i >= 0; i--) {
    const prop = props[i];
    if (prop.name === "...") unknown = true;
    else {
      if (supplied.has(prop.name)) prop.status = "overridden";
      else if (unknown) prop.status = "unknown";
      // React에 최종 전달되는 값만 자식 prop의 출처로 연결한다.
      const value = values[i];
      if (value && prop.fromProp && prop.status === "supplied") forwards.set(unwrap(value), expression(tag.tagName) + "." + prop.name);
      supplied.add(prop.name);
    }
  }
  return props;
}

/** 조건식과 Fragment가 직접 반환한 자식만 찾는다. 다른 컴포넌트 내부의 JSX까지 부모로 끌어올리지 않는다. */
function returnedChildren(raw: ts.Node): Tag[] {
  const node = unwrap(raw);
  if (ts.isJsxFragment(node)) return node.children.flatMap(returnedChildren);
  if (ts.isJsxExpression(node) && node.expression) return returnedChildren(node.expression);
  if (ts.isConditionalExpression(node)) return [...returnedChildren(node.whenTrue), ...returnedChildren(node.whenFalse)];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return returnedChildren(node.right);
  }
  const tag = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : undefined;
  return tag && customTag(tag) ? [tag] : [];
}

/** 캡처가 없는 보드는 라우터에서 찾은 함수로 같은 호출 색인을 시작한다. DOM 관찰 기록과는 섞지 않는다. */
export function componentGraph(root: string, project: Project, screens: readonly Screen[], observed: ReadonlyMap<string, ReadonlySet<string>>,
  declared?: ReadonlyMap<string, readonly Fn[]>): ComponentGraph {
  const { checker } = project;
  const local = new Set(project.sources);
  const components = new Map<Fn, Component>();
  const sourceTokens: Record<string, string[]> = {};
  const fingerprints = new Map<ts.SourceFile, string>();
  const graph: ComponentGraph = { roots: {}, sourceTokens, components: [], truncated: false };
  const views = declared ? [...declared.keys()].map(id => ({id, pathname:id})) : screens;
  function position(node: ts.Node): Position {
    const source = node.getSourceFile();
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    return { file: relative(root, source.fileName).split(sep).join("/"), line: line + 1, column: character + 1 };
  }
  function resolve(node: ts.Node) {
    const fn = renderFunction(checker, node, !!declared);
    if (fn && local.has(fn.getSourceFile())) return fn;
  }
  function index(fn: Fn, depth = 0): Component | undefined {
    if (components.has(fn)) return components.get(fn);
    if (depth > 16 || components.size >= 800) {
      graph.truncated = true;
      return;
    }
    const source = position(fn);
    const result: Component = { id: [source.file, source.line, source.column].join(":"), source,
      name: fnName(fn) ?? "default", calls: [], inputs: [] };
    components.set(fn, result);
    const bindings = inputBindings(fn, checker, position);
    function visit(node: ts.Node) {
      if (ts.isTypeNode(node)) return;
      if (node !== fn && ts.isFunctionLike(node) && "body" in node && /^[A-Z]/.test(fnName(node) ?? "")) return;
      bindings.visit(node);
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && customTag(node)) {
        const screenIds = routeScreens(node, fn, checker, views);
        if (screenIds && !screenIds.length) return;
        const target = resolve(node.tagName);
        const child = target && index(target, depth + 1);
        result.calls.push({ name: expression(node.tagName), source: position(node), childId: child?.id, screenIds,
          props: callProps(node, bindings, position), guards: guards(node, fn) });
      } else if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && fn.parameters.length) {
        callProps(node, bindings, position);
      }
      ts.forEachChild(node, visit);
    }
    if (fn.body) visit(fn.body);
    result.inputs = [...bindings.inputs.values()];
    return result;
  }
  if (declared) {
    for (const [path, entries] of declared) {
      graph.roots[path] = entries.flatMap(fn => index(fn)?.id ?? []);
    }
    graph.components = [...components.values()];
    return graph;
  }
  const selector = new RegExp('^\\[' + sourceAttribute + '="([\\w-]+)"\\]:visible$');
  // 별도 DOM을 만들지 않는 화면 래퍼도 부모·자식이 함께 관찰되고 선언이 하나일 때만 복원한다.
  const wrappers = new Map<string, { fn: Fn; tags: Tag[] }[]>();
  function registerWrapper(fn: Fn) {
    const name = fnName(fn);
    if (!name || !/^[A-Z]/.test(name)) return;
    const body = returnedExpression(fn);
    const tags = body ? returnedChildren(body) : [];
    if (tags.length) wrappers.set(name, [...wrappers.get(name) ?? [], { fn, tags }]);
  }
  for (const file of local) {
    if (file.languageVariant !== ts.LanguageVariant.JSX) continue;
    for (const item of file.statements) {
      if (ts.isFunctionDeclaration(item)) registerWrapper(item);
      if (ts.isVariableStatement(item)) for (const entry of item.declarationList.declarations) {
        const fn = entry.initializer && unwrap(entry.initializer);
        if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) registerWrapper(fn);
      }
    }
  }
  for (const screen of screens) {
    const tokens = new Set(observed.get(screen.id));
    const controls = new Set<string>();
    const pairs = new Map<string, Set<string>>();
    for (const instance of screen.instances) for (const state of instance.states) {
      for (const element of state.elements ?? []) {
        const token = element.sourceSelector?.match(selector)?.[1];
        if (token) {
          tokens.add(token);
          controls.add(token);
        }
      }
      const rows = state.renderedComponents?.nodes ?? [];
      for (const { name, parent } of rows) {
        if (parent === undefined || !rows[parent]) continue;
        const names = pairs.get(name) ?? new Set<string>();
        names.add(rows[parent].name);
        pairs.set(name, names);
      }
    }
    const candidates = new Set<Component>();
    const weights = new Map<Component, number>();
    const verified = new Set<string>();
    for (const token of tokens) {
      const tag = project.lookup(token)?.tag;
      if (!tag) continue;
      // 브라우저가 준 문자열은 보존하지 않는다. 검증된 파일·위치·지문에서 재사용 키를 다시 만든다.
      const file = tag.getSourceFile();
      if (!fingerprints.has(file)) fingerprints.set(file, sourceFingerprint(file.text));
      const key = encodeSourceId(position(tag).file, tag.getStart(file), fingerprints.get(file)!);
      if (verified.has(key)) continue;
      verified.add(key);
      const owner = ownerOf(tag);
      const candidate = owner && index(owner);
      if (candidate) {
        candidates.add(candidate);
        weights.set(candidate, (weights.get(candidate) ?? 0) + (controls.has(token) ? 3 : 1));
      }
    }
    sourceTokens[screen.id] = [...verified];
    for (const child of candidates) {
      for (const name of pairs.get(child.name) ?? []) {
        const matches = (wrappers.get(name) ?? []).filter(({ tags }) => tags.some(tag => {
          const target = resolve(tag.tagName);
          return target && components.get(target) === child;
        }));
        const parent = matches.length === 1 && index(matches[0].fn);
        if (parent) candidates.add(parent);
      }
    }
    const byId = new Map([...components.values()].map(item => [item.id, item]));
    const nested = new Set<string>();
    const roots = new Set(candidates);
    const pages = new Set<Component>();
    for (const candidate of candidates) {
      if (!roots.has(candidate)) continue;
      function descendants(parent: Component) {
        for (const call of parent.calls) {
          if (!call.childId || call.childId === candidate.id ||
            call.screenIds && !call.screenIds.includes(screen.id)) continue;
          const child = byId.get(call.childId)!;
          // 앱 전체 라우터의 하위에 있어도 현재 경로에서 관찰한 페이지는 직접 열 수 있게 남긴다.
          if (call.screenIds && candidates.has(child)) pages.add(child);
          if (nested.has(call.childId)) continue;
          nested.add(call.childId);
          roots.delete(child);
          descendants(child);
        }
      }
      descendants(candidate);
    }
    // 공통 토스트처럼 먼저 나타난 요소보다 현재 화면에 기여한 JSX와 조작 요소가 많은 경로를 먼저 제시한다.
    function score(component: Component, seen = new Set<string>()): number {
      if (seen.has(component.id)) return 0;
      seen.add(component.id);
      return component.calls.reduce((total, call) => total + (call.childId && (!call.screenIds || call.screenIds.includes(screen.id))
        ? score(byId.get(call.childId)!, seen) : 0), weights.get(component) ?? 0);
    }
    graph.roots[screen.id] = [...new Set([...pages, ...roots])]
      .map(item => ({ id: item.id, page: Number(pages.has(item)), score: score(item) }))
      .sort((a, b) => b.page - a.page || b.score - a.score).map(item => item.id);
  }
  graph.components = [...components.values()];
  return graph;
}
