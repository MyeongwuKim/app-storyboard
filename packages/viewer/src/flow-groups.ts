import { documentUrl, routeLocation } from "@app-storyboard/core/router-location";
import type { AnalysisRun } from "@app-storyboard/core/result";
import type { BoardCandidate, BoardFrame, BoardTransition } from "./flow-graph.js";

export type Group = {
  id: string;
  title: string;
  root?: string;
  kind: "root" | "shared" | "external" | "unclassified";
  ids: string[];
};

type Reference = { id: string; url?: string; label: string; aliases?: string[] };
type Evidence = Pick<BoardTransition, "from" | "to" | "primary">;

function address(value: string) {
  return documentUrl(new URL(value)).href;
}

/** 시작 URL을 탭 대신 저장한 실행만 보정한다. 필터 쿼리가 다르면 경로가 유일한 경우에만 같은 탭으로 본다. */
export function navigationRoots(run: AnalysisRun) {
  const declared = run.navigation?.roots ?? [];
  const starts = new Map(run.startUrls?.map(url => [address(url), url]));
  // 추가로 검증한 상세 주소는 재생 앵커일 뿐, 기존 탐색 탭을 대체하지 않는다.
  if (!declared.length || new Set(declared.map(r => address(r.url))).size !== declared.length ||
      !declared.every(({ url, label }) => starts.has(address(url)) && label === routeLocation(new URL(url)).pathname))
    return { entries: declared, restoredTabs: false, routeSections: false };

  const roots = new Map(declared.map(({url}) => [address(url),url]));
  const paths = new Map<string, string | null>();
  for (const { url } of declared) {
    const key = routeLocation(new URL(url)).pathname;
    paths.set(key, paths.has(key) ? null : url);
  }
  const origin = new URL(run.startUrl).origin;
  const matched = new Map<string, string>();
  const headings = new Map<string, string>();
  for (const screen of run.screens) for (const instance of screen.instances) {
    const frame = instance.states.find(state => state.id === instance.initialStateId);
    if (frame?.heading) for (const url of [frame.url, ...(instance.observedUrls ?? [])]) headings.set(address(url), frame.heading);
    for (const { navigation, href, name } of frame?.elements ?? []) {
      if (navigation !== "primary" || !href) continue;
      const link = URL.parse(href);
      if (!link || link.origin !== origin) continue;
      const url = roots.get(address(href)) ?? paths.get(routeLocation(link).pathname);
      if (url && !matched.has(url)) matched.set(url, name || routeLocation(link).pathname);
    }
  }
  if (matched.size < 2) {
    if (!run.routeInventory?.paths.length) return { entries: declared, restoredTabs: false, routeSections: false };
    // 경로 목록으로 시작한 실행은 실제 탭이 없을 수 있다. 이름이 명시된 탭과 쿼리별 진입점은 합치지 않는다.
    const parents = [...paths].flatMap(([path, url]) => path !== "/" && url && !routeLocation(new URL(url)).search ?
      [path.replace(/\/+$/, "") + "/"] : []);
    const entries = declared.filter(({ label, url }) => !paths.get(label) || routeLocation(new URL(url)).search ||
      !parents.some(prefix => label.startsWith(prefix) && prefix !== label))
      .map(({ url, label }) => ({ url, label: headings.get(address(url)) || label }));
    return { entries, restoredTabs: false, routeSections: true };
  }
  const entries = [...matched].map(([url, label]) => ({ url, label }));
  const start = starts.get(address(run.startUrl));
  entries.sort((a, b) => Number(b.url === start) - Number(a.url === start));
  return { entries, restoredTabs: true, routeSections: false };
}

function linksBySource(evidence: Evidence[]) {
  const links = new Map<string, string[]>();
  for (const { from, to, primary } of evidence) {
    if (primary) continue;
    const targets = links.get(from) ?? [];
    targets.push(to);
    links.set(from, targets);
  }
  return links;
}

/** 실제 탐색과 화면 상태 관계로 탭을 정한 뒤, 소스의 상위 화면으로 아직 분류되지 않은 항목을 배치한다. */
export function groupFlows(run: AnalysisRun, frames: BoardFrame[], candidates: BoardCandidate[], evidence: Evidence[], sourceParents: Evidence[],
  declared = navigationRoots(run).entries): Group[] {
  const items: Reference[] = [
    ...frames.map(({ id, title, state, aliases }) => ({ id, label: title, url: state.url, aliases })),
    ...candidates,
  ];
  const byUrl = new Map<string, Reference>();
  for (const item of items) {
    for (const url of [item.url, ...(item.aliases ?? [])]) {
      if (!url) continue;
      const key = address(url);
      if (!byUrl.has(key)) byUrl.set(key, item);
    }
  }
  const externalUrls = new Set((run.navigation?.externalEntries ?? []).map(address));
  const roots = new Map<string, Group>();
  const entries = declared.length ? declared : (run.startUrls ?? [run.startUrl])
    .filter((url) => !externalUrls.has(address(url))).map((url) => ({ url, label: undefined }));
  for (const entry of entries) {
    const item = byUrl.get(address(entry.url));
    if (item && !roots.has(item.id)) roots.set(item.id, { id: "root:" + item.id, root: item.id, title: entry.label ?? item.label, kind: "root", ids: [] });
  }
  const outgoing = linksBySource(evidence);

  function reachable(start: string, links = outgoing, canEnter = (_id: string) => true) {
    const found = new Set([start]);
    const queue = [start];
    for (const source of queue) {
      for (const target of links.get(source) ?? []) {
        if (roots.has(target) || found.has(target) || !canEnter(target)) continue;
        found.add(target);
        queue.push(target);
      }
    }
    return found;
  }

  const owners = new Map<string, Group[]>();
  for (const [root, group] of roots) {
    for (const member of reachable(root)) owners.set(member, [...(owners.get(member) ?? []), group]);
  }
  const externalIds = new Set<string>();
  for (const url of externalUrls) {
    const entry = byUrl.get(url);
    if (entry && !owners.has(entry.id)) reachable(entry.id).forEach((id) => externalIds.add(id));
  }

  const suggestedOwners = new Map<string, Group[]>();
  if (sourceParents.length) {
    const suggestedLinks = linksBySource([...evidence, ...sourceParents]);
    for (const [root, group] of roots) {
      const canEnter = (id: string) => !externalIds.has(id) && (!owners.has(id) || owners.get(id)!.includes(group));
      for (const member of reachable(root, suggestedLinks, canEnter)) {
        if (!owners.has(member)) suggestedOwners.set(member, [...(suggestedOwners.get(member) ?? []), group]);
      }
    }
  }

  const shared: Group = { id: "shared", title: "Shared/Common", kind: "shared", ids: [] };
  const external: Group = { id: "external", title: "External", kind: "external", ids: [] };
  const unknown: Group = { id: "unknown", title: "Unclassified", kind: "unclassified", ids: [] };
  // 클릭이나 소스 근거가 없는 하위 URL은 가장 구체적인 탭에만 포함하고 전환은 생성하지 않는다.
  const paths = entries.flatMap(({ url }) => {
    const item = byUrl.get(address(url));
    const group = item && roots.get(item.id);
    const path = routeLocation(new URL(url)).pathname.replace(/\/+$/, "");
    return group && path ? [{ path, group }] : [];
  }).sort((a, b) => b.path.length - a.path.length);
  for (const { id, url } of items) {
    const membership = owners.get(id) ?? suggestedOwners.get(id);
    const path = url && routeLocation(new URL(url)).pathname;
    const group = membership?.length === 1 ? membership[0] : membership?.length ? shared : externalIds.has(id) ? external :
      paths.find(entry => path?.startsWith(entry.path + "/"))?.group ?? unknown;
    group.ids.push(id);
  }
  return [...roots.values(), shared, external, unknown].filter(({ ids }) => ids.length);
}
