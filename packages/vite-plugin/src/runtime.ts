import type MagicString from "magic-string";
import ts from "typescript";
import { encodeSourceId, sourceAttribute } from "@app-storyboard/core/source-id";

export const runtimeId = "virtual:app-storyboard-runtime";

// 개발 서버의 브라우저 모듈이다. 전역 API에는 함수, 이벤트, DOM, 인수, 반환값을 전달하지 않는다.
// 이벤트 전파가 중단되거나 타이머가 실행되어도 현재 브라우저 이벤트가 다르면 진입으로 인정하지 않는다.
export const runtimeModule = `
const declarations = new WeakMap();
const sites = new WeakMap();
const querySites = new WeakMap();
const checks = new Map();
export function query(token, params) {
  let same = false;
  try {
    const url = /^#\\/(?!\\/)/.test(location.hash) ? new URL(location.hash.slice(1), location.href) : new URL(location.href);
    same = URLSearchParams.prototype.toString.call(params) === url.searchParams.toString();
  } catch {}
  checks.set(token, same && checks.get(token) !== false);
  return params;
}
export function site(token, element) {
  const props = element?.props;
  if (props && typeof props === "object") sites.set(props, token);
  if (checks.get(token) && props && typeof props === "object") querySites.set(props, location.href);
  checks.delete(token);
  return element;
}
let armed, current, matched, expected, entered = false, callee;
const api = Object.freeze({
  siteOf(props) { return sites.get(props); },
  queryMatches(props) { return querySites.get(props) === location.href; },
  arm(token) {
    armed = typeof token === "string" ? token : undefined;
    current = matched = expected = callee = undefined;
    entered = false;
  },
  read() {
    current = armed = matched = expected = undefined;
    return callee ? {entered, callee} : {entered};
  }
});
if (typeof window !== "undefined" && !("__sbRuntime" in window)) {
  Object.defineProperty(window, "__sbRuntime", {value: api});
  window.addEventListener("click", event => {
    if (!armed || !event.isTrusted) return;
    const token = armed;
    armed = undefined;
    if (!event.composedPath().some(node => node instanceof Element && node.getAttribute("${sourceAttribute}") === token)) return;
    current = new WeakRef(event);
    matched = token;
  }, true);
}
function dispatching() {
  const event = current?.deref();
  return !!event && event.eventPhase !== 0 && event === window.event;
}
export function register(fn, id) {
  if (typeof fn === "function") declarations.set(fn, id);
}
export function enter(token, fn) {
  if (token === matched && dispatching()) {
    entered = true;
    expected = declarations.get(fn);
  }
  return fn;
}
export function called(id) {
  if (id === expected && dispatching()) callee = id;
}
`;

/** JSX와 함수 선언의 좌표는 모두 원본 AST에서 얻는다. 앱이 쓰는 이름과 겹치지 않는 import를 한 번만 추가한다. */
export function runtimeEdits(source: ts.SourceFile, edit: MagicString, fingerprint: string) {
  let ns = "__sbClick";
  while (source.text.includes(ns)) ns += "_";
  const registrations: string[] = [];
  let used = false;
  // 호이스팅이 보장되는 모듈 또는 함수 본문 직속 선언만 등록한다.
  // 디렉티브, 생성기와 조건부 블록은 실행 의미가 달라질 수 있어 제외한다.
  function register(fn: ts.FunctionDeclaration) {
    const owner = fn.parent;
    if (!fn.name || !fn.body || fn.asteriskToken || directive(fn.body.statements[0]) ||
        !(ts.isSourceFile(owner) || ts.isBlock(owner) && ts.isFunctionLike(owner.parent) && !directive(owner.statements[0]))) return;
    const id = JSON.stringify(encodeSourceId(source.fileName, fn.getStart(source), fingerprint));
    const record = `${ns}.register(${fn.name.text},${id});`;
    if (ts.isSourceFile(owner)) registrations.push(record);
    else edit.appendLeft(owner.getStart(source)+1, record);
    edit.appendLeft(fn.body.getStart(source)+1, `${ns}.called(${id});`);
    used = true;
  }
  function mark(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement, token: string) {
    for (const attr of node.attributes.properties) {
      if (!ts.isJsxAttribute(attr) || attr.name.getText(source) !== "onClick" ||
          !attr.initializer || !ts.isJsxExpression(attr.initializer)) continue;
      const fn = attr.initializer.expression;
      if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || fn.asteriskToken) continue;
      const body = fn.body;
      const entry = `${ns}.enter(${JSON.stringify(token)}`;
      if (ts.isBlock(body)) {
        if (directive(body.statements[0])) continue;
        edit.appendLeft(body.getStart(source)+1, entry+");");
      } else if (ts.isCallExpression(body) && ts.isIdentifier(body.expression) && /^on[A-Z]/.test(body.expression.text)) {
        // 원래 식별자를 한 번만 평가하고 같은 함수 참조에 그대로 인수를 전달한다.
        edit.appendLeft(body.expression.getStart(source), entry+",");
        edit.appendRight(body.expression.end, ")");
      } else {
        edit.appendLeft(body.getStart(source), "("+entry+"),(");
        edit.appendRight(body.end, "))");
      }
      used = true;
    }
  }
  // React 요소를 그대로 돌려준다. 호출 위치는 props 객체와 약하게 연결하고 앱에 속성을 추가하지 않는다.
  function site(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement, token: string) {
    // 기본값 분기에서 읽은 쿼리와 주소의 일치 여부만 기록한다. 평가 순서와 get의 수신자를 유지한다.
    for (const prop of node.attributes.properties) {
      if (!ts.isJsxAttribute(prop) || !prop.initializer || !ts.isJsxExpression(prop.initializer)) continue;
      const expr = prop.initializer.expression;
      if (!expr || !ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken) continue;
      const call = expr.left;
      if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression) ||
          call.expression.name.text !== "get" || call.arguments.length !== 1 || !ts.isStringLiteralLike(call.arguments[0])) continue;
      const value = call.expression.expression;
      if (!ts.isIdentifier(value) && !ts.isNewExpression(value)) continue;
      edit.prependRight(value.getStart(source), ns + ".query(" + JSON.stringify(token) + ",");
      edit.appendLeft(value.end, ")");
    }
    const element = ts.isJsxOpeningElement(node) ? node.parent : node;
    const child = ts.isJsxElement(element.parent) || ts.isJsxFragment(element.parent) || ts.isJsxAttribute(element.parent);
    edit.prependRight(element.getStart(source), (child ? "{" : "(") + ns + ".site(" + JSON.stringify(token) + ",");
    edit.appendLeft(element.end, child ? ")}" : "))");
    used = true;
  }
  function finish() {
    if (!used) return;
    const first = source.statements.find(s => !directive(s));
    if (first) edit.appendLeft(first.getStart(source), `;import * as ${ns} from "${runtimeId}";${registrations.join("")}\n`);
  }
  return { register, mark, site, finish };
}

function directive(statement?: ts.Statement) {
  return !!statement && ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression);
}
