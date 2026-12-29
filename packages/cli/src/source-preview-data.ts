import ts from "typescript";

type Props = Record<string, unknown>;
const privateKey = /^(?:__proto__|prototype|constructor|dangerouslySetInnerHTML)$|password|secret|token|auth|cookie|credential|api.?key|permission|admin|session|loggedIn|isSignedIn/i;
const address = /url$|href$|src$|email$|phone$/i;

/** 미리보기 대상에서 사용하는 타입 필드만 재귀적으로 평가한다. 순환 타입은 입력 생성 한도로 차단한다. */
function typedValue(checker: ts.TypeChecker, scope: ts.Node) {
  let budget = 320;
  const reads = new Set<string>();
  function visit(node: ts.Node) {
    if (ts.isPropertyAccessExpression(node)) reads.add(node.name.text);
    if (ts.isBindingElement(node)) reads.add((node.propertyName ?? node.name).getText());
    ts.forEachChild(node, visit);
  }
  visit(scope);

  function value(type: ts.Type, name: string, index: number, depth: number): unknown {
    if (depth > 6 || --budget < 0 || privateKey.test(name) || address.test(name)) return;
    const t = checker.getNonNullableType(type);
    if (t.flags & ts.TypeFlags.Boolean) return /selected|completed|checked|done|active|expanded/i.test(name) && Boolean(index % 2);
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
      const sample = value(checker.getTypeOfSymbolAtLocation(field, scope), key, index, depth + 1);
      if (sample === undefined) return;
      obj[key] = sample;
    }
    return Object.keys(obj).length ? obj : undefined;
  }

  return value;
}

/** 읽기 전용 Hook이 소비하는 결과 타입을 따른다. 인증·권한·변경 요청에는 입력을 넣지 않는다. */
export function sampleReadData(checker: ts.TypeChecker, call: ts.CallExpression, scope: ts.Node) {
  const type = checker.getNonNullableType(checker.getTypeAtLocation(call));
  const field = type.getProperty("data");
  const data = field ? checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(field, call)) : type;
  if (!field && !checker.isArrayType(data)) return;
  if (!checker.isArrayType(data) && !(data.flags & ts.TypeFlags.Object)) return;
  const value = typedValue(checker, scope);
  const sample = value(data, "data", 0, 0);
  if (!sample || typeof sample !== "object") return;
  const entries = Object.entries(sample);
  const empty = Array.isArray(sample) ? [] : entries.some(([,v]) => Array.isArray(v))
    ? Object.fromEntries(entries.map(([k,v]) => [k, Array.isArray(v) ? [] : v])) : undefined;
  function envelope(payload: unknown) {
    if (!field) return payload;
    const obj: Props = { data: payload };
    for (const key of ["isError","isLoading","isFetching","isPending","isSuccess","isFetched","status","fetchStatus","error"]) {
      if (!type.getProperty(key)) continue;
      obj[key] = key === "status" ? "success" : key === "fetchStatus" ? "idle" : key === "error" ? null :
        key === "isSuccess" || key === "isFetched";
    }
    return obj;
  }
  return { full: envelope(sample), empty: empty && envelope(empty) };
}

/** 타입으로 확인한 JSON 필드만 제공한다. 함수는 최상위 콜백에 한해 프리뷰 모듈에서 비활성화한다. */
export function sampleInputs(checker: ts.TypeChecker, fn: ts.FunctionLikeDeclaration, wrapper = false) {
  const param = fn.parameters[0];
  const props: Props = {}, alternate: Props = {}, empty: Props = {};
  const callbacks: string[] = [], variants: Props[] = [];
  let hasList = false;
  if (!param) return { props, alternate, empty, callbacks, hasList, variants };
  const input = checker.getTypeAtLocation(param);
  const value = typedValue(checker, fn);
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
