// 표본은 화면 이름과 경로 등 의미 키의 튜플로 고정한다. 실행마다 바뀔 수 있는 내부 ID는 매칭에 쓰지 않는다.
type Row = string[];
type Sample = { expected: Row[]; scope?: Row[] };
const rows = (x: Row[]) =>
  Array.isArray(x) && x.every((r) => Array.isArray(r) && r.length && r.every((c) => typeof c === "string"));

export function score(actual: Row[], sample: Sample) {
  if (!sample || !rows(sample.expected) || (sample.scope !== undefined && !rows(sample.scope)))
    throw Error("Expected tuple arrays for expected and scope");
  const scope = sample.scope;
  const included = (r: Row) => !scope || scope.some((prefix) => prefix.every((x, i) => r[i] === x));
  const pending = new Map(sample.expected.map((r) => [JSON.stringify(r), r]));
  if (pending.size !== sample.expected.length || !sample.expected.every(included))
    throw Error("Duplicate or out-of-scope truth");
  const extra: Row[] = [],
    matched: Row[] = [];
  let outside = 0;
  for (const row of actual) {
    if (!included(row)) outside++;
    else (pending.delete(JSON.stringify(row)) ? matched : extra).push(row);
  }
  const tp = matched.length,
    fp = extra.length,
    fn = pending.size;
  const ratio = (n: number, d: number) => (d ? n / d : null);
  return {
    tp,
    fp,
    fn,
    outside,
    matched,
    extra,
    missing: [...pending.values()],
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    f1: ratio(2 * tp, 2 * tp + fp + fn),
  };
}

type Run = { sourceHashes?: Record<string, string>; key: string; losses: Record<string, number>; version: string };
// 각 지표별로 손실이 증가했는지 확인한다. 새로 측정되거나 사라진 지표를 개선으로 세지 않는다.
export function compare(before: Run, after: Run) {
  if (before.sourceHashes || after.sourceHashes) {
    const shared = Object.keys(before.sourceHashes ?? {}).filter((k) =>
      Object.hasOwn(after.sourceHashes ?? {}, k),
    );
    if (!shared.length || shared.some((k) => before.sourceHashes![k] !== after.sourceHashes![k]))
      return { status: "incomparable", changes: [] };
  }
  if (!before.key || before.key !== after.key) return { status: "incomparable", changes: [] };
  const changes = [...new Set([...Object.keys(before.losses), ...Object.keys(after.losses)])].map((name) => {
    const fallback = name.startsWith("tuple/") ? 0 : undefined;
    const a = before.losses[name] ?? fallback,
      b = after.losses[name] ?? fallback;
    return {
      name,
      before: a,
      after: b,
      status:
        !Number.isFinite(a) || !Number.isFinite(b)
          ? "unverified"
          : b! > a!
            ? "regression"
            : b! < a!
              ? "improved"
              : "stable",
    };
  });
  return {
    status:
      ["regression", "unverified", "improved", "stable"].find((s) => changes.some((c) => c.status === s)) ??
      "unverified",
    changes,
  };
}

type Entity = { id: string; sourceRefs: string[] };
type Board = {
  project: {
    width: number;
    height: number;
    devices?: {
      default: string;
      type: string;
      supported: string[];
      viewports: Record<string, { width: number; height: number }>;
    };
  };
  routes: (Entity & { path: string })[];
  screens: (Entity & { routeRef: string; states: string[] })[];
  states: (Entity & { screenRef: string; name: string; rootRef?: string })[];
  components: (Entity & { name: string; children: string[]; props: string[] })[];
  elements: (Entity & {
    componentRef?: string;
    tag: string;
    props?: Record<string, string>;
    repeatRef?: string;
  })[];
  actions: (Entity & { label: string })[];
  transitions: (Entity & {
    from: string | string[];
    actionRef: string;
    status: string;
    to?: string;
    destinationRouteRef?: string;
  })[];
};
type Service = {
  groups: { name: string; screenRefs: string[] }[];
  journeys: { goal: string; transitionRefs: string[] }[];
};
const index = <T extends Entity>(entities: T[]) => new Map(entities.map((x) => [x.id, x]));

// 검증된 JSON에서 명시된 관계만 펼친다. 목적지 경로만 있는 이동은 상태 전환과 구분한다.
export function facts(b: Board, service?: Service) {
  const routes = index(b.routes),
    screens = index(b.screens),
    states = index(b.states);
  const components = index(b.components),
    actions = index(b.actions),
    transitions = index(b.transitions);
  const path = (screen: string) => routes.get(screens.get(screen)!.routeRef)!.path;
  const state = (id: string) => [path(states.get(id)!.screenRef), states.get(id)!.name];
  const component = (id: string) => components.get(id)!.name;
  const d = b.project.devices,
    frame = d?.viewports[d.default] ?? b.project;
  const rows: Record<string, Row[]> = {
    routes: b.routes.map((r) => [r.path]),
    screens: b.screens.map((s) => [path(s.id)]),
    states: b.states.map((s) => state(s.id)),
    components: b.components.map((c) => [c.name]),
    children: b.components.flatMap((c) => (c.children ?? []).map((child) => [c.name, component(child)])),
    props: b.components.flatMap((c) => (c.props ?? []).map((p) => [c.name, p])),
    bindings: [],
    passed: [],
    repeated: [],
    actions: [],
    paths: [],
    groups: [],
    journeys: [],
    links: [],
    viewport: [[String(frame.width), String(frame.height)]],
    device: d ? [[d.default]] : [],
    supported: d?.supported.map((x) => [x]) ?? [],
    type: d ? [[d.type]] : [],
  };
  for (const e of b.elements) {
    const key = e.componentRef ? component(e.componentRef) : "";
    if (e.componentRef) rows.bindings.push([key, e.tag]);
    if (e.repeatRef) rows.repeated.push([key, e.tag, e.repeatRef]);
    for (const p of Object.keys(e.props ?? {})) rows.passed.push([key, p]);
  }
  const groupByScreen = new Map<string, string[]>();
  for (const g of service?.groups ?? [])
    for (const id of g.screenRefs) {
      rows.groups.push([g.name, path(id)]);
      groupByScreen.set(id, [...(groupByScreen.get(id) ?? []), g.name]);
    }
  const unresolved: string[] = [];
  for (const t of b.transitions) {
    if (t.status === "unknown" || (!t.to && !t.destinationRouteRef)) {
      unresolved.push(t.id);
      continue;
    }
    for (const from of [t.from].flat()) {
      const trigger = [...state(from), actions.get(t.actionRef)!.label];
      if (t.to) {
        rows.actions.push([...trigger, ...state(t.to)]);
        for (const a of groupByScreen.get(states.get(from)!.screenRef) ?? [])
          for (const z of groupByScreen.get(states.get(t.to)!.screenRef) ?? [])
            if (a !== z) rows.links.push([a, trigger[2], z]);
      } else rows.paths.push([...trigger, routes.get(t.destinationRouteRef!)!.path]);
    }
  }
  for (const j of service?.journeys ?? []) {
    const steps = j.transitionRefs.map((id) => transitions.get(id)!);
    const end = steps.at(-1)!;
    for (const first of [steps[0].from].flat())
      rows.journeys.push([
        ...state(first),
        ...steps.map((t) => actions.get(t.actionRef)!.label),
        ...(end.to ? state(end.to) : [routes.get(end.destinationRouteRef!)!.path]),
      ]);
  }
  return { rows, unresolved };
}
