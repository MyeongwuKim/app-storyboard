import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

test("uses bounded scrolling for a verified offscreen action and records collection limits", async (t) => {
  const app = await startProject(t, { "index.html": html, "main.tsx": `import React, {useState} from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter, Routes, Route, useNavigate} from "react-router";
function Home() {
  const [open, setOpen] = useState(false);
  const go = useNavigate();
  return <main>
    <ul><li aria-setsize={120}><button>Rendered list item</button></li></ul>
    <section style={{height:1450}}>Long document</section>
    <button aria-haspopup="dialog" onClick={() => setOpen(true)}>Open below</button>
    <button onClick={() => go("/details")}>Continue below</button>
    {open && <div role="dialog"><button>Dialog contents</button></div>}
  </main>;
}
function Details() { return <h1>Actual destination</h1>; }
createRoot(document.getElementById("root")!).render(<BrowserRouter><Routes>
<Route path="/" element={<Home />} /><Route path="/details" element={<Details />} />
</Routes></BrowserRouter>);` }, { plugins: [storyboard()] });
  const run = await analyzeProject(app);
  const [origin, destination] = run.manifest.screens;
  const instance = origin.instances[0];
  assert.equal(instance.states.length, 2);
  assert.equal(destination.pathname, "/details");
  assert.ok(instance.states[0].elements.some(({ name }) => name === "Rendered list item"));
  assert.ok(instance.states[1].elements.some(({ name }) => name === "Dialog contents"));
  assert.ok(run.manifest.diagnostics.some(({ message }) => message.includes("only part of the list")));

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(await openViewer(t, run.directory));
  await page.getByRole("button", { name: "Open screen /", exact: true }).click();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  await page.getByRole("button", { name: "Full page", exact: true }).click();
  await page.getByRole("button", { name: "Elements", exact: true }).click();
  await page.getByRole("button", { name: "Select on image: Continue below", exact: true }).click();
  await page.getByRole("button", { name: "Show logic" }).click();
  await page.getByText("JSX", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Flow", exact: true }).click();
  await page.getByRole("button", { name: "Select on image: Continue below", exact: true }).click();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  await page.getByRole("img", { name: "Full capture of /details", exact: true }).waitFor();
});

test("replays clipped and offscreen controls inside a measured list and restores it after state changes", async t => {
  const app = await startProject(t, { "index.html": html, "main.tsx": `import React, {useState} from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter, Routes, Route} from "react-router";
function Home() {
  const [value, select] = useState("Overview");
  return <main>
    <h1>{value}</h1>
    <section style={{height:160, overflowY:"auto"}}>
      <button>First row</button>
      <div style={{height:134}} />
      <button style={{display:"block",height:44}} onClick={() => select("Partial")}>Partly clipped</button>
      <div style={{height:840}} />
      <button aria-haspopup="dialog" onClick={() => select("Bottom")}>Last row</button>
      <div aria-setsize={150}><button onClick={() => select("Virtual")}>Virtual row</button></div>
    </section>
  </main>;
}
createRoot(document.getElementById("root")!).render(<BrowserRouter><Routes>
<Route path="/" element={<Home />} />
</Routes></BrowserRouter>);` }, { plugins: [storyboard()] });
  const {manifest} = await analyzeProject(app);
  const states = manifest.screens[0].instances[0].states;
  const firstTop = state => state.elements.find(e => e.name === "First row").bounds.y;
  assert.equal(states[0].fullCapture.scrollRegions, 1);
  for (const [name, heading] of [["Partly clipped", "Partial"], ["Last row", "Bottom"]]) {
    const button = states[0].elements.find(e => e.name === name);
    assert.ok(button.fullBounds);
    const edge = manifest.transitions.find(e => e.from.stateId === "initial" && e.elementId === button.id);
    assert.ok(edge, name + " should be clickable, got " + button.skip);
    const after = states.find(s => s.id === edge.to.stateId);
    assert.equal(after.heading, heading);
    assert.equal(firstTop(after), firstTop(states[0]));
  }
  assert.ok(!states.some(s => s.heading === "Virtual"));
});

test("refuses an identical replacement row when centering it for a click", async t => {
  const app = await startProject(t, { "index.html": html, "main.tsx": `import React, {useState} from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter, Routes, Route} from "react-router";
function Home() {
  const [version, setVersion] = useState(0);
  const [value, select] = useState("Overview");
  return <main>
    <h1>{value}</h1>
    <section style={{height:200, overflowY:"auto"}} onScroll={e => {
      if (e.currentTarget.scrollTop === 420) setVersion(1);
    }}>
      <div style={{height:500}} />
      <button key={version} style={{display:"block",height:40}} onClick={() => select("Wrong row")}>Same name</button>
      <div style={{height:1000}} />
    </section>
  </main>;
}
createRoot(document.getElementById("root")!).render(<BrowserRouter><Routes>
<Route path="/" element={<Home />} />
</Routes></BrowserRouter>);` }, { plugins: [storyboard()] });
  const {manifest} = await analyzeProject(app);
  const states = manifest.screens[0].instances[0].states;
  assert.equal(states.length, 1);
  const row = states[0].elements.find(e => e.name === "Same name");
  assert.ok(row.fullBounds);
  assert.match(row.skip, /Bounded scrolling changed the control/);
});
