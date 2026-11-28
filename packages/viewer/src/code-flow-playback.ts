import type { CodeRelation } from "@app-storyboard/core/structure";
import type { CodeGraph, FlowFocus } from "./code-flow-diagram.js";

export type FlowStep = {
  nodes: string[];
  edges: CodeRelation[];
  kind: "entry" | "action" | "dependency" | "parallel" | "condition" | "cycle";
};

type PlaybackRoute = { id: string; name: string; entry: string; action: boolean };

const isActionGate = (graph: CodeGraph, { kind, from, to, label }: CodeRelation) => kind === "handles" &&
  graph.nodes.get(to)?.kind === "event" && (label === "Available action" ||
    graph.nodes.get(from)?.kind === "component" || graph.nodes.get(from)?.kind === "screen");

/** Startup traversal stops at event boundaries. Each available action can be explored from its own trigger. */
export function playbackRoutes(graph: CodeGraph, relations: readonly CodeRelation[], view: FlowFocus, focused: boolean): PlaybackRoute[] {
  if (focused) return [{ id: graph.root, name: graph.nodes.get(graph.root)?.name ?? "Selected element", entry: graph.root, action: true }];
  const events = relations.filter((edge) => isActionGate(graph, edge));
  const actions: PlaybackRoute[] = [...new Set(events.map(({ to }) => to))].map((id) => ({
    id, name: graph.nodes.get(id)!.name, entry: id, action: true,
  }));
  const entry = { id: graph.root, name: "Screen entry", entry: graph.root, action: false };
  if (view === "Interactions") return actions;
  return view === "Overview" ? [entry, ...actions] : [entry];
}

/** Groups cycles before ordering dependency layers. Siblings have no asserted timing or branch outcome. */
export function playbackSteps(graph: CodeGraph, relations: readonly CodeRelation[], route?: PlaybackRoute): FlowStep[] {
  if (!route) return [];
  const outgoing = new Map<string, CodeRelation[]>();
  for (const edge of relations) {
    const selectedElementAction = route.action && route.entry === graph.root && edge.from === route.entry;
    if (!selectedElementAction && edge.to !== route.entry && isActionGate(graph, edge)) continue;
    const edges = outgoing.get(edge.from) ?? [];
    edges.push(edge);
    outgoing.set(edge.from, edges);
  }
  const discovered = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const open = new Set<string>();
  const group = new Map<string, number>();
  const components: string[][] = [];
  function visit(node: string) {
    const index = discovered.size;
    discovered.set(node, index);
    low.set(node, index);
    stack.push(node);
    open.add(node);
    for (const { to } of outgoing.get(node) ?? []) {
      if (!discovered.has(to)) {
        visit(to);
        low.set(node, Math.min(low.get(node)!, low.get(to)!));
      } else if (open.has(to)) low.set(node, Math.min(low.get(node)!, discovered.get(to)!));
    }
    if (low.get(node) !== index) return;
    const members: string[] = [];
    do {
      const id = stack.pop()!;
      open.delete(id);
      group.set(id, components.length);
      members.push(id);
    } while (members.at(-1) !== node);
    components.push(members.reverse());
  }
  visit(route.entry);

  const pending = components.map(() => new Set<number>());
  const incoming = components.map(() => [] as CodeRelation[]);
  for (const from of discovered.keys()) {
    for (const edge of outgoing.get(from) ?? []) {
      const parent = group.get(edge.from)!;
      const child = group.get(edge.to)!;
      if (parent !== child) pending[child].add(parent);
      incoming[child].push(edge);
    }
  }
  const remaining = new Set(components.map((_, index) => index));
  const steps: FlowStep[] = [];
  while (remaining.size) {
    const layer = [...remaining].filter((index) => !pending[index].size);
    const nodes = layer.flatMap((index) => components[index]);
    const edges = layer.flatMap((index) => incoming[index]);
    const kind = layer.some((index) => components[index].length > 1) || edges.some(({ from, to }) => from === to) ? "cycle" :
      !steps.length ? route.action ? "action" : "entry" :
        edges.some(({ kind }) => kind === "guards") || nodes.some((id) => graph.nodes.get(id)?.kind === "condition") ? "condition" :
          nodes.length > 1 ? "parallel" : "dependency";
    steps.push({ nodes, edges, kind });
    for (const index of layer) {
      remaining.delete(index);
      for (const parents of pending) parents.delete(index);
    }
  }
  return steps;
}
