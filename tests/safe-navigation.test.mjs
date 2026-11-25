import assert from "node:assert/strict";
import test from "node:test";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, startProject } from "./support/project.mjs";

test("collects accordion state and only executes a verified literal BrowserRouter move", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Routes, Route, useNavigate } from "react-router";
function Home() {
  const [open, setOpen] = useState(false);
  const go = useNavigate();
  return <main>
    <button aria-expanded={open} aria-controls="panel" onClick={() => setOpen(true)}>Open notes</button>
    {open && <div id="panel"><button>Notes available</button></div>}
    <button onClick={() => go("/next")}>Proceed</button>
    <button onClick={() => go(location.pathname)}>Dynamic</button>
    <button onClick={() => go("/unknown")}>Unknown route</button>
  </main>;
}
function Next() { return <h1>Destination loaded</h1>; }
createRoot(document.getElementById("root")!).render(<BrowserRouter><Routes>
<Route path="/" element={<Home />} /><Route path="/next" element={<Next />} />
</Routes></BrowserRouter>);`,
  }, { plugins: [storyboard()] });
  const result = await analyzeProject(app);
  const [origin, destination] = result.manifest.screens;
  assert.equal(destination.pathname, "/next");
  assert.equal(origin.instances[0].states.length, 2);
  assert.ok(origin.instances[0].states[1].elements.some((element) => element.name === "Notes available"));
  assert.ok(result.manifest.transitions.some((transition) => transition.to.screenId === destination.id && transition.trigger === "element-click"));
  for (const label of ["Dynamic", "Unknown route"]) {
    const element = origin.instances[0].states[0].elements.find((item) => item.name === label);
    assert.match(element.skip, /destination/);
    assert.ok(element.callGraph.nodes.some((node) => node.kind === "router"));
  }
});
