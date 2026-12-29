import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({ stdin: {
  contents: 'export * from "./flow-graph.ts"; export { buildOverview, layoutOverview } from "./overview.ts";',
  resolveDir: fileURLToPath(new URL("../packages/viewer/src/", import.meta.url)),
}, bundle: true, format: "esm", platform: "node", write: false });
const { buildBoard, frameId, layoutBoard, boardNodeHeight, frameWidth, routeCanvasEdges, buildOverview, layoutOverview } =
  await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));

const origin = "http://localhost:5173";
const endpoint = (id, stateId = "initial") => ({ screenId: id, instanceId: id, stateId });
const node = (id, state) => frameId(endpoint(id, state));
function capture(paths) {
  const startUrls = paths.map(path => origin + path);
  return { startUrl: startUrls[0], startUrls, transitions: [],
    navigation: { roots: paths.map(path => ({ label: path, url: origin + path })) },
    screens: paths.map(path => ({ id: path, pathname: path, title: path, instances: [{
      id: path, url: origin + path, initialStateId: "initial",
      states: [{ id: "initial", url: origin + path, capture: { width: 390, height: 844 }, elements: [] }],
    }] })) };
}

test("seed URLs follow captured tabs, actual clicks and linked destinations without fabricating clicks for nested paths", () => {
  const run = capture(["/home", "/home/map", "/feed", "/saved", "/me", "/me/settings", "/me/service"]);
  const tabs = ["/home", "/home/map", "/feed", "/me"];
  for (const screen of run.screens) screen.instances[0].states[0].elements =
    tabs.map(path => ({ href: origin + path + (path === "/home" ? "?region=all" : ""), name: path.slice(1), navigation: "primary" }));
  run.screens[2].instances[0].states[0].elements.push({ href: origin + "/saved", name: "Saved" });
  run.transitions.push({ from: endpoint("/feed"), to: endpoint("/saved"), trigger: "direct-url", href: origin + "/saved" },
    { from: endpoint("/me"), to: endpoint("/me/service"), trigger: "scenario-click", label: "Service" });
  const board = buildBoard(run);
  const layout = layoutBoard(board, new Set(), false);
  assert.deepEqual(layout.sections.map(s => s.title), ["home", "home/map", "feed", "me"]);
  assert.ok(layout.sections[2].ids.includes(node("/saved")));
  assert.ok(layout.sections[3].ids.includes(node("/me/settings")));
  assert.ok(layout.positions.get(node("/me/service")).x > layout.positions.get(node("/me")).x);
  const edges = routeCanvasEdges(layout, false).map(r => r.connection);
  assert.ok(edges.some(e => e.label === "Service" && e.observed));
  assert.equal(board.restoredTabs, true);
  assert.ok(!edges.some(e => e.label === "Saved"));
  const withLinks = layoutBoard(board, new Set(), true);
  assert.ok(routeCanvasEdges(withLinks, false).some(({ connection: e }) => e.label === "Saved" && !e.observed));
  assert.ok(!edges.some(e => e.to === node("/me/settings")));
});

function assertBounds(layout) {
  const bounds = layout.frames.map(frame => ({ ...layout.positions.get(frame.id), width: frameWidth, height: boardNodeHeight(frame) }));
  for (const rects of [bounds, layout.sections]) for (const [i, a] of rects.entries()) for (const b of rects.slice(i + 1))
    assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y);
  for (const [index, { id }] of layout.frames.entries()) {
    const frame = bounds[index];
    const section = layout.sections.find(s => s.ids.includes(id));
    assert.ok(frame.x >= section.x && frame.x + frame.width <= section.x + section.width);
    assert.ok(frame.y >= section.y && frame.y + frame.height <= section.y + section.height);
  }
}

test("independent flows and plan tabs share rows, including disconnected screens within a tab", () => {
  const paths = ["/feed", "/map", "/saved", "/search", "/me",
    ...Array.from({ length: 8 }, (_, i) => "/me/page-" + i)];
  const run = capture(paths);
  run.navigation.roots = run.navigation.roots.slice(0, 5).map(({ url, label }) => ({ url, label: label.slice(1) }));
  const raw = layoutBoard(buildBoard(run), new Set(), false);
  run.discovery = { targets: paths.map(path => ({ id: path, kind: "route", path, endpoint: endpoint(path) })),
    structure: { screens: {}, features: [], transitions: [] } };
  const board = buildBoard(run);
  const overview = layoutOverview(board, buildOverview(board, run.discovery, run), "");
  for (const layout of [raw, overview]) {
    assert.equal(layout.positions.size, paths.length);
    assertBounds(layout);
    assert.ok(layout.sections.filter(s => s.y === 0).length >= 2);
    const me = layout.sections.find(s => s.title === "me");
    assert.ok(new Set(me.ids.map(id => layout.positions.get(id).x)).size >= 3);
    const width = Math.max(...layout.sections.map(s => s.x + s.width));
    const height = Math.max(...layout.sections.map(s => s.y + s.height));
    assert.ok(height <= width * 1.5, `board too tall: ${width} × ${height}`);
  }
});

test("multi-step states keep their observed parent while paired data variants need no synthetic action", () => {
  const run = capture(["/feed", "/saved"]);
  const [feed, saved] = run.screens.map(s => s.instances[0].states);
  feed.push({ ...feed[0], id: "filter" }, { ...feed[0], id: "sort" });
  saved[0].dataVariant = "populated";
  saved.push({ ...saved[0], id: "empty", dataVariant: "empty" });
  for (const [from, to] of [["initial", "filter"], ["filter", "sort"], ["sort", "filter"]])
    run.transitions.push({ from: endpoint("/feed", from), to: endpoint("/feed", to),
      trigger: "element-click", dataEvent: "state", label: to });
  const raw = layoutBoard(buildBoard(run), new Set(), false);
  const x = state => raw.positions.get(node("/feed", state)).x;
  assert.ok(x("sort") > x("filter") && x("filter") > x("initial"));
  assert.equal(routeCanvasEdges(raw, false).length, 2);
  run.discovery = { targets: run.screens.map(({ id }) => ({ id, kind: "route", path: id, endpoint: endpoint(id) })),
    structure: { screens: {}, features: [], transitions: [] } };
  const board = buildBoard(run);
  const planned = layoutOverview(board, buildOverview(board, run.discovery, run), "");
  for (const layout of [raw, planned]) {
    const section = layout.sections.find(s => s.ids.includes(node("/saved")));
    assert.ok(section.ids.includes(node("/saved", "empty")));
    assert.ok(!layout.connections.some(edge => edge.to === node("/saved", "empty")));
    assertBounds(layout);
  }
});

test("a single menu with many destinations spreads branches horizontally without dropping a route", () => {
  const pages = Array.from({ length: 9 }, (_, i) => "/settings/page-" + i);
  const run = capture(["/settings", ...pages]);
  run.navigation.roots = [{ label: "Settings", url: run.startUrl }];
  run.transitions = pages.map(path => ({ from: endpoint("/settings"), to: endpoint(path), trigger: "scenario-click", label: path }));
  const layout = layoutBoard(buildBoard(run), new Set(), false);
  const [menu] = layout.sections;
  assert.ok(menu.width >= menu.height);
  assert.ok(pages.every(path => layout.positions.get(node(path)).x > layout.positions.get(node("/settings")).x));
  assertBounds(layout);
  const routes = routeCanvasEdges(layout, false);
  assert.deepEqual(new Set(routes.map(route => route.connection.to)), new Set(pages.map(path => node(path))));
});

test("restored navigation starts at the requested tab and never replaces explicitly named sections", () => {
  const run = capture(["/map", "/home", "/feed", "/feed/settings"]);
  run.screens[0].instances[0].states[0].elements = ["/home", "/map", "/feed", "/feed#tab"]
    .map(path => ({ navigation: "primary", name: path.slice(1), href: origin + path }));
  const restored = buildBoard(run);
  assert.deepEqual(restored.rootEntries.map(r => r.label), ["map", "home", "feed"]);
  run.navigation.roots[0].label = "Current region";
  const explicit = buildBoard(run);
  assert.equal(explicit.restoredTabs, false);
  assert.deepEqual(explicit.rootEntries, run.navigation.roots);
});

test("inferred tabs cannot silently drop filters or switch hash router shells", () => {
  const paths = ["/home", "/items"];
  const run = capture(paths);
  run.discovery = {
    targets: paths.map(path => ({ id: path, kind: "route", path, endpoint: endpoint(path) })),
    structure: { screens: {}, features: [], transitions: [],
      navigation: paths.map(path => ({ path, label: path, evidence: { file: "nav.tsx", line: 1, quote: path } })) },
  };
  const elements = run.screens[0].instances[0].states[0].elements;
  function links(suffix) {
    elements[0] = { navigation: "primary", href: origin + suffix, name: "Items" };
    return buildBoard(run).transitions.filter(edge => edge.from === node("/home") && edge.to === node("/items"));
  }
  assert.equal(links("/items").length, 1);
  assert.equal(links("/items?filter=saved").length, 0);
  assert.equal(links("/other/#/items").length, 0);
});

test("a supplemental address preserves the original tab group without becoming a new root", () => {
  const run = capture(["/home", "/shop"]);
  const extra = origin + "/shop/item/9";
  run.startUrls.push(extra);
  run.screens[0].instances[0].states[0].elements = run.startUrls.map(href =>
    ({ navigation: "primary", name: new URL(href).pathname, href }));
  const board = buildBoard(run);
  assert.equal(board.restoredTabs,true);
  assert.deepEqual(board.rootEntries.map(e=>e.url), [origin+"/home",origin+"/shop"]);
});
