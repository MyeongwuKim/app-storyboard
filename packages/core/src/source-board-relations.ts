import { createHash } from "node:crypto";
import { resolve } from "node:path";
import ts from "typescript";
import { matchPath } from "react-router";
import { expression, guards } from "./component-graph.js";
import { callbackFunction } from "./jsx-callbacks.js";
import { resolveDeclaration, type createProjectCode } from "./project-code.js";
import { importedName } from "./state-calls.js";
import { jsxValue, routerPackages } from "./wireframe-routes.js";
import type { BoardAction, BoardFact, BoardPoint, SourceBoard } from "./board-model.js";
import { direction, surfaceMount, type Mount, type Surfaces } from "./board-surfaces.js";
import type { Goal } from "./goal-model.js";

type Project = ReturnType<typeof createProjectCode>;
type Fn = ts.FunctionLikeDeclaration;
type Tag = ts.JsxOpeningLikeElement;
type Position = (node: ts.Node) => BoardPoint;
type Component = SourceBoard["graph"]["components"][number];
type Effect = Pick<BoardAction, "kind" | "target" | "condition">;
const key = (p: BoardPoint) => [p.file, p.line, p.column].join(":");
const tag = (n: ts.Node): n is Tag => ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n);
const fn = (n: ts.Node): n is Fn => ts.isFunctionLike(n) && "body" in n && !!n.body;
const localPath = /^\/(?!\/)[\w./:-]*$/;
const sensitive = /token|secret|cookie|password|api.?key|authorization|credential|passcode|sessionid/i;
const label = (s?: string) => s && !sensitive.test(s) && !/@|https?:|[\w-]{48,}/.test(s) ? s.slice(0, 100) : undefined;

/** 종속 컴포넌트마다 진입 가능한 페이지와 실제 호출 위치를 연결한다. 순환 호출은 페이지별 한 번만 방문한다. */
function memberships(board: SourceBoard, checker: ts.TypeChecker, node: ReturnType<typeof nodeIndex>) {
  const inherited = new Map<string, string[]>();
  const restrictions = new Map<string, string[]>();
  const pages = new Map<string, string[]>();
  const all = new Map(board.graph.components.map(c => [c.id, c]));
  for (const page of board.pages) {
    const seen = new Set([...page.layouts, ...page.roots]);
    for (const id of seen) {
      const component = all.get(id);
      if (!component) continue;
      pages.set(id, [...pages.get(id) ?? [], page.id]);
      for (const call of component.calls) {
        if (!call.childId || call.screenIds && !call.screenIds.includes(page.id) || seen.has(call.childId)) continue;
        if (!restrictions.has(key(call.source))) {
          const paths = board.pages.filter(p => !p.redirect).map(p => p.path);
          restrictions.set(key(call.source), visiblePaths(checker, call, paths, node));
        }
        if (!restrictions.get(key(call.source))!.includes(page.id)) continue;
        seen.add(call.childId);
        const conditions = [...inherited.get(id) ?? [], ...call.guards];
        const existing = inherited.get(call.childId);
        inherited.set(call.childId, existing ? existing.filter(c => conditions.includes(c)) : conditions);
      }
    }
  }
  return { pages, inherited, restrictions };
}

/** JSX와 선언 위치에 필요한 노드만 찾는다. 한 위치에 표현식과 식별자가 겹치므로 종류도 함께 대조한다. */
function nodeIndex(root: string, project: Project) {
  return <T extends ts.Node>(at: BoardPoint, match: (node: ts.Node) => node is T) => {
    const file = project.program.getSourceFile(resolve(root, at.file));
    if (!file) return;
    const offset = file.getPositionOfLineAndCharacter(at.line - 1, at.column - 1);
    function visit(node: ts.Node): T | undefined {
      if (node.pos > offset || node.end <= offset) return;
      if (match(node) && node.getStart() === offset) return node;
      return ts.forEachChild(node, visit);
    }
    return visit(file);
  };
}

function arrayOf(checker: ts.TypeChecker, node?: ts.Expression, depth = 0): ts.ArrayLiteralExpression | undefined {
  if (!node || depth > 6) return;
  if (ts.isArrayLiteralExpression(node)) return node;
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node))
    return arrayOf(checker, node.expression, depth + 1);
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "map")
    return arrayOf(checker, node.expression.expression, depth + 1);
  const decl = resolveDeclaration(checker, node);
  if (decl && ts.isVariableDeclaration(decl)) return arrayOf(checker, decl.initializer, depth + 1);
}

/** 레이아웃이 pathname과 matchPath 패턴 배열로 하위 내비게이션을 숨기는 경우에만 후보 페이지를 좁힌다. */
function visiblePaths(checker: ts.TypeChecker, call: Component["calls"][number], paths: string[], node: ReturnType<typeof nodeIndex>) {
  if (!call.guards.length) return paths;
  const at = node(call.source, tag);
  const gate = at && ts.findAncestor(at, n => ts.isConditionalExpression(n) || ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken);
  if (!gate || !at || !(ts.isBinaryExpression(gate) || ts.isConditionalExpression(gate))) return paths;
  const testNode = ts.isBinaryExpression(gate) ? gate.left : gate.condition;
  const negated = ts.isPrefixUnaryExpression(testNode) && testNode.operator === ts.SyntaxKind.ExclamationToken;
  const inverted = negated !== (ts.isConditionalExpression(gate) && gate.whenFalse.pos <= at.pos);
  const ref = negated ? testNode.operand : testNode;
  const binding = ts.isIdentifier(ref) && resolveDeclaration(checker, ref);
  const test = binding && ts.isVariableDeclaration(binding) ? binding.initializer : ref;
  if (!test || !ts.isCallExpression(test) || !ts.isPropertyAccessExpression(test.expression)) return paths;
  if (test.expression.name.text === "includes" && test.arguments[0]?.getText().endsWith(".pathname")) {
    const entries = arrayOf(checker, test.expression.expression)?.elements;
    if (entries && entries.every(ts.isStringLiteralLike)) return paths.filter(path => entries.some(p => ts.isStringLiteralLike(p) && p.text === path) !== inverted);
  }
  if (test.expression.name.text !== "some") return paths;
  const condition = test.arguments[0] && callbackFunction(checker, test.arguments[0]);
  const body = condition?.body;
  if (!body || !ts.isCallExpression(body) || importedName(checker, body.expression, routerPackages) !== "matchPath" ||
    body.arguments[0]?.getText() !== condition.parameters[0]?.name.getText() || !body.arguments[1]?.getText().endsWith(".pathname")) return paths;
  const patterns = arrayOf(checker, test.expression.expression)?.elements;
  if (!patterns || !patterns.every(ts.isStringLiteralLike)) return paths;
  return paths.filter(path => patterns.some(pattern => ts.isStringLiteralLike(pattern) && matchPath(pattern.text, path)) !== inverted);
}

/** 중첩 map의 변수와 구조 분해한 경로 키를 대조해 실제 Link에 들어가는 배열 항목만 복원한다. */
function mappedLinks(checker: ts.TypeChecker, el: Tag) {
  if (!["Link", "NavLink"].includes(importedName(checker, el.tagName, routerPackages) ?? "")) return [];
  // 쿼리만 추가되는 분기는 두 경로 식이 동일할 때만 같은 페이지 이동으로 연결한다.
  const input = jsxValue(el, "to");
  function pathname(node: ts.Expression) {
    if (!ts.isObjectLiteralExpression(node)) return node;
    if (node.properties.some(p => !p.name || ts.isComputedPropertyName(p.name))) return;
    const fields = node.properties.filter(p => p.name?.getText() === "pathname");
    return fields.length === 1 && ts.isPropertyAssignment(fields[0]) ? fields[0].initializer : undefined;
  }
  let to = input && pathname(input);
  if (to && ts.isConditionalExpression(to)) {
    const a = pathname(to.whenTrue), b = pathname(to.whenFalse);
    if (!a || !b || a.getText() !== b.getText()) return [];
    to = a;
  }
  if (!to) return [];
  const reference = resolveDeclaration(checker, ts.isPropertyAccessExpression(to) ? to.expression : to);
  const key = ts.isPropertyAccessExpression(to) ? to.name.text : reference && ts.isBindingElement(reference) ?
    (reference.propertyName ?? reference.name).getText() : undefined;
  function items(decl?: ts.Declaration, depth = 0): ts.ObjectLiteralExpression[] {
    if (!decl || depth > 4) return [];
    const param = ts.isBindingElement(decl) ? decl.parent.parent : decl;
    if (!ts.isParameter(param) || !fn(param.parent) || param.parent.parameters[0] !== param) return [];
    const map = param.parent.parent;
    if (!ts.isCallExpression(map) || !ts.isPropertyAccessExpression(map.expression) || map.expression.name.text !== "map") return [];
    const list = map.expression.expression;
    const direct = arrayOf(checker, list);
    if (direct) return direct.elements.filter(ts.isObjectLiteralExpression);
    if (!ts.isPropertyAccessExpression(list)) return [];
    return items(resolveDeclaration(checker, list.expression), depth + 1).flatMap(obj => obj.properties.flatMap(p =>
      ts.isPropertyAssignment(p) && p.name.getText() === list.name.text ? arrayOf(checker, p.initializer)?.elements.filter(ts.isObjectLiteralExpression) ?? [] : []));
  }
  return key ? items(reference).map(item => ({ item, key })) : [];
}

/** Hook 본문으로 한 단계씩 들어가 조회·상태를 실제로 사용하는 컴포넌트에 기록한다. */
function inspectComponent(component: Component, owner: Fn, project: Project, position: Position, facts: BoardFact[],
  controls: Map<string, Component>, overlays: Surfaces, add: (a: Omit<BoardAction, "id">) => void, paths: string[]) {
  const { checker } = project;
  const seen = new Set<Fn>();
  const fields = new Map<ts.Declaration, Set<string>>();
  const bindings: [BoardFact, ts.Declaration][] = [];
  function record(kind: BoardFact["kind"], name: string, node: ts.Node, definition?: ts.Node) {
    if (sensitive.test(name)) return;
    const f: BoardFact = {
      component: component.id, kind, name: name.slice(0, 120), source: position(node),
      definition: definition && position(definition)
    };
    facts.push(f);
    let use = node;
    while (ts.isPropertyAccessExpression(use.parent) && use.parent.expression === use) use = use.parent;
    if (ts.isVariableDeclaration(use.parent)) bindings.push([f, use.parent]);
  }
  function inspect(fn: Fn, depth: number) {
    if (depth > 4 || seen.has(fn)) return;
    seen.add(fn);
    function visit(node: ts.Node) {
      if (ts.isTypeNode(node)) return;
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const decl = resolveDeclaration(checker, node.expression);
        if (decl && !sensitive.test(node.name.text)) {
          const list = fields.get(decl) ?? new Set<string>();
          list.add(node.name.text);
          fields.set(decl, list);
        }
      }
      if (tag(node) && depth === 0) {
        controls.set(key(position(node)), component);
        const name = node.tagName.getText();
        const conditions = guards(node, owner);
        const mount = surfaceMount(checker, node, owner);
        if (mount) {
          const mounts = overlays.get(mount.setter) ?? new Map<string, Mount>();
          mounts.set(key(position(node)), mount);
          overlays.set(mount.setter, mounts);
          // 버튼 선언을 추적할 수 없는 경우에도 직접 전달한 닫기 콜백의 근거를 보존한다.
          if (mount.handler && mount.reset) add({
            pages: paths, component: component.id, label: name + " · 닫기 콜백", kind: "close", target: name,
            source: position(node), handler: position(mount.handler), via: [position(mount.reset)],
            condition: conditions.join(" && ") || undefined
          });
        }
        // 컴포넌트로 전달한 메뉴 배열은 실제 라우터에 있는 목적지와 짝을 이룬 항목만 사용한다.
        if (/Nav|Tab|Menu/.test(name) || jsxValue(node, "to")) {
          const items = arrayOf(checker, jsxValue(node, "items") ?? jsxValue(node, "tabs") ?? jsxValue(node, "links"));
          const options: { item: ts.ObjectLiteralExpression; key?: string }[] = mappedLinks(checker, node);
          for (const item of items?.elements ?? []) if (ts.isObjectLiteralExpression(item)) options.push({ item });
          for (const { item: option, key } of options) {
            const strings = new Map(option.properties.flatMap(p => ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer) ?
              [[p.name.getText(), p.initializer.text] as const] : []));
            const target = key ? strings.get(key) : strings.get("to") ?? strings.get("href") ?? strings.get("path");
            const text = label(strings.get("label") ?? strings.get("title") ?? (key ? target : undefined));
            if (target && text && localPath.test(target)) add({
              pages: paths, component: component.id, label: text, kind: "navigate", target,
              source: key ? position(node) : position(option), via: [position(key ? option : node)], shared: paths.length > 1, condition: conditions.join(" && ") || undefined
            });
          }
        }
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
        const hook = /^use[A-Z]/.test(name);
        const declaration = hook ? callbackFunction(checker, callee) : undefined;
        const local = declaration && project.sources.includes(declaration.getSourceFile()) ? declaration : undefined;
        if (hook) {
          const kind = /^use(State|Reducer)$/.test(name) ? "state" : /Context$/.test(name) ? "context" :
            /Store$/.test(name) ? "store" : /Query|Queries|Mutation/.test(name) ? "query" : "hook";
          const binding = ts.isVariableDeclaration(node.parent) ? node.parent.name : undefined;
          const variable = binding && ts.isIdentifier(binding) ? binding.text : binding && ts.isArrayBindingPattern(binding) ? binding.elements[0]?.getText() : undefined;
          record(kind, variable ? name + " → " + variable : name, node, local);
          if (local) inspect(local, depth + 1);
        } else if (name === "map" && ts.isPropertyAccessExpression(callee) && node.arguments[0] &&
          ts.findAncestor(node, n => ts.isJsxExpression(n)) && /<[\w>]/.test(node.arguments[0].getText())) {
          record("repeat", expression(callee.expression), node);
        } else if (name === "fetch" || /graphql|requestGraph|apiRequest/i.test(name) ||
          ts.isPropertyAccessExpression(callee) && /^(?:axios|api|client|http)$/.test(callee.expression.getText()) && /^(get|post|query|request)$/.test(name)) {
          // GraphQL 연산명과 REST 응답의 바인딩만 기록한다. 변수·주소·요청 본문은 저장하지 않는다.
          const arg = node.arguments[0];
          const document = arg && (ts.isTemplateExpression(arg) ? arg.head.text : ts.isStringLiteralLike(arg) ? arg.text : "");
          const operation = document?.trim().match(/^(query|mutation|subscription)\s+([_a-zA-Z]\w*)\b/);
          const parent = ts.isAwaitExpression(node.parent) ? node.parent.parent : node.parent;
          const binding = ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? label(parent.name.text) : undefined;
          const detail = operation ? label(operation[1] + " " + operation[2]) : binding;
          record("api", expression(callee) + (detail ? " → " + detail : ""), node);
        }
      }
      if ((ts.isConditionalExpression(node) || ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
        && ts.isJsxExpression(node.parent)) {
        const cond = ts.isConditionalExpression(node) ? node.condition : node.left;
        record("condition", expression(cond), cond);
      }
      ts.forEachChild(node, visit);
    }
    if (fn.body) visit(fn.body);
  }
  inspect(owner, 0);
  for (const [f, decl] of bindings) if (fields.has(decl)) f.fields = [...fields.get(decl)!];
}

/** 라우터 리터럴과 등록 패턴이 한 가지로 좁혀진 템플릿만 연결한다. 값을 생성해 경로를 채우지 않는다. */
function destination(arg: ts.Expression | string | undefined, routes: string[]) {
  if (!arg) return;
  const raw = typeof arg === "string" ? arg : ts.isStringLiteralLike(arg) ? arg.text : ts.isTemplateExpression(arg) ?
    arg.head.text + arg.templateSpans.map(s => "__value__" + s.literal.text).join("") : undefined;
  const path = raw?.split(/[?#]/)[0];
  if (!path || !localPath.test(path)) return;
  if (routes.includes(path)) return path;
  const candidates = routes.filter(r => r.includes(":") && matchPath(r, path));
  if (candidates.length === 1) return candidates[0];
}

/** 한 setter를 여러 시트에서 공유하면 현재 이벤트가 경유한 JSX 호출 위치만 인정한다. */
function surfaceTarget(mounts: Map<string, Mount> | undefined, goal: Goal) {
  if (!mounts) return;
  const sites = goal.components.flatMap(site => mounts.get(key(site)) ?? []);
  if (sites.length === 1) return sites[0];
  if (mounts.size === 1) return mounts.values().next().value;
}

function effect(goal: Goal, checker: ts.TypeChecker, node: ReturnType<typeof nodeIndex>, routes: string[],
  overlays: Surfaces, sites: BoardPoint[], position: Position): Effect {
  const navigation = goal.calls.filter(c => c.kind === "router").map(c => node(c.source, ts.isCallExpression));
  const link = goal.control === "link" && node(goal.source, tag);
  const route = destination(goal.destination ?? (link ? jsxValue(link, "to") ?? jsxValue(link, "href") : undefined), routes);
  if (route) return { kind: "navigate", target: route };
  if (navigation.length === 1) {
    const arg = navigation[0]?.arguments[0];
    if (arg?.getText() === "-1") return { kind: "back" };
    const target = destination(arg, routes);
    if (target) return { kind: "navigate", target };
  }
  const writes = goal.calls.filter(c => c.kind === "state-update");
  const effects: { kind: "open" | "close"; mount: Mount }[] = [];
  for (const write of writes) {
    const update = node(write.source, ts.isCallExpression);
    if (!update) continue;
    const setter = resolveDeclaration(checker, update.expression);
    const mounts = setter && overlays.get(setter);
    if (!mounts) continue;
    const current = surfaceTarget(mounts, goal);
    for (const mount of current ? [current] : mounts.values()) {
      const kind = direction(checker, mount, update);
      if (!kind || !current && kind === "close") continue;
      if (kind === "close" && mount.handler && !goal.components.some(site => key(site) === key(position(mount.tag)))) continue;
      effects.push({ kind, mount });
    }
  }
  if (effects.length === 1) {
    const { kind, mount } = effects[0];
    const refs = [mount.tag, ...(kind === "close" && mount.handler ?
      [jsxValue(mount.tag, "onClose") ?? jsxValue(mount.tag, "onDismiss")] : [])];
    for (const ref of refs) if (ref && !sites.some(site => key(site) === key(position(ref)))) sites.push(position(ref));
    const owner = ts.findAncestor(mount.tag, fn);
    const guard = owner && guards(mount.tag, owner).join(" && ");
    return { kind, target: mount.tag.tagName.getText(), condition: guard || undefined };
  }
  if (goal.control === "input") return { kind: "input" };
  if (goal.calls.some(c => c.kind === "bridge")) return { kind: "external" };
  if (goal.calls.some(c => c.kind === "api" || c.kind === "boundary" &&
    /\.(?:refetch|invalidateQueries|mutateAsync|mutate)$/.test(node(c.source, ts.isCallExpression)?.expression.getText() ?? ""))) return { kind: "data" };
  if (writes.length || goal.calls.some(c => c.kind === "store-action")) {
    const write = writes.length === 1 && node(writes[0].source, ts.isCallExpression);
    return { kind: "state", target: write ? label(expression(write.expression)) : undefined };
  }
  return { kind: "unknown" };
}

export function collectBoardRelations(board: SourceBoard, root: string, project: Project, goals: Goal[], labels: Map<string, string>, position: Position) {
  const node = nodeIndex(root, project);
  const { pages: active, inherited, restrictions } = memberships(board, project.checker, node);
  const controls = new Map<string, Component>();
  const overlays: Surfaces = new Map();
  const actions = new Map<string, BoardAction>();
  const routes = board.pages.map(p => p.path);
  function add(action: Omit<BoardAction, "id">) {
    if (!action.pages.length || action.kind === "navigate" && !routes.includes(action.target ?? "")) return;
    const surface = action.kind === "open" || action.kind === "close";
    const inheritedGuards = action.component && !surface ? inherited.get(action.component) : undefined;
    if (inheritedGuards?.length)
      action.condition = [...new Set([...inheritedGuards, action.condition].filter(Boolean))].join(" && ");
    const signature = [key(action.source), action.handler && key(action.handler), action.kind, action.target, action.label, action.condition];
    // 같은 선언과 핸들러를 공유해도 서로 다른 JSX 인스턴스의 열기·닫기 연결은 보존한다.
    if (surface) signature.push(action.via?.map(key).join("|"));
    const id = createHash("sha256").update(JSON.stringify(signature)).digest("hex").slice(0, 16);
    const previous = actions.get(id);
    if (previous) {
      previous.pages = [...new Set([...previous.pages, ...action.pages])];
      previous.shared = previous.pages.length > 1;
    } else actions.set(id, { ...action, id });
  }
  for (const c of board.graph.components) {
    const owner = node(c.source, fn);
    if (owner) inspectComponent(c, owner, project, position, board.facts, controls, overlays, add, active.get(c.id) ?? []);
  }
  const callbacks = [...actions.values()].filter(a => a.kind === "close");
  const links = new Set([...actions.values()].filter(a => a.kind === "navigate").map(a => key(a.source)));
  const linked = new Set(goals.filter(g => g.routes).map(g => key(g.source)));
  for (const goal of goals) {
    if (links.has(key(goal.source))) continue;
    const component = controls.get(key(goal.source));
    if (!component && !goal.routes || !goal.routes && linked.has(key(goal.source))) continue;
    const paths = component ? active.get(component.id) ?? [] : goal.routes ?? [];
    const sites = [...goal.components, ...goal.calls.filter(c => c.kind === "router" || c.kind === "state-update" || c.kind === "store-action").map(c => c.source)];
    const source = node(goal.source, tag);
    const aria = source && jsxValue(source, "aria-label");
    const choices: string[] = [];
    function collect(node: ts.Node) {
      if (ts.isConditionalExpression(node)) { collect(node.whenTrue); collect(node.whenFalse); }
      else if (ts.isStringLiteralLike(node) && label(node.text)) choices.push(node.text);
    }
    if (aria) collect(aria);
    const name = label(labels.get(goal.id)) ?? (choices.length ? choices.join(" / ") : source?.tagName.getText() ?? goal.control);
    const action = effect(goal, project.checker, node, routes, overlays, sites, position);
    if (action.kind === "navigate" && !routes.includes(action.target ?? "")) {
      action.kind = "unknown";
      action.target = undefined;
    }
    const owner = component && node(component.source, fn);
    const conditions = source && owner ? guards(source, owner) : [];
    if (action.condition) conditions.push(action.condition);
    const condition = [...new Set(conditions)].join(" && ");
    const pages = paths.filter(path => (!goal.routes || goal.routes.includes(path)) &&
      goal.components.every(v => restrictions.get(key(v))?.includes(path) ?? true));
    if (action.kind === "close" && goal.handler) for (const prop of callbacks) {
      if (prop.target === action.target && prop.handler && key(prop.handler) === key(goal.handler) &&
        sites.some(site => key(site) === key(prop.source)) && prop.pages.every(path => pages.includes(path))) actions.delete(prop.id);
    }
    if (action.kind === "state" && goal.calls.length) {
      const updates = goal.calls.filter(c => c.kind === "state-update").map(c => node(c.source, ts.isCallExpression));
      const update = updates.length === 1 && updates[0];
      if (update && update.arguments[0] && ts.isArrowFunction(update.arguments[0])) {
        const callback = update.arguments[0];
        const setter = resolveDeclaration(project.checker, update.expression);
        const target = setter && surfaceTarget(overlays.get(setter), goal)?.tag.tagName.getText();
        if (target && ts.isPrefixUnaryExpression(callback.body) && callback.body.operator === ts.SyntaxKind.ExclamationToken &&
          callback.body.operand.getText() === callback.parameters[0]?.name.getText()) {
          for (const kind of ["open", "close"] as const) {
            const state = kind === "open" ? "닫혀 있을 때" : "열려 있을 때";
            add({
              pages, component: component?.id, label: name, kind, target, condition: [condition, state].filter(Boolean).join(" && "),
              source: goal.source, handler: goal.handler, via: sites, shared: pages.length > 1
            });
          }
          continue;
        }
      }
    }
    add({
      pages, component: component?.id, label: name, ...action, condition: condition || undefined, source: goal.source,
      handler: goal.handler, via: sites, shared: pages.length > 1
    });
  }
  board.actions = [...actions.values()];
}
