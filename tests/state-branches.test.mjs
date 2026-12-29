import assert from "node:assert/strict";
import test from "node:test";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, startProject } from "./support/project.mjs";

import { branchSource } from "./support/branch-app.mjs";

test("replays two branches independently and merges their common UI state", async (t) => {
  const app = await startProject(t, { "index.html": html, "main.tsx": branchSource }, { plugins: [storyboard()] });
  const result = await analyzeProject(app);
  const [instance] = result.manifest.screens[0].instances;
  assert.equal(instance.states.length, 4, "initial, two tabs, one shared dialog, and no focus-only state");
  const filters = instance.states.find((state) => state.label === "Filters");
  assert.ok(filters.elements.some((element) => element.name === "Filter options"));
  const paths = result.manifest.transitions.filter((edge) => edge.to.stateId === filters.id);
  assert.equal(paths.length, 2);
  assert.equal(new Set(paths.map((edge) => edge.from.stateId)).size, 2);
});

test("does not click when a clean replay no longer reproduces the initial screen", async (t) => {
  let launches = 0;
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": branchSource,
  }, { plugins: [storyboard(), { name: "changing-fixture", transformIndexHtml(content) {
    launches++;
    return content + "<aside>Version " + launches + "</aside>";
  } }] });
  const run = await analyzeProject(app);
  const [state] = run.manifest.screens[0].instances[0].states;
  assert.deepEqual(run.manifest.transitions, []);
  assert.ok(state.elements.every((element) => !element.callGraph || /reproduce/.test(element.skip)));
});

test("automatic actions reject an identical list that now points at a different date", async (t) => {
  let visits = 0;
  const app = await startProject(t, {"index.html": html, "main.tsx": branchSource}, {
    plugins: [storyboard(), {name: "changing-date", configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url !== "/") return next();
        res.writeHead(302, {Location: "/?date=" + (++visits)}).end();
      });
    }}],
  });
  const {manifest} = await analyzeProject(app);
  assert.ok(visits > 1);
  assert.equal(manifest.captureMetrics.stages.click?.count ?? 0, 0);
  assert.deepEqual(manifest.transitions.filter(t => t.trigger === "element-click"), []);
  assert.ok(manifest.exploration.events.some(row => row.status === "failed" && row.cause === "readiness"));
});

test("continuous planned paths capture each step once and reuse only verified identical prefixes", async (t) => {
  const steps = [
    { selector: "#a", label: "Open A", expect: { visible: ["#b"] } },
    { selector: "#b", label: "Open B", expect: { visible: ["#c"] } },
    { selector: "#c", label: "Open C", expect: { text: ["Destination"] } },
  ];
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React, {useState} from "react";
import {createRoot} from "react-dom/client";
function App() {
  const [stage,setStage] = useState(0);
  return <main><h1>Entry</h1>{stage===0?<button id="a" onClick={()=>setStage(1)}>Open A</button>:
    stage===1?<button id="b" onClick={()=>setStage(2)}>Open B</button>:
    stage===2?<button id="c" onClick={()=>setStage(3)}>Open C</button>:<h2>Destination</h2>}</main>;
}
createRoot(document.getElementById("root")).render(<App />);`,
    "app-storyboard.config.json": JSON.stringify({ maxStateDepth: 0, maxNodes: 12, scenarios: [
      { name: "Full path", startUrl: "/", steps },
      { name: "Same prefix", startUrl: "/", steps: steps.slice(0, 2) },
    ] }),
  }, { plugins: [storyboard()] });
  const { manifest } = await analyzeProject(app);
  assert.equal(manifest.screens[0].instances[0].states.length, 4);
  const metrics = manifest.captureMetrics;
  assert.equal(metrics.stages.context.count, 2, JSON.stringify(metrics));
  assert.equal(metrics.stages.click.count, 3);
  assert.equal(metrics.stages.continuousSteps.count, 2);
  assert.equal(metrics.stages.duplicateReplaysAvoided.count, 2);
  assert.equal(metrics.stages.prefixClicks?.count ?? 0, 0);
  assert.equal(manifest.transitions.filter(({ trigger }) => trigger === "scenario-click").length, 5);
});
