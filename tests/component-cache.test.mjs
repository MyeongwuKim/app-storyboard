import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { captureStoryboard } from "@app-storyboard/core/capture";
import { analysisRunSchema } from "@app-storyboard/core/result";
import { storyboard } from "@app-storyboard/vite-plugin";
import { resolveCaptureOptions, resolveProjectSettings } from "../packages/cli/dist/config.js";
import { html, startProject } from "./support/project.mjs";

test("a text-only frame retains its JSX roots and public prop types without revisiting the app", async t => {
  let visits = 0;
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React from "react";
      import {createRoot} from "react-dom/client";
      function Caption({title: label}) { return <h1>{label}</h1> }
      function Page() {
        const transient = {["account" + (101 + 202)]: "hidden"};
        return <main><Caption {...transient} title="Welcome"/></main>
      }
      createRoot(document.getElementById("root")).render(<Page/>);`,
  }, { plugins: [storyboard(), { name: "count-visits", transformIndexHtml() { visits++; } }] });
  const flags = { project: app.project };
  const project = await resolveProjectSettings(flags, app.project);
  const options = { ...resolveCaptureOptions(flags, app.project, project, app.url), explore: false };
  async function read(directory) {
    const file = await readFile(join(directory, "result.json"), "utf8");
    assert.ok(!file.includes("account303"));
    return analysisRunSchema.parse(JSON.parse(file));
  }
  const { directory } = await captureStoryboard(options);
  const first = await read(directory);
  const screen = first.screens[0];
  const frame = screen.instances[0].states[0];
  assert.equal(frame.elements.length, 0);
  assert.deepEqual(frame.renderedComponents.nodes.find(item => item.name === "Caption").props, [{name: "title", kind: "string"}]);
  const graph = first.componentGraph;
  const root = graph.components.find(item => item.id === graph.roots[screen.id][0]);
  assert.equal(root.name, "Page");
  assert.equal(root.calls[0].name, "Caption");
  assert.ok(graph.sourceTokens[screen.id].length > 0);
  assert.ok(visits > 0);
  const priorVisits = visits;
  const second = await captureStoryboard({ ...options, reuse: { directory, run: first } });
  const resumed = await read(second.directory);
  assert.equal(visits, priorVisits);
  assert.deepEqual(resumed.componentGraph, graph);
  assert.deepEqual(resumed.screens[0].instances[0].states[0].renderedComponents, frame.renderedComponents);
});
