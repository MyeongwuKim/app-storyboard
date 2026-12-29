import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({ stdin: {
  contents: 'export * from "./flow-graph.ts"; export { dataPairs } from "./data-comparison.tsx";',
  resolveDir: fileURLToPath(new URL("../packages/viewer/src/", import.meta.url)),
}, bundle: true, format: "esm", platform: "node", write: false });
const { buildBoard, frameId, frameWidth, layoutBoard, initialSection, routeCanvasEdges, dataPairs } =
  await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));

const endpoint = (path, stateId = "initial") => ({ screenId: path, instanceId: path, stateId });
const node = (path, stateId) => frameId(endpoint(path, stateId));
function collected(paths) {
  const startUrls = paths.map(path => "http://localhost:5173/#" + path);
  return { startUrl: startUrls[0], startUrls, routeInventory: { hash: true, paths }, transitions: [],
    navigation: { roots: paths.map((path, index) => ({ url: startUrls[index], label: path })) },
    screens: paths.map((path, i) => ({ id: path, title: path, pathname: path, instances: [{
      id: path, url: startUrls[i], initialStateId: "initial",
      states: [{ id: "initial", heading: path.slice(1), url: startUrls[i], capture: { width: 390, height: 844 }, elements: [] }],
    }] })) };
}

test("inventory routes with hash navigation nest subpages without turning path prefixes into clicks", () => {
  const run = collected(["/", "/settings", "/settings/profile", "/settings/privacy", "/settings-other"]);
  const board = buildBoard(run);
  const layout = layoutBoard(board, new Set(), true);
  assert.deepEqual(layout.sections.map(s => s.title), ["/", "settings", "settings-other"]);
  assert.deepEqual(layout.sections[1].ids, [node("/settings"), node("/settings/profile"), node("/settings/privacy")]);
  assert.ok(layout.positions.get(node("/settings/profile")).x > layout.positions.get(node("/settings")).x);
  assert.equal(layout.connections.length, 0);
  assert.equal(board.restoredTabs, false);
  run.navigation.roots[2].label = "Profile";
  assert.equal(buildBoard(run).rootEntries.length, 5);
});

test("data variants stay next to their own screen while incomplete states and collapse remain reversible", () => {
  const run = collected(["/bookmarks", "/me"]);
  const states = run.screens[0].instances[0].states;
  states[0].dataVariant = "populated";
  for (const variant of ["empty", "loading", "error"]) states.push({ ...states[0], id: variant, dataVariant: variant });
  states.push({ ...states[0], id: "failed", readiness: { status: "condition-unmet" } });
  const board = buildBoard(run);
  const visible = layoutBoard(board, new Set(), false);
  const cards = ["initial", "empty", "loading", "error"].map(id => visible.positions.get(node("/bookmarks", id)));
  assert.equal(new Set(cards.map(at => at.y)).size, 1);
  for (let i = 1; i < cards.length; i++) {
    const distance = cards[i].x - cards[i - 1].x;
    assert.ok(distance > frameWidth && distance < frameWidth + 90);
  }
  assert.equal(visible.connections.length, 0);
  assert.ok(!visible.positions.has(node("/bookmarks", "failed")));
  assert.ok(layoutBoard(board, new Set(), false, true).positions.has(node("/bookmarks", "failed")));
  assert.equal(layoutBoard(board, new Set([node("/bookmarks")]), false, true).positions.size, 2);
});

test("first focus prefers a verified branch to disconnected or direct-only sections, even with data variants", () => {
  const run = collected(["/one", "/one/child", "/two", "/two/child"]);
  const states = run.screens[2].instances[0].states;
  states.push({ ...states[0], id: "empty", dataVariant: "empty" });
  run.transitions.push({ from: endpoint("/one"), to: endpoint("/one/child"), trigger: "direct-url", label: "Link" },
    { from: endpoint("/two"), to: endpoint("/two/child"), trigger: "element-click", label: "Open" });
  const layout = layoutBoard(buildBoard(run), new Set(), true);
  assert.equal(initialSection(layout).title, "two");
  assert.equal(routeCanvasEdges(layout, false).filter(route => route.connection.observed).length, 1);
});

test("comparison separates operations and exposes only configured extra states including unverified checks", () => {
  const run = collected(["/favorites"]);
  const states = run.screens[0].instances[0].states;
  states[0].dataVariant = "populated";
  for (const variant of ["empty", "loading", "error"]) states.push({ ...states[0], id: variant, dataVariant: variant, heading: variant });
  run.collectionChecks = ["List", "Recent", "Saved"].flatMap((operationName, index) =>
    ["populated", "empty", "loading", "error"].slice(0, index + 2).map(variant => ({
      path: "/favorites", operationName, variant, status: variant === "loading" ? "unattempted" : "verified",
      endpoint: variant === "loading" ? undefined : endpoint("/favorites", variant === "populated" ? "initial" : variant),
    })));
  const pairs = dataPairs(run, buildBoard(run));
  assert.deepEqual(pairs.map(pair => pair.variants), [["populated", "empty"], ["populated", "empty", "loading"],
    ["populated", "empty", "loading", "error"]]);
  assert.equal(pairs[2].loading, undefined);
  assert.equal(pairs[2].error.id, node("/favorites", "error"));
  assert.ok(pairs[2].title.includes("favorites"));
  assert.equal(new Set(pairs.map(pair => pair.title)).size, 3);
});
