import { readFileSync, realpathSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { getOperationAST, parse } from "graphql";
import { matchRoutes } from "react-router";
import ts from "typescript";
import { frameReady } from "./exploration-stats.js";
import { responseOutcome } from "./graphql-reads.js";
import { materializeHttpRead } from "./http-read.js";
import { privateAddress } from "./observation.js";
import { documentUrl, routeLocation } from "./router-location.js";
import type { AnalysisRun, NetworkSettings } from "./result.js";

type State = AnalysisRun["screens"][number]["instances"][number]["states"][number];
type Row = Record<string, unknown>;
type Read = { endpoint: string; operation?: string; detail?: boolean };
type RecordEvidence = { values: Record<string, string>; labels: string[]; read: Read };
export type TargetEntry = {
  path: string; reason: string; url?: string; needsGuest?: boolean;
  // 검증 중인 서버 안에서만 사용한다. 응답 원문이나 후보 값을 진단에 넣지 않는다.
  proof?: (Read & { labels: string[] })[];
};

const sensitive = /auth|token|secret|passw|session|cookie|email|api.?key|invite|credential/i;
const object = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const frames = (run: AnalysisRun) => run.screens.flatMap(s => s.instances.flatMap(i => i.states)).filter(frameReady);

/** 실제 렌더되지 않은 기능 지원 조건이 이동 호출을 감싸는지 원래 JSX 위치에서 대조한다. */
function capability(run: AnalysisRun, path: string, project: string) {
  const root = realpathSync(project);
  const mounted = new Set(frames(run).flatMap(s => s.renderedComponents?.nodes.map(n =>
    n.site && JSON.stringify([n.site.file, n.site.line, n.site.column])) ?? []));
  const files = new Map<string, ts.SourceFile>();
  for (const component of run.componentGraph?.components ?? []) for (const call of component.calls) {
    const guard = call.guards.join(" && ").match(/\b(?:[\w$]+\.)*(?:supported|isSupported|isNative\w*|hasPermission)\b/i)?.[0];
    const {file, line, column} = call.source;
    if (!guard || mounted.has(JSON.stringify([file,line,column])) || !/\.[jt]sx$/.test(file)) continue;
    let source = files.get(file);
    if (!source) {
      try {
        const full = realpathSync(resolve(root, file));
        if (relative(root, full) !== file || file.split("/").some(part => part.startsWith(".") || part === "node_modules")) continue;
        const stat = statSync(full);
        if (!stat.isFile() || stat.size > 2_000_000) continue;
        source = ts.createSourceFile(file, readFileSync(full,"utf8"), ts.ScriptTarget.Latest);
        files.set(file, source);
      } catch { continue; }
    }
    function link(node: ts.Node): boolean {
      if (ts.isCallExpression(node) && /^(?:navigate|push|replace)$/.test(node.expression.getText(source).split(".").at(-1)!)) {
        const arg = node.arguments[0];
        if (arg && (ts.isStringLiteralLike(arg) && arg.text.split("?")[0] === path ||
          ts.isTemplateExpression(arg) && arg.head.text.split("?")[0] === path)) return true;
      }
      return !!ts.forEachChild(node, link);
    }
    function matches(node: ts.Node): boolean {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const p = source!.getLineAndCharacterOfPosition(node.getStart(source));
        if (p.line + 1 === line && p.character + 1 === column && link(node.attributes)) return true;
      }
      return !!ts.forEachChild(node, matches);
    }
    if (matches(source)) return guard;
  }
}

/** 경로 세그먼트로 쓸 수 있는 값만 허용한다. 날짜는 정규화로 바뀌지 않는 실제 날짜여야 한다. */
function segment(key: string, value: unknown) {
  if (typeof value !== "string" && !Number.isSafeInteger(value)) return;
  const text = String(value);
  if (sensitive.test(key) || !/^[\p{L}\d_-]{1,96}$/u.test(text)) return;
  if (/date$/i.test(key) && (!/^\d{4}-\d\d-\d\d$/.test(text) ||
    !Number.isFinite(Date.parse(text)) || new Date(text).toISOString().slice(0,10) !== text)) return;
  return text;
}

/** 날짜 행 자체에 이름이 없으면 같은 행의 일정·품목 표시명만 확인한다. */
function markers(value: unknown, depth: number): string[] {
  if (depth < 0) return [];
  if (Array.isArray(value)) return value.flatMap(item=>markers(item,depth));
  if (!object(value)) return [];
  const labels = [value.name,value.title,value.label].filter((s):s is string => typeof s === "string" && !!s.trim());
  return labels.length ? labels : Object.entries(value).flatMap(([key,child]) =>
    sensitive.test(key) ? [] : markers(child,depth-1));
}

/** 한 목록 행에서 부모 조건을 자식으로만 전파한다. 다른 행의 날짜와 아이디를 조합하지 않는다. */
function records(path: string, keys: string[], network: NetworkSettings, base: URL) {
  const rows: RecordEvidence[] = [];
  const parts = path.split("/");
  const prefix = parts[parts.indexOf(":" + keys.at(-1)) - 1];
  for (const rule of [...network.mocks, ...network.graphqlMocks]) {
    const url = URL.parse(rule.url,base);
    if (!url || url.origin !== base.origin || rule.hold || privateAddress(url)) continue;
    const graphql = "operationName" in rule;
    if (responseOutcome(rule.status,graphql,rule.json) !== "ok") continue;
    if (graphql) {
      try {
        if (getOperationAST(parse(rule.document),rule.operationName)?.operation !== "query") continue;
      } catch { continue; }
    }
    const read = {endpoint:url.pathname, operation:graphql ? rule.operationName : rule.operation};
    function walk(value: unknown, resource: string, parent: Record<string,string>, depth: number) {
      if (depth > 12) return;
      if (Array.isArray(value)) {
        for (const item of value) walk(item, resource, parent, depth+1);
        return;
      }
      if (!object(value)) return;
      const values = {...parent};
      for (const key of keys) {
        const entity = (key === "id" ? prefix : key.replace(/Id$/, "")).toLowerCase().replace(/s$/, "");
        const resourceId = /Id$|^id$/.test(key) && entity && resource.toLowerCase().replace(/s$/, "").endsWith(entity);
        const raw = Object.hasOwn(value,key) ? value[key] : resourceId ? value.id : undefined;
        if (raw === undefined) continue;
        const validated = segment(key,raw);
        if (!validated || (values[key] && values[key] !== validated)) return;
        values[key] = validated;
      }
      if (keys.every(key => Object.hasOwn(values,key))) {
        const labels = markers(value,keys.some(k=>/date$/i.test(k)) ? 2 : 0);
        if (labels.length) {
          const last = keys.at(-1)!;
          const id = values[last];
          const bound = graphql ? rule.variables?.[last] ?? rule.variables?.id : undefined;
          if (bound !== undefined && String(bound) !== id) return;
          rows.push({values, labels, read: {...read, detail: graphql ? bound !== undefined : read.endpoint.endsWith("/" + id)}});
        }
        return;
      }
      for (const [k,v] of Object.entries(value)) {
        if (!sensitive.test(k)) walk(v, /^(data|nodes|edges|node|results)$/.test(k) ? resource : k, values, depth+1);
      }
    }
    const endpoint = url.pathname.split("/").filter(Boolean);
    const detail = !graphql && object(rule.json) && rule.json.id != null && String(rule.json.id) === endpoint.at(-1);
    walk(rule.json,endpoint.at(detail ? -2 : -1) ?? "",{},0);
  }
  // 진단 정보는 쿼리 값과 GraphQL 변수를 보존하지 않는다. 같은 조회에서 동일 표시명이
  // 서로 다른 매개변수에 대응하면 어느 행이 렌더됐는지 구분할 수 없다.
  const owner = new Map<string,string>();
  const marker = (r: RecordEvidence, label: string) => JSON.stringify([r.read.endpoint, r.read.operation, label]);
  for (const row of rows) {
    const identity = JSON.stringify(keys.map(k=>row.values[k]));
    for (const label of row.labels) {
      const key = marker(row,label);
      owner.set(key,!owner.has(key) || owner.get(key) === identity ? identity : "");
    }
  }
  for (const row of rows) row.labels = row.labels.filter(label=>owner.get(marker(row,label)));
  return rows;
}

/** 해시 라우터의 경로와 별개로 문서의 위치와 쿼리도 같은 실행에 속해야 한다. */
function sameApp(base: URL, destination: URL, hash: boolean) {
  return destination.origin === base.origin && !privateAddress(destination) &&
    (!hash || destination.pathname === base.pathname && destination.search === base.search && destination.hash.startsWith("#/"));
}

/** 등록 경로의 실제 링크와 로컬 조회 데이터를 대조해 선택 실행 주소를 만든다. */
export function resolveEntry(run: AnalysisRun, path: string, network: NetworkSettings, projectPath?: string): TargetEntry {
  const inventory = run.routeInventory;
  const base = new URL(run.startUrl);
  const deny = (reason: string) => ({path,reason});
  if (!inventory?.paths.includes(path) || !/^\/(?![\/\\])/.test(path) || /[?#*\\]/.test(path) || privateAddress(base))
    return deny("소스에 등록된 안전한 화면 경로가 필요합니다.");
  const routes = inventory.paths.map(path => ({path}));
  const keys = path.split("/").filter(p=>p.startsWith(":")).map(p=>p.slice(1));
  const matches = (url: URL) => sameApp(base,url,inventory.hash) &&
    matchRoutes(routes,routeLocation(url,inventory).pathname)?.[0]?.route.path === path;
  const links = frames(run).flatMap(s=>s.elements?.flatMap(e=>{
    const link = e.href && URL.parse(e.href, s.url);
    return link && matches(link) ? [link] : [];
  }) ?? []);
  if (!links.length && projectPath) {
    let guard: string | undefined;
    try { guard = capability(run,path,projectPath); }
    catch { return deny("실행에 사용한 소스 폴더를 확인하세요."); }
    if (guard) return deny("기능 지원 조건을 확인해야 합니다 · " + guard);
  }
  const address = (route: string) => {
    const url = new URL(base);
    if (inventory.hash) url.hash = route;
    else { url.pathname = route; url.search = ""; url.hash = ""; }
    return url;
  };
  if (!keys.length) {
    const url = links[0] ?? address(path);
    if (!matches(url)) return deny("등록 경로와 일치하는 주소가 없습니다.");
    const needsGuest = run.session === "storage-state" && /\/(?:log-?in|sign-?in)\/?$/i.test(path);
    return {path,url:url.href,needsGuest,reason:needsGuest ? "로그아웃된 별도 테스트 세션이 필요합니다." :
      links.length ? "실제 링크의 쿼리와 화면 주소를 사용합니다." : "소스 경로로 진입 후 화면 준비 상태를 확인합니다."};
  }
  return dynamicEntry(run, path, network, links);
}

/** 선택 진입과 하위 흐름 모두 동일한 주소·실데이터 대조 기준을 사용한다. */
function dynamicEntry(run: AnalysisRun, path: string, network: NetworkSettings, links: URL[], actual?: URL): TargetEntry {
  const base = new URL(run.startUrl);
  const inventory = run.routeInventory!;
  const routes = inventory.paths.map(path=>({path}));
  const keys = path.split("/").filter(p=>p.startsWith(":")).map(p=>p.slice(1));
  const deny = (reason: string) => ({path,reason});
  const evidence = records(path,keys,network,base);
  const candidates = evidence.flatMap(record => {
    const concrete = materializeHttpRead(path,record.values);
    if (!concrete) return [];
    const link = links.find(l => routeLocation(l,inventory).pathname === concrete);
    const url = link ?? (inventory.hash ? new URL("#"+concrete,base) : new URL(concrete,base));
    if (actual && url.href !== actual.href) return [];
    if (!sameApp(base,url,inventory.hash)) return [];
    return matchRoutes(routes,routeLocation(url,inventory).pathname)?.[0]?.route.path === path ? [{url,record,link}] : [];
  }).sort((a,b)=>Number(!!b.link)-Number(!!a.link));
  const choice = candidates[0];
  if (!choice) return deny(keys.join(" · ") + " 값이 같은 항목에 연결된 실제 목록과 상세 조회용 테스트 데이터가 필요합니다.");
  const reads = candidates.filter(item=>item.url.href===choice.url.href).map(item=>({...item.record.read,labels:item.record.labels}));
  // 부모 화면의 실제 관계를 확인한 뒤, 상세 화면이 별도 단건 조회를 쓰는 경우만 추가한다.
  const last = keys.at(-1)!;
  if (keys.length > 1 && /Id$|^id$/.test(last)) {
    for (const item of records(path,[last],network,base)) {
      if (item.read.detail && item.values[last] === choice.record.values[last] &&
        item.labels.some(label=>choice.record.labels.includes(label))) reads.push({...item.read, labels:item.labels.filter(label=>choice.record.labels.includes(label))});
    }
  }
  const bound = reads.filter(r=>r.detail);
  const proof = (bound.length ? bound : reads).filter(r=>r.labels.length);
  if (!proof.length) return deny("같은 이름의 데이터가 여러 주소에 있습니다. 구분 가능한 테스트 항목이 필요합니다.");
  return {path,url:choice.url.href,proof,
    reason:keys.join(" · ") + (choice.link ? " 목록과 화면 링크의 쿼리를 확인했습니다." : " 모의 조회 데이터로 진입 조건을 구성했습니다.")};
}

/** 주소 이동만으로 성공 처리하지 않는다. 첫 프레임과 필수 조회, 해당 행의 표시 근거를 확인한다. */
export function explainEntry(entry: TargetEntry, candidate: AnalysisRun): string | undefined {
  if (!entry.url) return entry.reason;
  if (entry.needsGuest && candidate.session !== "guest") return "비로그인 세션이 필요합니다.";
  const initial = candidate.screens[0]?.instances[0];
  return rejection(entry,candidate,initial?.states.find(s=>s.id===initial.initialStateId));
}

function rejection(entry: TargetEntry, candidate: AnalysisRun, state?: State) {
  if (!entry.url) return entry.reason;
  if (!state || !frameReady(state) || state.readiness?.status !== "ready") return "화면이 준비되지 않았거나 접근 권한이 없습니다.";
  const expected = documentUrl(new URL(entry.url),candidate.routeInventory);
  const actual = documentUrl(new URL(state.url),candidate.routeInventory);
  if (privateAddress(actual) || expected.href !== actual.href) return "요청한 화면과 실제 도착 주소 또는 쿼리가 다릅니다.";
  const responses = state.network?.responses ?? [];
  if (state.network?.blocked.some(r=>r.read) || responses.some(r=>r.outcome!=="ok")) return "화면 데이터 조회가 차단됐거나 실패했습니다.";
  if (!entry.proof) return;
  const observed = entry.proof.filter(read=>responses.some(r=>r.source!=="test-api" && r.collection!=="empty" &&
    r.outcome==="ok" && r.status>=200 && r.status<300 && URL.parse(r.url)?.origin===actual.origin &&
    read.operation===r.operation && read.endpoint===URL.parse(r.url)?.pathname));
  if (!observed.length || state.dataVariant==="empty") return "해당 항목의 조회 결과를 확인할 수 없습니다.";
  const text = [state.heading, ...state.elements?.map(e=>e.name) ?? []].filter((s):s is string=>!!s);
  if (!observed.some(proof=>proof.labels.some(label=>text.includes(label)))) return "조회한 항목과 화면에 표시된 이름이 일치하지 않습니다.";
}

export function validEntry(entry: TargetEntry, candidate: AnalysisRun) {
  return !explainEntry(entry,candidate);
}

/** 기존의 준비된 동일 상태는 보존하고 새로 진입한 동적 목적지에 한해 실제 주소의 조회를 검증한다. */
export function explainDynamicEntries(run: AnalysisRun, candidate: AnalysisRun, network: NetworkSettings): string | undefined {
  const inventory = run.routeInventory;
  if (!inventory?.paths.some(path=>path.includes(":"))) return;
  const routes = inventory.paths.map(path=>({path}));
  const key = (s: State) => JSON.stringify([s.url,s.fingerprint]);
  const existing = new Set(frames(run).filter(s=>s.fingerprint).map(key));
  for (const screen of candidate.screens) for (const instance of screen.instances) for (const state of instance.states) {
    if (state.fingerprint && existing.has(key(state))) continue;
    const url = new URL(state.url);
    const path = matchRoutes(routes,routeLocation(url,inventory).pathname)?.[0]?.route.path;
    if (!path?.includes(":")) continue;
    const reason = rejection(dynamicEntry(run,path,network,[url],url),candidate,state);
    if (reason) return path + " · " + reason;
  }
}
