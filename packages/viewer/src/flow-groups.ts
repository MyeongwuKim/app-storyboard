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
  const url = new URL(value);
  url.hash = "";
  url.searchParams.sort();
  return url.href;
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
export function groupFlows(run: AnalysisRun, frames: BoardFrame[], candidates: BoardCandidate[], evidence: Evidence[], sourceParents: Evidence[]): Group[] {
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
  const declared = run.navigation?.roots ?? [];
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
  for (const { id } of items) {
    const membership = owners.get(id) ?? suggestedOwners.get(id);
    const group = membership?.length === 1 ? membership[0] : membership?.length ? shared : externalIds.has(id) ? external : unknown;
    group.ids.push(id);
  }
  return [...roots.values(), shared, external, unknown].filter(({ ids }) => ids.length);
}
