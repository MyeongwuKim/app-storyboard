import ts from "typescript";

type Props = Record<string, unknown>;
const privateKey = /^(?:__proto__|prototype|constructor|dangerouslySetInnerHTML)$|password|secret|accessToken|authorization|cookie|credential|api.?key/i;
const address = /url$|href$|src$|email$|phone$/i;

/** 타입으로 확인한 JSON 필드만 제공한다. 함수는 최상위 콜백에 한해 프리뷰 모듈에서 비활성화한다. */
export function sampleInputs(checker: ts.TypeChecker, fn: ts.FunctionLikeDeclaration, wrapper = false) {
  const param = fn.parameters[0];
  const props: Props = {}, alternate: Props = {}, empty: Props = {};
  const callbacks: string[] = [], variants: Props[] = [];
  let hasList = false, budget = 180;
  if (!param) return { props, alternate, empty, callbacks, hasList, variants };
  const input = checker.getTypeAtLocation(param);
  const reads = new Set<string>();
  function visit(node: ts.Node) {
    if (ts.isPropertyAccessExpression(node)) reads.add(node.name.text);
    if (ts.isBindingElement(node)) reads.add((node.propertyName ?? node.name).getText());
    ts.forEachChild(node, visit);
  }
  visit(fn);

  function value(type: ts.Type, name: string, index: number, depth: number): unknown {
    if (depth > 5 || --budget < 0 || privateKey.test(name) || address.test(name)) return;
    const t = checker.getNonNullableType(type);
    if (t.flags & ts.TypeFlags.Boolean) return false;
    if (t.isUnion()) return value(t.types[index % t.types.length], name, index, depth + 1);
    if (t.isStringLiteral()) return /^[\p{L}\p{N}_-]{1,32}$/u.test(t.value) ? t.value : undefined;
    if (t.isNumberLiteral()) return t.value;
    if (t.flags & ts.TypeFlags.Number) return index + 1;
    if (t.flags & ts.TypeFlags.BooleanLiteral) return checker.typeToString(t) === "true";
    if (t.flags & ts.TypeFlags.String) {
      if (/hex$/i.test(name)) return index ? "#546983" : "#36404f";
      if (/^(?:date|createdAt|updatedAt)$/i.test(name)) return "2026-01-0" + (index + 1);
      if (/id$/i.test(name)) return "example-" + (index + 1);
      return "예시 " + (index + 1);
    }
    if (checker.isArrayType(t)) {
      const child = t.getNumberIndexType();
      if (!child) return;
      const entries = [0, 1].map(i => value(child, name, i, depth + 1));
      return entries.includes(undefined) ? undefined : entries;
    }
    if (!(t.flags & ts.TypeFlags.Object) || t.getCallSignatures().length || t.getConstructSignatures().length) return;
    const obj: Props = {};
    for (const field of t.getProperties()) {
      const key = field.name;
      // 선택적인 날짜와 상태 표식을 임의로 채우면 보관·삭제 등의 다른 조건부 UI가 활성화될 수 있다.
      if (field.flags & ts.SymbolFlags.Optional && (!reads.has(key) || address.test(key) || /At$|On$/.test(key))) continue;
      const sample = value(checker.getTypeOfSymbolAtLocation(field, param), key, index, depth + 1);
      if (sample === undefined) return;
      obj[key] = sample;
    }
    return Object.keys(obj).length ? obj : undefined;
  }

  if (input.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown) || input.isUnion()) return;
  for (const field of input.getProperties()) {
    const key = field.name;
    if (privateKey.test(key)) return;
    if (wrapper && key === "children") continue;
    const type = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(field, param));
    if (!wrapper && type.getCallSignatures().length) {
      callbacks.push(key);
      continue;
    }
    if (field.flags & ts.SymbolFlags.Optional && !checker.isArrayType(type)) continue;
    const first = value(type, key, 0, 0), second = value(type, key, 1, 0);
    if (first === undefined || second === undefined) return;
    props[key] = first;
    alternate[key] = second;
    empty[key] = checker.isArrayType(type) ? [] : first;
    hasList ||= checker.isArrayType(type);
    // 세 종류 이상의 객체를 구분하는 배열은 나머지 타입을 별도 입력에 두 개씩 나눈다.
    const row = checker.isArrayType(type) && type.getNumberIndexType();
    if (row && row.isUnion() && row.types.every(t => t.flags & ts.TypeFlags.Object)) {
      for (let i = 2; i < row.types.length; i += 2) {
        const pair = row.types.slice(i, i + 2).map((t, n) => value(t, key, i + n, 1));
        if (pair.includes(undefined)) return;
        variants.push({ [key]: pair });
      }
    }
  }
  return { props, alternate, empty, callbacks, hasList, variants };
}
