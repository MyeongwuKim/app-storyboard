import { Kind, stripIgnoredCharacters } from "graphql";
import { checkSelection, collectionSchema, sameSelection, sampleGenerator, selectedQuery, type Field } from "./collection-fields.js";
import type { collectionVariantsSchema, NetworkSettings } from "@app-storyboard/core/result";

type Comparison = ReturnType<typeof collectionVariantsSchema.parse>[number];
type Mock = NetworkSettings["graphqlMocks"][number];
type Json = Mock["json"];
type ObjectValue = Record<string, Json>;
type List = { path: string[]; parent: ObjectValue; rows: Json[] };

function object(value: Json | undefined): value is ObjectValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 등록된 성공 응답에 존재하는 배열만 사용한다. 여러 배열이 있으면 사용자가 지정한 경로를 따른다. */
function findList(json: Json, explicit?: string[]) {
  if (!object(json) || !object(json.data) || (json.errors !== undefined && (!Array.isArray(json.errors) || json.errors.length))) {
    throw new Error("Automatic collection examples require a successful GraphQL data response.");
  }
  const lists: List[] = [];
  function visit(parent: ObjectValue, path: string[]) {
    for (const [name, value] of Object.entries(parent)) {
      if (explicit && explicit[path.length] !== name) continue;
      const next = [...path, name];
      if (Array.isArray(value) && (!explicit || next.length === explicit.length)) lists.push({ path: next, parent, rows: value });
      if (object(value)) visit(value, next);
    }
  }
  visit(json.data, []);
  if (lists.length !== 1) throw new Error("Set collectionPath to a single array in the registered GraphQL response.");
  return lists[0];
}

/** 원본을 보존하고 같은 목록을 직접 집계하는 건수와 마지막 페이지 정보만 함께 바꾼다. */
function replaceList(source: Json, path: string[], items: Json[]) {
  const copy = structuredClone(source);
  const { parent, rows } = findList(copy, path);
  const unsupported = () => new Error("Supply both JSON responses for collections with dependent counts or pagination.");
  if (Object.keys(parent).some(field => /Count$/.test(field) && field !== "totalCount")) throw unsupported();
  for (const field of ["totalCount", "count"]) {
    if (!Object.hasOwn(parent, field)) continue;
    if (parent[field] !== rows.length || Object.values(parent).filter(Array.isArray).length !== 1) throw unsupported();
    parent[field] = items.length;
  }
  const pagination = object(parent.pageInfo) ? parent.pageInfo : parent;
  if (pagination.hasNextPage || pagination.hasPreviousPage || pagination.nextCursor || pagination.nextCursorDateKey) throw unsupported();
  if (!items.length) {
    for (const field of ["startCursor", "endCursor"]) if (Object.hasOwn(pagination, field)) pagination[field] = null;
  }
  parent[path[path.length - 1]] = structuredClone(items);
  return copy;
}

/** 합성 응답은 성공한 로컬 모의 조회의 범위 안에서만 교체한다. */
function localRead(rule: Mock, server: URL) {
  const url = URL.parse(rule.url, server);
  if (!url || !["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.hash) throw new Error("Automatic collections require a local GraphQL mock.");
  if (rule.status !== 200 || rule.hold) throw new Error("Automatic collections require a successful GraphQL mock.");
  return url.href;
}

/** 목록의 고유 ID와 등록된 상세 쿼리의 변수를 연결한다. 빈 상세 모의 응답은 명시적으로 제공된 스키마가 있을 때만 채운다. */
function detailReads(detail: NonNullable<Comparison["detail"]>, candidates: Mock[], server: URL, endpoint: string,
  rows: Json[], list: Field, samples?: ReturnType<typeof sampleGenerator>): Mock[] {
  const { operationName, variable, idField } = detail;
  const rules = candidates.filter(entry => entry.operationName === operationName);
  if (!rules.length || rules.some(entry => localRead(entry, server) !== endpoint ||
    stripIgnoredCharacters(entry.document) !== stripIgnoredCharacters(rules[0].document))) {
    throw new Error("Register the detail query as a local mock at the collection endpoint.");
  }
  const query = selectedQuery(rules[0]);
  const [root] = query.roots;
  const definition = query.query.variableDefinitions?.find(item => item.variable.name.value === variable);
  const type = definition?.type.kind === Kind.NON_NULL_TYPE ? definition.type.type : definition?.type;
  if (query.roots.length !== 1 || type?.kind !== Kind.NAMED_TYPE || !["ID", "String", "Int"].includes(type.name.value) ||
    !root.node.arguments?.some(arg => arg.value.kind === Kind.VARIABLE && arg.value.name.value === variable)) {
    throw new Error("The detail query must read one item by a declared ID variable.");
  }
  const cardId = list.children.find(field => field.key === idField);
  const detailId = root.children.find(field => field.node.name.value === cardId?.node.name.value);
  if (!cardId || !detailId) throw new Error("Select the same ID field in the collection and detail queries.");
  const details = samples && sampleGenerator(samples.schema, query, [root.key], false);
  if (details?.itemType !== samples?.itemType) throw new Error("Collection and detail must return the same GraphQL item type.");
  const ids = new Set<Json>();
  return rows.map((row, index) => {
    const id = object(row) && Object.hasOwn(row, idField) ? row[idField] : undefined;
    if (!((typeof id === "string" && id.trim() && type.name.value !== "Int") ||
      (typeof id === "number" && Number.isSafeInteger(id) && type.name.value !== "String")) || ids.has(id)) {
      throw new Error("Each collection item must have a unique ID matching the detail variable type.");
    }
    ids.add(id);
    const matches = rules.filter(rule => Object.hasOwn(rule.variables ?? {}, variable) ?
      rule.variables?.[variable] === id : details && rules.length === 1);
    if (matches.length !== 1) throw new Error("Each collection item needs exactly one matching detail mock.");
    const [rule] = matches;
    const json = structuredClone(rule.json);
    if (!object(json) || !object(json.data) || Object.keys(json.data).length !== 1 || !Object.hasOwn(json.data, root.key) ||
        json.errors !== undefined && (!Array.isArray(json.errors) || json.errors.length)) {
      throw new Error("The registered detail mock must have a successful GraphQL data response.");
    }
    if (json.data[root.key] === null && details) json.data[root.key] = details.generate(index + 1);
    const item = json.data[root.key];
    checkSelection(item, root);
    if (!object(item) || item[detailId.key] !== id || !sameSelection(row, list, item, root)) {
      throw new Error("Detail response does not match the selected collection item.");
    }
    return { ...rule, generated: true, variables: { ...rule.variables, [variable]: id }, json };
  });
}

/** 기존 수동 응답은 유지하고 누락된 상태만 등록된 읽기, 명시한 항목 또는 스키마로 채운다. */
export function collectionResponses(config: Comparison, rule: Mock, server: URL, mocks: Mock[] = []) {
  const { populated, empty } = config;
  if ([populated.json, populated.item, populated.generate].filter(value => value !== undefined).length > 1) {
    throw new Error("Choose populated.item, populated.json or populated.generate.");
  }
  if (!config.detail && populated.json !== undefined && empty.json !== undefined) {
    return { ...config, populated: { ...populated, json: populated.json }, empty: { ...empty, json: empty.json }, detailMocks: [] };
  }
  const endpoint = localRead(rule, server);
  const { path, rows } = findList(rule.json, config.collectionPath);
  const query = selectedQuery(rule);
  const [list] = query.at(path).slice(-1);
  const base = empty.json === undefined ? rule.json : empty.json;
  let samples: ReturnType<typeof sampleGenerator> | undefined;
  let populatedJson: Json;
  if (populated.generate) {
    if (rows.length) throw new Error("Use populated.generate only for an empty registered collection.");
    samples = sampleGenerator(collectionSchema(populated.generate.schema), query, path, true);
    const { generate } = samples;
    populatedJson = replaceList(base, path, Array.from({ length: populated.generate.count }, (_, i) => generate(i + 1)));
  } else if (populated.item !== undefined) populatedJson = replaceList(base, path, [populated.item]);
  else populatedJson = populated.json !== undefined ? populated.json : structuredClone(rule.json);
  const items = findList(populatedJson, path).rows;
  if (!items.length) throw new Error("An empty mock needs populated.item, populated.json or populated.generate for " + rule.operationName + ".");
  items.forEach(item => checkSelection(item, list));
  const emptyJson = empty.json !== undefined ? empty.json : rows.length ? replaceList(rule.json, path, []) : structuredClone(rule.json);
  if (findList(emptyJson, path).rows.length) throw new Error("The empty response must contain an empty collection.");
  const detailMocks = config.detail ? detailReads(config.detail, mocks, server, endpoint, items, list, samples) : [];
  return { ...config, collectionPath: path, populated: { ...populated, json: populatedJson }, empty: { ...empty, json: emptyJson }, detailMocks };
}
