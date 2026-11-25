import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, startProject } from "./support/project.mjs";
import { branchSource } from "./support/branch-app.mjs";

async function configured(app, settings, ...args) {
  const file = join(app.project, "app-storyboard.config.json");
  await writeFile(file, JSON.stringify(settings));
  return analyzeProject(app, ...args);
}

test("enforces depth, screen-state and node budgets while retaining the static graph", async (t) => {
  const app = await startProject(t, { "index.html": html, "main.tsx": branchSource }, { plugins: [storyboard()] });
  const defaults = await analyzeProject(app);
  const shallow = await configured(app, { maxStateDepth: 1 });
  const byScreen = await configured(app, { maxStatesPerScreen: 1 });
  const byNode = await configured(app, { maxNodes: 3 });
  const states = (run) => run.manifest.screens[0].instances[0].states;
  assert.equal(defaults.manifest.limits.maxStateDepth, 2);
  assert.equal(states(defaults).length, 4);
  assert.equal(states(shallow).length, 3);
  assert.deepEqual(states(defaults)[0].elements[0].callGraph, states(shallow)[0].elements[0].callGraph);
  assert.equal(states(byScreen).length, 2);
  assert.equal(states(byNode).length, 1);
  for (const [run, key] of [[shallow, "maxStateDepth"], [byScreen, "maxStatesPerScreen"], [byNode, "maxNodes"]]) {
    assert.ok(run.manifest.diagnostics.some(({ message }) => message.includes(key)));
  }
});

test("reports a pending route that exceeds the total time without losing an earlier capture", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React from "react"; import { createRoot } from "react-dom/client";
createRoot(document.getElementById("root")!).render(<a href="/slow">Slow</a>);`,
  }, { plugins: [{ name: "slow-route", configureServer(server) {
    server.middlewares.use((request, response, next) => {
      if (request.url !== "/slow") return next();
      const timer = setTimeout(() => response.end("slow"), 4500);
      response.on("close", () => clearTimeout(timer));
    });
  } }] });
  const run = await configured(app, { maxDurationMs: 2800, maxStateDepth: 0 });
  assert.equal(run.manifest.screens.length, 1);
  assert.ok(run.manifest.diagnostics.some(({ url, message }) => url.endsWith("/slow") && message.includes("maxDurationMs")));
});
