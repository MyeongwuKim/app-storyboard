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

test("captures explicit entries and all primary roots before spending frames on branches", async (t) => {
  const roots = ["/a", "/b", "/c", "/d"];
  const app = await startProject(t, { "index.html": html, "main.tsx": `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
function App() {
  const [open, setOpen] = useState(false);
  return <><main><h1>{location.pathname}</h1>
    <button aria-haspopup="dialog" onClick={() => setOpen(true)}>Open panel</button>
    {open && <section role="dialog"><h2>Panel</h2><button onClick={() => setOpen(false)}>Close panel</button></section>}
    {location.pathname === '/a' && [1, 2].map(n => <a key={n} href={location.pathname + n}>Detail {n}</a>)}
  </main><nav>${roots.map((path) => `<a href="${path}">${path}</a>`).join("")}</nav></>;
}
createRoot(document.getElementById("root")!).render(<App />);`,
  }, { plugins: [storyboard()] });
  const { manifest } = await configured(app, { startUrls: ["/a", "/b", "/explicit", "/a#duplicate"], maxNodes: 7,
    scenarios: [
      { name: "Reuse a root", startUrl: "/a", steps: [{ selector: 'nav a[href="/c"]', label: "Open C", expect: { url: "/c" } }] },
      { name: "Open a state in another tab", startUrl: "/b", steps: [
        { selector: 'button[aria-haspopup="dialog"]', label: "Open B panel", expect: { visible: ['[role="dialog"]'] } },
        { selector: 'button:text-is("Close panel")', label: "Close B panel", expect: { hidden: ['[role="dialog"]'] } },
      ] },
    ],
  });
  assert.deepEqual(manifest.screens.map(({ pathname }) => pathname), ["/a", "/b", "/explicit", "/c", "/d", "/a1"]);
  assert.ok(manifest.screens.every(({ pathname, instances }) => instances.length === 1 && instances[0].states.length === (pathname === "/b" ? 2 : 1)));
  const actions = manifest.transitions.filter(({ trigger }) => trigger === "scenario-click");
  assert.deepEqual(actions.map(({ label }) => label), ["Open C", "Open B panel", "Close B panel"]);
  assert.deepEqual(actions[2].to, actions[1].from);
  assert.ok(manifest.candidates.some(({ url, reason }) => url.endsWith("/a2") && reason.includes("maxNodes")));
  assert.equal(manifest.exploration.usedNodes, 7);
  assert.equal(manifest.exploration.remainingNodes, 0);
  assert.equal(manifest.exploration.skippedScreens, 1);
});

test("enforces depth, screen-state and node budgets while retaining the static graph", async (t) => {
  const app = await startProject(t, { "index.html": html, "main.tsx": branchSource }, { plugins: [storyboard()] });
  const defaults = await analyzeProject(app);
  const shallow = await configured(app, { maxStateDepth: 1 });
  const byScreen = await configured(app, { maxStatesPerScreen: 1 });
  const byNode = await configured(app, { maxNodes: 1 });
  const states = (run) => run.manifest.screens[0].instances[0].states;
  assert.equal(defaults.manifest.limits.maxStateDepth, 2);
  assert.equal(states(defaults).length, 4);
  assert.equal(states(shallow).length, 3);
  assert.deepEqual(states(defaults)[0].elements[0].callGraph, states(shallow)[0].elements[0].callGraph);
  assert.equal(states(byScreen).length, 2);
  assert.equal(states(byNode).length, 1);
  assert.ok(byNode.manifest.exploration.skippedActions > 0);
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
