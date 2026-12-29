import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { analysisTrace } from "@app-storyboard/core/capture";
import { saveCaptureScope } from "@app-storyboard/core/capture-session";
import { captureProgress, frameReady, interactionEvidence } from "@app-storyboard/core/exploration-stats";
import { privateAddress } from "@app-storyboard/core/observation";
import { analysisRunSchema, type AnalysisRun, type ObservedTransition } from "@app-storyboard/core/result";
import { documentUrl, routeLocation } from "@app-storyboard/core/router-location";

export type MergePoint = ObservedTransition["from"];
type Frame = AnalysisRun["screens"][number]["instances"][number]["states"][number];
type Event = NonNullable<NonNullable<AnalysisRun["exploration"]>["events"]>[number];
const point = (p: MergePoint) => JSON.stringify([p.screenId, p.instanceId, p.stateId]);
const action = (p: MergePoint, id?: string) => JSON.stringify([point(p), id]);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function allocate(ids: Set<string>, initial: string) {
  let id = initial;
  for (let i = 1; ids.has(id); i++) id = initial + "-" + i;
  ids.add(id);
  return id;
}

/** 캡처 폴더 외부의 파일이나 심볼릭 링크는 병합 결과에 복제하지 않는다. */
async function readLocal(dir: string, file: string) {
  const handle = await open(join(dir, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Expected a regular capture file.");
    return await handle.readFile();
  } finally { await handle.close(); }
}

async function load(dir: string) {
  if (!(await lstat(join(dir, "captures"))).isDirectory()) throw new Error("Invalid captures directory.");
  const scope = (await readLocal(dir, ".capture-scope")).toString();
  const run = analysisRunSchema.parse(JSON.parse((await readLocal(dir, "result.json")).toString()));
  return { scope, run };
}

function frames(run: AnalysisRun) {
  return run.screens.flatMap(s => s.instances.flatMap(i => i.states))
    .concat(run.discovery?.previews?.flatMap(p => p.frame ? [p.frame] : []) ?? []);
}

/** 동적 경로의 실제 값, 쿼리, DOM과 조작 목록이 모두 같은 상태에만 기존 좌표를 재사용한다. */
function appendFrames(base: AnalysisRun, delta: AnalysisRun, copy: (frame: Frame) => void) {
  const inventory = base.routeInventory;
  const address = (url: string) => documentUrl(new URL(url), inventory).href;
  const path = (url: string) => routeLocation(new URL(url), inventory).pathname;
  const origin = new URL(base.startUrl).origin;
  const entries = new Set((delta.startUrls ?? [delta.startUrl]).map(address));
  const starts = new Map((base.startUrls ?? [base.startUrl]).map(url => [address(url), url]));
  const points = new Map<string, { old: MergePoint; current: MergePoint }>();
  const screens = new Map<string, string>();
  const screenIds = new Set(base.screens.map(s => s.id));
  const instanceIds = new Set(base.screens.flatMap(s => s.instances.map(i => i.id)));
  const controls = (f: Frame) => f.elements?.map(e => [e.id, e.name, e.sourceSelector, e.href, e.source, e.handler]);
  function shell(raw: string) {
    const doc = new URL(raw);
    return routeLocation(doc, inventory) === doc ? undefined : doc.pathname;
  }
  for (const s of delta.screens) {
    let screen = base.screens.find(b => b.pathname === s.pathname && same(b.query, s.query) &&
      shell(b.instances[0].url) === shell(s.instances[0].url));
    for (const i of s.instances) {
      let instance = screen?.instances.find(b => path(b.url) === path(i.url) && same(b.params, i.params));
      for (const state of i.states) {
        if (!frameReady(state) || state.readiness?.status !== "ready") continue;
        if ([state.url, i.url].some(url => new URL(url).origin !== origin || privateAddress(new URL(url))))
          throw new Error("Capture has a sensitive address or a different origin.");
        // 요청만 하고 리디렉션된 주소나 모달의 URL을 독립 진입점으로 등록하지 않는다.
        const entry = address(state.url);
        if (state.id === i.initialStateId && entries.has(entry) && !starts.has(entry))
          starts.set(entry, state.url);
        if (!screen) {
          screen = { ...s, id: allocate(screenIds, s.id), instances: [] };
          base.screens.push(screen);
        }
        screens.set(s.id, screen.id);
        if (!instance) {
          instance = { ...i, id: allocate(instanceIds, i.id), initialStateId: state.id, states: [] };
          screen.instances.push(instance);
        }
        let frame = instance.states.find(f => frameReady(f) && address(f.url) === address(state.url) &&
          !!state.fingerprint && f.fingerprint === state.fingerprint && f.dataVariant === state.dataVariant &&
          f.overlay === state.overlay && f.heading === state.heading && same(controls(f), controls(state)));
        if (!frame) {
          frame = { ...state, id: allocate(new Set(instance.states.map(f => f.id)), state.id) };
          copy(frame);
          instance.states.push(frame);
        }
        const initial = instance.states.find(f => f.id === instance!.initialStateId);
        if (state.id === i.initialStateId && (!initial || !frameReady(initial)) && address(instance.url) === address(i.url))
          instance.initialStateId = frame.id;
        const old = { screenId: s.id, instanceId: i.id, stateId: state.id };
        const current = { screenId: screen.id, instanceId: instance.id, stateId: frame.id };
        if (points.has(point(old))) throw new Error("Duplicate input frame.");
        points.set(point(old), { old, current });
      }
    }
  }
  if (starts.size > (base.startUrls?.length ?? 1)) base.startUrls = [...starts.values()];
  return { screens, points, remap: (p: MergePoint) => points.get(point(p))?.current };
}

/** URL 방문과 실제 클릭을 분리하고, 시나리오와 자동 탐색이 같은 조작을 확인해도 간선은 하나만 추가한다. */
function appendActions(base: AnalysisRun, delta: AnalysisRun, remap: (p: MergePoint) => MergePoint | undefined) {
  const key = (t: ObservedTransition) => JSON.stringify([point(t.from), point(t.to),
    t.trigger === "direct-url" ? ["visit", t.href] : ["click", t.elementId, t.elementId ? undefined : t.label]]);
  const existing = new Set(base.transitions.map(key));
  const evidence = interactionEvidence(delta);
  const proven = new Set(evidence.clicks);
  const clicks = new Map<string, ObservedTransition>();
  for (const edge of delta.transitions) {
    const from = remap(edge.from), to = remap(edge.to);
    if (!from || !to || point(from) === point(to)) continue;
    const mapped = { ...edge, from, to };
    if (edge.trigger !== "direct-url") {
      if (!proven.has(edge) || !edge.elementId ||
          !evidence.states.get(point(edge.from))?.elements?.some(e => e.id === edge.elementId)) continue;
      clicks.set(key(mapped), mapped);
    }
    if (!existing.has(key(mapped))) {
      base.transitions.push(mapped);
      existing.add(key(mapped));
    }
  }
  const events = new Map<string, string>();
  base.exploration ??= delta.exploration && { ...delta.exploration, events: [] };
  if (!base.exploration) return events;
  const rows = base.exploration.events ??= [];
  const priorSkips = new Set(rows.filter(r => r.cause === "budget" && !r.outcome).map(r => r.id));
  const ids = new Set(rows.map(row => row.id));
  const byControl = new Map<string, Event[]>();
  function index(row: Event) {
    const k = action(row.from, row.elementId);
    const group = byControl.get(k) ?? [];
    group.push(row);
    byControl.set(k, group);
  }
  rows.forEach(index);
  const pending = (row: Event) => row.status !== "verified" && !row.outcome && row.status !== "unchanged";
  const eventProofs = new Set<string>();
  for (const row of evidence.rows) {
    const from = remap(row.from), to = row.to && remap(row.to);
    if (!from || row.unconfirmed || row.to && !to) continue;
    if (row.status === "verified" && (!to || !clicks.has(key({from, to, trigger:"element-click", elementId:row.elementId})))) continue;
    if (row.status === "verified") eventProofs.add(action(from, row.elementId));
    const group = byControl.get(action(from, row.elementId)) ?? [];
    const match = group.find(r => r.status === "verified" && to && r.to && point(r.to) === point(to)) ??
      group.find(r => pending(r) && r.name === row.name);
    if (match) {
      if (pending(match) && !pending(row)) {
        const updated: Event = { ...row, id: match.id, from, to, traversal: row.traversal ?? match.traversal };
        rows[rows.indexOf(match)] = updated;
        group[group.indexOf(match)] = updated;
      }
      events.set(row.id, match.id);
    } else if (!group.length || !pending(row)) {
      const duplicate = group.find(r => r.status === row.status && same(r.outcome, row.outcome) && same(r.to, to));
      const mapped = duplicate ?? { ...row, id: allocate(ids, row.id), from, to };
      if (!duplicate) { rows.push(mapped); index(mapped); }
      events.set(row.id, mapped.id);
    }
  }
  // 수동 기록과 시나리오에는 이벤트 행이 없을 수 있다. 저장된 클릭의 출발점과 요소가 유일해야 한다.
  for (const edge of clicks.values()) {
    if (eventProofs.has(action(edge.from, edge.elementId))) continue;
    const group = byControl.get(action(edge.from, edge.elementId)) ?? [];
    if (group.length !== 1 || !pending(group[0])) continue;
    const row = group[0];
    row.status = "verified";
    row.to = edge.to;
    delete row.reason;
    delete row.failureStage;
    delete row.cause;
    delete row.recheck;
  }
  const resolved = rows.filter(r => priorSkips.has(r.id) && !pending(r)).length;
  base.exploration.skippedActions = Math.max(0, base.exploration.skippedActions - resolved);
  return events;
}

/** 같은 실행 증거에 대한 잠정 판정은 실측 이후에만 교체하고 과거 추론으로 되돌리지 않는다. */
function updateJudgments<T extends {outcome: string}>(rows: T[], identity: (row: T) => string) {
  const known = new Map(rows.map((row, i) => [identity(row), i]));
  return (next: T) => {
    const key = identity(next);
    const index = known.get(key);
    if (index === undefined) {
      known.set(key, rows.length);
      rows.push(next);
    } else if (rows[index].outcome === "unverified" && next.outcome !== "unverified") {
      rows[index] = next;
    }
  };
}

/** 실행별로 달라지는 화면·이벤트 번호를 원본 그래프의 선언에 다시 연결한다. */
function appendReferences(base: AnalysisRun, delta: AnalysisRun, map: ReturnType<typeof appendFrames>, events: Map<string, string>) {
  const components = delta.componentGraph;
  if (components) {
    const graph = base.componentGraph ??= { components: [], roots: {}, truncated: false };
    const known = new Set(graph.components.map(c => c.id));
    graph.components.push(...components.components.filter(c => !known.has(c.id)));
    graph.truncated ||= components.truncated;
    for (const [from, to] of map.screens) {
      const roots = components.roots[from] ?? [];
      graph.roots[to] = [...new Set([...(graph.roots[to] ?? []), ...roots])];
      if (components.sourceTokens?.[from]) {
        const tokens = graph.sourceTokens ??= {};
        tokens[to] = [...new Set([...(tokens[to] ?? []), ...components.sourceTokens[from]])];
      }
    }
  }
  const goals = delta.goalGraph;
  if (goals) {
    const graph = base.goalGraph ??= { ...goals, observations: [], queries: [] };
    const declarations = new Map(graph.goals.map(g => [g.id, g]));
    const compatible = new Set(goals.goals.filter(g => same(g, declarations.get(g.id))).map(g => g.id));
    const observed = new Set(interactionEvidence(delta).rows.filter(row => row.status === "verified").map(row => row.id));
    const observe = updateJudgments(graph.observations, o => JSON.stringify([o.event, o.goal]));
    const compare = updateJudgments(graph.queries, q => JSON.stringify([q.first, q.second]));
    for (const obs of goals.observations) {
      const event = events.get(obs.event);
      if (!event || !compatible.has(obs.goal) || !obs.via.every(id => compatible.has(id))) continue;
      if (obs.outcome === "unverified" || observed.has(obs.event)) observe({ ...obs, event });
    }
    for (const query of goals.queries) {
      const first = events.get(query.first), second = events.get(query.second);
      if (!first || !second) continue;
      if (query.outcome === "unverified" || observed.has(query.first) && observed.has(query.second))
        compare({ ...query, first, second });
    }
  }
  const address = (url: string) => documentUrl(new URL(url), base.routeInventory).href;
  const reached = new Set(base.screens.flatMap(s => s.instances.flatMap(i => i.states.filter(frameReady).map(f => address(f.url)))));
  const candidates = new Map((base.candidates ?? []).map(c => [address(c.url), c]));
  for (const c of delta.candidates ?? []) {
    const dest = candidates.get(address(c.url)) ?? { ...c, links: [], screenId: c.screenId && map.screens.get(c.screenId) };
    for (const link of c.links) {
      const from = map.remap(link.from);
      if (from && !dest.links.some(l => l.label === link.label && point(l.from) === point(from))) dest.links.push({ ...link, from });
    }
    candidates.set(address(c.url), dest);
  }
  base.candidates = [...candidates.values()].filter(c => !reached.has(address(c.url)));
  base.routeInventory ??= delta.routeInventory;
  const exploration = base.exploration;
  if (exploration) {
    const rows = exploration.events ?? [];
    exploration.usedNodes = base.screens.reduce((sum,s) => sum+s.instances.reduce((n,i)=>n+i.states.length,0),0);
    exploration.remainingNodes = Math.max(0, exploration.maxNodes - exploration.usedNodes);
    exploration.pendingActions = rows.filter(r => r.status === "deferred" && r.traversal).length;
    exploration.skippedScreens = Math.min(exploration.skippedScreens, base.candidates.length);
    const missing = captureProgress(base.screens, base.discovery, base.routeInventory).failed;
    exploration.completion = missing || base.candidates.length || rows.some(r => r.status !== "verified" && r.status !== "unchanged" && !r.outcome) ? "partial" : "complete";
  }
}

/** 두 원본과 체크포인트는 그대로 두고, 같은 조건에서 실제로 관측한 추가 결과만 새 디렉터리에 공개한다. */
export async function mergeCapture(baseDir: string, additionalDir: string, outputParent: string,
  onPoint?: (incoming: MergePoint, merged: MergePoint) => void): Promise<string> {
  const { scope, run: base } = await load(baseDir);
  const { scope: second, run: delta } = await load(additionalDir);
  if (!/^[a-f0-9]{64}$/.test(scope) || scope !== second || base.projectPath !== delta.projectPath ||
      base.session !== delta.session || base.sessionRole !== delta.sessionRole ||
      base.isolatedExploration !== delta.isolatedExploration || !same(base.viewport, delta.viewport) ||
      new URL(base.startUrl).origin !== new URL(delta.startUrl).origin || delta.discovery)
    throw new Error("Additional capture must use the same project, origin, session and capture settings.");
  const files = new Map<string, { dir: string; file: string }>();
  for (const frame of frames(base)) for (const image of [frame.capture, frame.fullCapture]) {
    if (image) files.set(image.file, { dir: baseDir, file: image.file });
  }
  let serial = 0;
  const map = appendFrames(base, delta, frame => {
    for (const image of [frame.capture, frame.fullCapture]) {
      if (!image) continue;
      let name: string;
      do { name = "captures/add-" + ++serial + ".png"; } while (files.has(name));
      files.set(name, { dir: additionalDir, file: image.file });
      image.file = name;
    }
  });
  const events = appendActions(base, delta, map.remap);
  appendReferences(base, delta, map, events);
  if (delta.finishedAt > base.finishedAt) base.finishedAt = delta.finishedAt;
  const merged = analysisRunSchema.parse(base);
  await mkdir(outputParent, { recursive: true });
  const dir = await mkdtemp(join(outputParent, "run-"));
  try {
    await mkdir(join(dir, "captures"));
    for (const [name, source] of files)
      await writeFile(join(dir, name), await readLocal(source.dir, source.file), { mode: 0o600, flag: "wx" });
    await saveCaptureScope(dir, scope);
    await writeFile(join(dir, "analysis-trace.json"), JSON.stringify(analysisTrace(merged)), {mode:0o600});
    await writeFile(join(dir, "result.tmp"), JSON.stringify(merged), {mode:0o600});
    await rename(join(dir, "result.tmp"), join(dir, "result.json"));
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  if (onPoint) for (const item of map.points.values()) onPoint(item.old, item.current);
  return dir;
}
