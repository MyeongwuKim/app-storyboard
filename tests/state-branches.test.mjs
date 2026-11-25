import assert from "node:assert/strict";
import test from "node:test";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, startProject } from "./support/project.mjs";

export const branchSource = `import React, { useState } from "react";
import { createRoot } from "react-dom/client";
function App() {
  const [tab, setTab] = useState(""), [open, setOpen] = useState(false);
  return <main>
    <button role="tab" onClick={() => setTab("reviews")}>Reviews</button>
    <button role="tab" onClick={() => setTab("notes")}>Notes</button>
    <button role="tab" onClick={() => setTab("")}>Reset</button>
    {tab && !open && <div><p>Selected {tab}</p><button aria-haspopup="dialog" onClick={() => setOpen(true)}>Filters</button></div>}
    {open && <section role="dialog"><button>Filter options</button></section>}
  </main>;
}
createRoot(document.getElementById("root")!).render(<App />);`;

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
