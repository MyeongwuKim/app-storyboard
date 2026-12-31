import ts from "typescript";
import { callbackFunction } from "./jsx-callbacks.js";
import { resolveDeclaration } from "./project-code.js";
import { importedName, isStateUpdate, reducerDispatch, resolveHookHandler, resolveStoreAction, returnedExpression } from "./state-calls.js";
import { jsxValue } from "./wireframe-routes.js";

type Read = { setter: ts.Declaration; field?: string; choice?: string | true | string[]; lookup?: boolean };
export type Mount = Read & {
  tag: ts.JsxOpeningLikeElement;
  handler?: ts.FunctionLikeDeclaration;
  reset?: ts.CallExpression;
};
export type Surfaces = Map<ts.Declaration, Map<string, Mount>>;
const K = ts.SyntaxKind;

/** 직접 반환한 객체에서 선택한 속성만 따라간다. 축약 속성은 반환 위치가 아닌 변수 선언을 참조한다. */
function property(checker: ts.TypeChecker, obj: ts.Expression, field: string) {
  if (!ts.isObjectLiteralExpression(obj)) return;
  // 뒤쪽의 spread가 값을 덮어쓸 수 있으면 해당 필드의 값을 확정하지 않는다.
  const p = [...obj.properties].reverse().find(p => !p.name || ts.isComputedPropertyName(p.name) || p.name.getText() === field);
  if (!p?.name || ts.isComputedPropertyName(p.name)) return;
  if (p && ts.isPropertyAssignment(p)) return p.initializer;
  if (p && ts.isShorthandPropertyAssignment(p)) {
    const decl = checker.getShorthandAssignmentValueSymbol(p)?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl)) return decl.initializer;
    if (decl && ts.isBindingElement(decl) && ts.isIdentifier(decl.name)) return decl.name;
  }
}

/** 반복 목록과 검색 결과 전체를 의존성으로 간주하지 않고 선택된 항목을 식별하는 비교식만 추적한다. */
function readGate(checker: ts.TypeChecker, input: ts.Expression, out: Read[]) {
  const seen = new Set<ts.Node>();
  function visit(e?: ts.Expression, field?: string, choice?: Read["choice"], lookup = false): void {
    if (!e || seen.has(e) || seen.size >= 80) return;
    seen.add(e);
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e))
      return visit(e.expression, field, choice, lookup);
    if (ts.isPropertyAccessExpression(e)) return visit(e.expression, e.name.text, choice, lookup);
    if (ts.isBinaryExpression(e)) {
      const op = e.operatorToken.kind;
      if (op === K.AmpersandAmpersandToken || op === K.QuestionQuestionToken || op === K.BarBarToken) {
        visit(e.left, field, choice, lookup);
        visit(e.right, field, choice, lookup);
      } else if (op === K.EqualsEqualsEqualsToken || op === K.EqualsEqualsToken) {
        if (ts.isStringLiteralLike(e.right)) visit(e.left, field, e.right.text, lookup);
        else if (e.right.kind === K.TrueKeyword) visit(e.left, field, true, lookup);
        else if (lookup && (ts.isIdentifier(e.right) && e.right.text !== "undefined" || ts.isPropertyAccessExpression(e.right))) {
          visit(e.left, field, choice, lookup);
          visit(e.right, field, choice, lookup);
        } else if (ts.isPropertyAccessExpression(e.left) && ts.isIdentifier(e.right)) {
          // 다른 뷰 상태와 비교하는 경우 문자열 리터럴 집합만 허용한다. false·숫자 비교에는 참값 규칙을 적용하지 않는다.
          const type = checker.getTypeAtLocation(e.right);
          const values = type.isUnion() ? type.types : [type];
          if (values.every(v => v.isStringLiteral())) visit(e.left, field, values.map(v => v.value), lookup);
        }
      } else if ((op === K.ExclamationEqualsEqualsToken || op === K.ExclamationEqualsToken) &&
        (e.right.kind === K.NullKeyword || e.right.getText() === "undefined")) visit(e.left, field, choice, lookup);
      return;
    }
    if (ts.isCallExpression(e)) {
      if (e.expression.getText() === "Boolean") return visit(e.arguments[0], field, choice, lookup);
      const find = ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "find";
      if (find || importedName(checker, e.expression, ["react"]) === "useMemo") {
        const cb = e.arguments[0] && callbackFunction(checker, e.arguments[0]);
        if (cb) visit(returnedExpression(cb), field, choice, lookup || find);
      } else if (field && /^use[A-Z]/.test(e.expression.getText())) {
        const hook = callbackFunction(checker, e.expression);
        const obj = hook && returnedExpression(hook);
        if (obj) visit(property(checker, obj, field), undefined, choice, lookup);
      }
      return;
    }
    if (!ts.isIdentifier(e)) return;
    const decl = resolveDeclaration(checker, e);
    if (!decl) return;
    if (ts.isVariableDeclaration(decl) && decl.parent.flags & ts.NodeFlags.Const) {
      const selected = resolveStoreAction(checker, decl);
      if (selected?.setter && selected.field && !field) out.push({ setter: selected.setter, field: selected.field, choice, lookup });
      else visit(decl.initializer, field, choice, lookup);
      return;
    }
    if (!ts.isBindingElement(decl)) return;
    if (ts.isObjectBindingPattern(decl.parent) && ts.isVariableDeclaration(decl.parent.parent))
      return visit(decl.parent.parent.initializer, (decl.propertyName ?? decl.name).getText(), choice, lookup);
    if (!ts.isArrayBindingPattern(decl.parent) || decl.parent.elements[0] !== decl) return;
    const setter = decl.parent.elements[1];
    if (setter && ts.isBindingElement(setter) && (isStateUpdate(checker, setter) || reducerDispatch(checker, setter)))
      out.push({ setter, field, choice, lookup });
  }
  visit(input);
}

/** dispatch의 액션 객체를 화면 열기로 오인하지 않도록 단순 switch 분기의 실제 반환값만 읽는다. */
function reducerValue(checker: ts.TypeChecker, hook: ts.CallExpression, arg: ts.Expression) {
  const reducer = hook.arguments[0] && callbackFunction(checker, hook.arguments[0]);
  const body = reducer?.body;
  if (!reducer || !body || !ts.isBlock(body) || body.statements.length !== 1) return;
  const branch = body.statements[0];
  if (!ts.isSwitchStatement(branch) || !ts.isPropertyAccessExpression(branch.expression) ||
    resolveDeclaration(checker, branch.expression.expression) !== reducer.parameters[1]) return;
  const type = property(checker, arg, branch.expression.name.text);
  if (!type || !ts.isStringLiteralLike(type)) return;
  for (const c of branch.caseBlock.clauses) if (ts.isCaseClause(c) && ts.isStringLiteralLike(c.expression) &&
    c.expression.text === type.text && c.statements.length === 1 && ts.isReturnStatement(c.statements[0])) return c.statements[0].expression;
}

/** 실제 값을 넣거나 해제한 경우만 방향을 정한다. 함수형 업데이트와 분기 불명의 dispatch는 상태 변경으로 남긴다. */
export function direction(checker: ts.TypeChecker, gate: Read, call: ts.CallExpression) {
  const arg = call.arguments[0];
  if (!arg) return;
  const reducer = reducerDispatch(checker, gate.setter);
  const raw = reducer ? reducerValue(checker, reducer, arg) : arg;
  if (!raw) return;
  if (raw.kind === K.NullKeyword || raw.kind === K.FalseKeyword) return "close";
  const value = gate.field ? property(checker, raw, gate.field) : raw;
  if (!value) return;
  if (value.kind === K.NullKeyword || value.kind === K.FalseKeyword) return "close";
  if (gate.choice === true) return value.kind === K.TrueKeyword ? "open" : undefined;
  if (gate.choice !== undefined) {
    const choices = Array.isArray(gate.choice) ? gate.choice : [gate.choice];
    return ts.isStringLiteralLike(value) && choices.includes(value.text) ? "open" : undefined;
  }
  if (ts.isIdentifier(value)) {
    const param = resolveDeclaration(checker, value);
    if (param && ts.isParameter(param) && ts.isFunctionLike(param.parent) && param.parent.parameters[0] === param) {
      const map = param.parent.parent;
      if (ts.isCallExpression(map) && ts.isPropertyAccessExpression(map.expression) && map.expression.name.text === "map" &&
          map.arguments[0] === param.parent) return "open";
    }
  }
  if (value.kind === K.TrueKeyword || ts.isObjectLiteralExpression(value) || gate.lookup && ts.isPropertyAccessExpression(value) ||
    gate.field && ts.isStringLiteralLike(value) && value.text) return "open";
}

/** JSX 표시 조건에 읽힌 상태와 닫기 함수가 해제하는 상태를 교차 확인한다. 복수 후보는 임의로 선택하지 않는다. */
export function surfaceMount(checker: ts.TypeChecker, tag: ts.JsxOpeningLikeElement, owner: ts.FunctionLikeDeclaration): Mount | undefined {
  const close = jsxValue(tag, "onClose") ?? jsxValue(tag, "onDismiss");
  const visible = jsxValue(tag, "open") ?? jsxValue(tag, "opened") ?? jsxValue(tag, "isOpen") ?? jsxValue(tag, "visible");
  if (!close && !visible) return;
  const reads: Read[] = [];
  if (visible) readGate(checker, visible, reads);
  else for (let child: ts.Node = tag, n = tag.parent; n && n !== owner; child = n, n = n.parent) {
    if (ts.isBinaryExpression(n) && n.right === child && n.operatorToken.kind === K.AmpersandAmpersandToken)
      readGate(checker, n.left, reads);
    if (ts.isConditionalExpression(n) && n.whenTrue === child) readGate(checker, n.condition, reads);
    if (ts.isIfStatement(n) && n.thenStatement === child) readGate(checker, n.expression, reads);
  }
  if (!reads.length) return;
  if (!close) return reads.length === 1 ? { tag, ...reads[0] } : undefined;
  const binding = resolveDeclaration(checker, close);
  const handler = callbackFunction(checker, close) ?? resolveHookHandler(checker, binding)?.handler ?? resolveStoreAction(checker, binding)?.action;
  const body = handler?.body;
  if (!body) return;
  const calls = ts.isBlock(body) ? body.statements.filter(ts.isExpressionStatement).map(s => s.expression) : [body];
  const matches = new Map<ts.Declaration, Mount>();
  for (const reset of calls) if (ts.isCallExpression(reset)) {
    const decl = resolveDeclaration(checker, reset.expression);
    for (const gate of reads) if (gate.setter === decl && direction(checker, gate, reset) === "close")
      matches.set(decl, { ...gate, tag, handler, reset });
  }
  return matches.size === 1 ? matches.values().next().value : undefined;
}
