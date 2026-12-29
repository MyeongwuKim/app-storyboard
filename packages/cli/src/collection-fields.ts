import {
  buildSchema, getOperationAST, isEnumType, isListType, isNonNullType, isObjectType,
  Kind, parse, validate, validateSchema, type FieldNode, type GraphQLOutputType, type GraphQLSchema, type SelectionSetNode,
} from "graphql";
import type { NetworkSettings } from "@app-storyboard/core/result";

type Mock = NetworkSettings["graphqlMocks"][number];
type Json = Mock["json"];
export type Field = { key: string; node: FieldNode; children: Field[] };
const invalid = () => new Error("The collection path and item must match unambiguous selected fields. Supply both JSON responses for conditional data.");

/** 별칭과 조각을 펼쳐 등록된 읽기의 응답 키를 찾는다. 조건에 따라 달라지는 필드 구성은 추정하지 않는다. */
export function selectedQuery(rule: Mock) {
  const ast = parse(rule.document);
  const query = getOperationAST(ast, rule.operationName);
  if (query?.operation !== "query" || ast.definitions.some(node => node.kind === Kind.OPERATION_DEFINITION && node.operation !== "query")) {
    throw new Error("Automatic collection examples require a named GraphQL query.");
  }
  const fragments = new Map(ast.definitions.flatMap(node =>
    node.kind === Kind.FRAGMENT_DEFINITION ? [[node.name.value, node.selectionSet] as const] : []));
  // 중첩된 조각이 반복적으로 펼쳐지는 경우에도 응답 예시 크기를 제한한다.
  let remaining = 4096;
  function fields(selection: SelectionSetNode): Field[] {
    const result = new Map<string, Field>();
    const seen = new Set<SelectionSetNode>();
    function add(set: SelectionSetNode) {
      if (seen.has(set)) throw invalid();
      seen.add(set);
      for (const node of set.selections) {
        if (--remaining < 0 || node.directives?.length) throw invalid();
        if (node.kind === Kind.FIELD) {
          const key = node.alias?.value ?? node.name.value;
          if (result.has(key)) throw invalid();
          // 비교 경로 바깥에 있는 다른 조회의 조건부 필드는 펼칠 필요가 없다.
          let children: Field[] | undefined;
          result.set(key, { key, node, get children() { return children ??= node.selectionSet ? fields(node.selectionSet) : []; } });
        } else if (node.kind === Kind.FRAGMENT_SPREAD) {
          const fragment = fragments.get(node.name.value);
          if (!fragment) throw invalid();
          add(fragment);
        } else throw invalid();
      }
    }
    add(selection);
    return [...result.values()];
  }
  const roots = fields(query.selectionSet);
  function at(path: string[]) {
    const chain: Field[] = [];
    let current = roots;
    for (const key of path) {
      const field = current.find(candidate => candidate.key === key);
      if (!field) throw invalid();
      chain.push(field);
      current = field.children;
    }
    return chain;
  }
  return { ast, query, roots, at };
}

/** 수동 응답도 선택된 필드와 정확히 일치해야 한다. 배열 내부의 객체도 동일한 기준으로 확인한다. */
export function checkSelection(value: Json, field: Field) {
  function check(part: Json, fieldForPart: Field): boolean {
    const { children } = fieldForPart;
    if (Array.isArray(part)) return part.every(item => check(item, fieldForPart));
    if (part === null) return true;
    if (!children.length) return typeof part !== "object";
    return typeof part === "object" && children.length === Object.keys(part).length &&
      children.every(child => Object.hasOwn(part, child.key) && check(part[child.key], child));
  }
  if (value === null || Array.isArray(value) || !check(value, field)) throw invalid();
}

/** 목록과 상세의 같은 필드를 별칭에 관계없이 비교한다. 상세에만 있는 추가 필드는 허용한다. */
export function sameSelection(left: Json, a: Field, right: Json, b: Field): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((item, i) => sameSelection(item, a, right[i], b));
  }
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return left === right;
  return a.children.every(one => b.children.filter(two => one.node.name.value === two.node.name.value)
    .every(two => sameSelection(left[one.key], one, right[two.key], two)));
}

/** 사용자 제공 SDL만 해석한다. 스키마 주소에 대한 네트워크 요청이나 파일 로드는 하지 않는다. */
export function collectionSchema(sdl: string) {
  try {
    const schema = buildSchema(sdl);
    if (validateSchema(schema).length) throw new Error();
    return schema;
  } catch {
    throw new Error("Invalid GraphQL schema for collection generation.");
  }
}

/** 등록된 조회의 실제 반환 타입을 따라 항목을 합성한다. 목록과 상세에 같은 순번을 주면 공통 필드가 일치한다. */
export function sampleGenerator(schema: GraphQLSchema, selection: ReturnType<typeof selectedQuery>, path: string[], list: boolean) {
  if (validate(schema, selection.ast).length) throw new Error("The registered query does not match the supplied GraphQL schema.");
  const chain = selection.at(path);
  let type: GraphQLOutputType | undefined = schema.getQueryType() ?? undefined;
  const unwrap = (value: GraphQLOutputType) => isNonNullType(value) ? value.ofType : value;
  for (const field of chain) {
    if (!isObjectType(type)) throw new Error("Collection path must traverse concrete GraphQL object types.");
    const definition = type.getFields()[field.node.name.value];
    if (!definition) throw new Error("The collection path must name a field in the GraphQL schema.");
    type = unwrap(definition.type);
  }
  if (!type || list !== isListType(type)) throw new Error("The selected collection must be a list and its detail a single item.");
  const item = isListType(type) ? unwrap(type.ofType) : type;
  if (!isObjectType(item)) throw new Error("Generated collection items require a concrete GraphQL object type.");
  function sample(value: GraphQLOutputType, field: Field, index: number, prefix: string): Json {
    if (isNonNullType(value)) return sample(value.ofType, field, index, prefix);
    if (isListType(value)) return [sample(value.ofType, field, index, prefix)];
    if (isObjectType(value)) return Object.fromEntries(field.children.map(child => {
      const name = child.node.name.value;
      const content = name === "__typename" ? value.name :
        sample(value.getFields()[name].type, child, index, prefix + "-" + name);
      return [child.key, content];
    }));
    if (isEnumType(value)) return value.getValues()[0].name;
    switch (value.name) {
      case "ID": return prefix;
      case "String": return field.node.name.value === "id" ? prefix : "예시 " + index + " · Sample " + index;
      case "Int": case "Float": return index;
      case "Boolean": return true;
      default: throw new Error("Unsupported GraphQL scalar or abstract type. Supply populated.item or populated.json.");
    }
  }
  return { schema, itemType: item.name,
    generate: (index: number) => sample(item, chain[chain.length - 1], index, "storyboard-" + index) };
}
