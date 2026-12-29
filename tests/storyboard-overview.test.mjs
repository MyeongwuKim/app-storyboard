import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { explorationStats } from "@app-storyboard/core/exploration-stats";
import { mergeFixtureSupplement } from "../packages/cli/dist/fixture-supplement.js";

test("root hierarchy groups dynamic instances without discarding different conditional destinations", async () => {
  const { outputFiles } = await build({ stdin: {
    contents: 'export { buildBoard, frameId, boardNodeHeight, routeCanvasEdges } from "./flow-graph.ts"; export { buildOverview, layoutOverview } from "./overview.ts";',
    resolveDir: fileURLToPath(new URL("../packages/viewer/src/", import.meta.url)),
  }, bundle: true, format: "esm", platform: "node", write: false });
  const { buildBoard, frameId, buildOverview, layoutOverview, boardNodeHeight, routeCanvasEdges } =
    await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
  const origin = "http://localhost:5173";
  const ep = (screenId, instanceId = screenId, stateId = "initial") => ({ screenId, instanceId, stateId });
  const source = (line) => ({ file: "page.tsx", line, column: 1, snippet: "<button />" });
  function frame(id, path, overlay, elements = []) {
    return { id, url: origin + path, heading: id, label: id, overlay, capture: { width: 390, height: 844 }, elements };
  }
  const control = (id, line, name = id) => ({ id, name, source: source(line), handler: source(line + 1) });
  const instance = (id, path, states) => ({ id, url: origin + path, params: path.startsWith("/item/") ? { id } : undefined, initialStateId: "initial", states });
  const root = { id: "root", title: "Root", pathname: "/root", instances: [instance("root", "/root", [
    frame("initial", "/root", undefined, [control("one", 1), control("two", 1), control("filter", 3)]), frame("filter", "/root", "filter"),
  ])] };
  const detail = { id: "detail", title: "Detail", pathname: "/item/:id", routing: { status: "matched" }, instances: [
    instance("one", "/item/one", [frame("initial", "/item/one", "source-backed-detail-token", [control("edit", 5)]), frame("edit", "/item/one", "source-backed-edit-token")]),
    instance("two", "/item/two", [frame("initial", "/item/two", "source-backed-detail-token", [control("edit", 5), control("extra", 8)]),
      frame("edit", "/item/two", "source-backed-edit-token"), frame("extra", "/item/two", "extra")]),
  ] };
  const click = (from, to, elementId, label) => ({ from, to, elementId, label, trigger: "element-click", dataEvent: "detail" });
  const transitions = [click(ep("root"), ep("detail", "one"), "one", "Detail"),
    click(ep("root"), ep("detail", "two"), "two", "Detail"),
    click(ep("root"), ep("root", "root", "filter"), "filter", "Filter"),
    click(ep("detail", "one"), ep("detail", "one", "edit"), "edit", "Edit"),
    click(ep("detail", "two"), ep("detail", "two", "edit"), "edit", "Edit"),
    click(ep("detail", "two"), ep("detail", "two", "extra"), "extra", "Extra")];
  const run = { startUrl: origin + "/root", screens: [root, detail], transitions,
    navigation: { roots: [{ url: origin + "/root", label: "Root" }] },
    discovery: { targets: [{ id: "root", kind: "route", path: "/root", endpoint: ep("root") },
      { id: "detail", kind: "route", path: "/item/:id", endpoint: ep("detail", "one") }],
      structure: { screens: {}, transitions: [] } },
    exploration: { events: transitions.map((transition, index) => ({ ...transition, id: String(index), name: transition.label, status: "verified" })) } };
  const b = buildBoard(run), o = buildOverview(b, run.discovery, run), l = layoutOverview(b, o, "");
  const rootId = frameId(ep("root")), detailId = o.canonical(frameId(ep("detail", "one")));
  assert.equal(o.parents.get(detailId), rootId);
  assert.equal(o.canonical(frameId(ep("detail", "two"))), detailId);
  assert.equal(o.members.get(detailId).length, 2);
  assert.equal(o.children.get(detailId).some(({ id }) => id === frameId(ep("detail", "two"))), true);
  const extraId = frameId(ep("detail", "two", "extra"));
  assert.equal(o.parents.get(extraId), detailId);
  assert.equal(l.positions.get(detailId).x, l.positions.get(frameId(ep("root", "root", "filter"))).x);
  assert.ok(l.positions.get(extraId).x > l.positions.get(detailId).x);
  for (const [i, a] of l.frames.entries()) for (const b of l.frames.slice(i + 1)) {
    const x = l.positions.get(a.id), y = l.positions.get(b.id);
    if (x.x === y.x) assert.ok(x.y + boardNodeHeight(a) <= y.y || y.y + boardNodeHeight(b) <= x.y);
  }
  assert.ok(routeCanvasEdges(l, false).length >= 4);
  assert.deepEqual(explorationStats(run), { totalEvents: 6, uniqueEvents: 4, uniqueJourneys: 4, verifiedTransitions: 6,
    uiStateChanges: 3, pendingBranches: 0, safetyBlocked: 0, budgetDeferred: 0 });
});

test("fixture supplement retains existing values and references instead of regenerating them", () => {
  const base = { fixtures: [{ operation: "List", variables: null, json: '{"id":"a"}', status: 200 }],
    contracts: [{ operation: "List" }], links: [], evidence: [], flow: [], deferredOperations: [], scenario: null };
  const incoming = { ...base, fixtures: [{ operation: "List", variables: null, json: '{"id":"b"}', status: 200 },
    { operation: "Detail", variables: '{"id":"a"}', json: '{"id":"a"}', status: 200 }],
    contracts: [{ operation: "List" }, { operation: "Detail" }], links: [{ fromOperation: "List", toOperation: "Detail" }] };
  const merged = mergeFixtureSupplement(base, incoming, new Set(["Detail"]));
  assert.equal(merged.fixtures.length, 2);
  assert.equal(merged.fixtures[0].json, base.fixtures[0].json);
  assert.deepEqual(merged.links, incoming.links);
});
