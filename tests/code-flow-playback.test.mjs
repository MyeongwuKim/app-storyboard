import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles: [bundle] } = await build({
  entryPoints: [fileURLToPath(new URL("../packages/viewer/src/code-flow-playback.ts", import.meta.url))],
  bundle: true, format: "esm", platform: "node", write: false,
});
const { playbackRoutes, playbackSteps } = await import("data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64"));
const edge = (from, to, kind = "calls", provenance = "source") => ({ from, to, kind, provenance, id: from + "-" + to, label: kind });

test("screen entry waits for dependencies and keeps interaction outcomes on their own path", () => {
  const nodes = new Map(Object.entries({ home: "screen", effect: "hook", query: "hook", check: "condition",
    result: "state", child: "component", click: "event", handler: "function", detail: "screen" })
    .map(([id, kind]) => [id, { id, name: id, kind }]));
  const relations = [
    edge("handler", "detail", "transition", "observed"), edge("query", "result"), edge("home", "click", "handles"),
    edge("result", "child", "passes"), edge("home", "effect", "uses"), edge("check", "child", "guards"),
    edge("click", "handler", "handles"), edge("home", "query", "uses"), edge("home", "check", "uses"),
  ];
  const graph = { root: "home", nodes, relations };
  const routes = playbackRoutes(graph, relations, "Overview", false);
  assert.deepEqual(routes.map(({ id }) => id), ["home", "click"]);
  const startup = playbackSteps(graph, relations, routes[0]);
  assert.deepEqual(startup.map(({ nodes }) => nodes), [["home"], ["effect", "query", "check"], ["result"], ["child"]]);
  assert.equal(startup[3].kind, "condition");
  assert.deepEqual(startup[3].edges.map(({ from }) => from).sort(), ["check", "result"]);
  const interaction = playbackSteps(graph, relations, playbackRoutes(graph, relations, "Interactions", false)[0]);
  assert.deepEqual(interaction.map(({ nodes }) => nodes), [["click"], ["handler"], ["detail"]]);
  assert.equal(interaction[0].kind, "action");
  assert.equal(interaction[2].edges[0].provenance, "observed");
});

test("recursive calls stay in one step and never block the next dependency", () => {
  const nodes = new Map(["entry", "left", "right", "result"].map((id) => [id, { id, name: id, kind: "function" }]));
  const relations = [edge("entry", "left"), edge("left", "right"), edge("right", "left"), edge("right", "result")];
  const graph = { root: "entry", nodes, relations };
  const steps = playbackSteps(graph, relations, playbackRoutes(graph, relations, "Data and rendering", false)[0]);
  assert.deepEqual(steps.map(({ nodes, kind }) => [nodes, kind]), [
    [["entry"], "entry"], [["left", "right"], "cycle"], [["result"], "dependency"],
  ]);
});

test("an element selection plays the recorded trigger attached to that element", () => {
  const nodes = new Map(Object.entries({ element: "event", action: "event", handler: "function", next: "screen" })
    .map(([id, kind]) => [id, { id, name: id, kind }]));
  const relations = [{ ...edge("element", "action", "handles"), label: "Available action" },
    edge("action", "handler"), edge("handler", "next", "transition", "observed")];
  const graph = { root: "element", nodes, relations };
  const steps = playbackSteps(graph, relations, playbackRoutes(graph, relations, "Interactions", true)[0]);
  assert.deepEqual(steps.map(({ nodes }) => nodes), [["element"], ["action"], ["handler"], ["next"]]);
});
