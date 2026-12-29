import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

const header = `import React, {useState, useEffect} from "react";
import {createRoot} from "react-dom/client";`;
const mount = 'createRoot(document.getElementById("root")!).render(<App />);';

test("only clicks confirmed local tab and dialog actions and records the exact destination state", async (t) => {
  const mutations = [];
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": header + `
function App() {
  const [tab, setTab] = useState(false), [open, setOpen] = useState(false);
  return <main>
    <button role="tab" onClick={() => setTab(true)}>Reviews</button>
    <button aria-haspopup="dialog" onClick={() => setOpen(true)}>Details</button>
    <button aria-haspopup="dialog" onClick={() => fetch("/api/save", {method:"POST"})}>Save</button>
    <button role="tab" onClick={() => fetch("/api/delete", {method:"DELETE"})}>Delete</button>
    <button aria-haspopup="dialog" onClick={() => window.checkout()}>Pay</button>
    {tab && <button>Review filters</button>}
    {open && <div role="dialog"><button>Close details</button></div>}
  </main>;
}
` + mount,
  }, { plugins: [storyboard(), { name: "observe-test-mutations", configureServer(server) {
    server.middlewares.use((request, response, next) => {
      if (!request.url.startsWith("/api/")) return next();
      mutations.push(request.method);
      response.end("unexpected");
    });
  } }] });
  const result = await analyzeProject(app);
  const instance = result.manifest.screens[0].instances[0];
  assert.equal(instance.states.length, 4);
  assert.equal(new Set(instance.states.map((state) => state.url)).size, 1);
  assert.ok(instance.states.some((state) => state.elements.some((element) => element.name === "Close details")));
  assert.ok(instance.states.some((state) => state.elements.some((element) => element.name === "Review filters")));
  assert.ok(result.manifest.transitions.length >= 2 && result.manifest.transitions.every(({ trigger }) => trigger === "element-click"));
  for (const name of ["Save", "Delete", "Pay"]) {
    const element = instance.states[0].elements.find((element) => element.name === name);
    assert.ok(element.skip && element.callGraph);
  }
  assert.deepEqual(mutations, []);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(await openViewer(t, result.directory));
  await page.getByRole("button", { name: "Open screen /", exact: true }).click();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  await page.getByRole("button", { name: "Flow", exact: true }).click();
  await page.getByRole("button", { name: "Select on image: Details", exact: true }).click();
  const details = page.getByLabel("Screen details");
  await details.getByRole("heading", { name: "Details", exact: true }).waitFor();
  await details.getByRole("button", { name: "Close screen details", exact: true }).waitFor();
});

test("skips updates when render effects or ancestor listeners cannot be verified", async (t) => {
  for (const code of [
    '<main><button role="tab" onClick={() => setOpen(true)}>Reviews</button></main>',
    '<main onClick={() => fetch("/api/ancestor")}><button role="tab" onClick={() => setOpen(true)}>Reviews</button></main>',
  ]) {
    const effect = code.startsWith("<main>") ? 'useEffect(() => { if (open) fetch("/api/effect"); }, [open]);' : "";
    const app = await startProject(t, { "index.html": html,
      "main.tsx": header + "function App() { const [open, setOpen] = useState(false); " + effect + " return " + code + "; }" + mount,
    }, { plugins: [storyboard()] });
    const result = await analyzeProject(app);
    const instance = result.manifest.screens[0].instances[0];
    assert.equal(instance.states.length, 1);
    const tab = instance.states[0].elements.find(({ source }) => source?.snippet.includes('role="tab"'));
    assert.match(tab?.skip, /effect|ancestor/i);
  }
});

test("uses only synthetic image inputs and local search state; blocks camera and write handlers", async (t) => {
  const requests = [];
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": header + `
function App() {
  const [file, setFile] = useState<File | null>(null);
  const [query, setQuery] = useState("");
  return <main>
    <input type="file" accept="image/png" aria-label="Choose image" onChange={e => setFile(e.target.files?.[0] ?? null)} />
    <input type="file" accept="image/png" capture="environment" aria-label="Camera" onChange={e => setFile(e.target.files?.[0] ?? null)} />
    <input type="search" aria-label="Search" onChange={e => setQuery(e.target.value)} />
    <input type="file" accept="image/png" aria-label="Upload now" onChange={e => fetch("/api/upload", {method:"POST", body:e.target.files?.[0]})} />
    {file && <section role="dialog"><h2>Image preview</h2><p>{file.name}</p><button onClick={() => setFile(null)}>Close preview</button></section>}
    {query && <button>Search result branch</button>}
  </main>;
}
` + mount,
  }, { plugins: [storyboard(), { name: "reject-writes", configureServer(server) {
    server.middlewares.use((request, response, next) => {
      if (!request.url.startsWith("/api/")) return next();
      requests.push(request.method);
      response.end("unexpected");
    });
  } }] });
  const result = await analyzeProject(app);
  const states = result.manifest.screens[0].instances[0].states;
  assert.ok(states.some(s => s.heading === "Image preview"));
  assert.ok(states.some(s => s.elements.some(e => e.name === "Search result branch")));
  assert.ok(result.manifest.exploration.events.some(e => e.name === "Choose image" && e.status === "verified"));
  assert.ok(result.manifest.exploration.events.some(e => e.name === "Camera" && e.status === "blocked"));
  assert.ok(result.manifest.exploration.events.some(e => e.name === "Upload now" && e.status === "blocked"));
  assert.deepEqual(requests, []);
});

test("explores new controls behind repeated menu items and follows a guarded sheet back to its source", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({ maxDataActionsPerFrame: 2, maxDataDepth: 3, maxNodes: 10 }),
    "main.tsx": header + `
function App() {
  const [tab, select] = useState("A"), [open, show] = useState(false);
  return <main>
    <nav>{["A","B","C"].map(item => <button key={item} role="tab" aria-selected={item === tab} onClick={() => select(item)}>{item}</button>)}</nav>
    <h1>{tab}</h1>
    <button onClick={() => show(true)}>Filters</button>
    {open && <section role="dialog" aria-modal="true" onClick={e => {
      e.stopPropagation();
      if (e.target === e.currentTarget) show(false);
    }}>
      <button onClick={() => show(false)}>Close filters</button>
      <button onClick={() => fetch("/delete", {method:"DELETE"})}>Delete</button>
    </section>}
  </main>;
}
` + mount,
  }, { plugins: [storyboard()] });
  const { manifest } = await analyzeProject(app);
  const open = manifest.transitions.find(edge => edge.label === "Filters" && edge.from.stateId === "initial");
  assert.ok(open, "menu items exhausted the frame budget");
  for (const label of ["B", "C"]) assert.ok(manifest.transitions.some(edge => edge.label === label), label);
  const close = manifest.transitions.find(edge => edge.label === "Close filters" && edge.from.stateId === open.to.stateId);
  assert.deepEqual(close?.to, open.from);
  assert.ok(!manifest.transitions.some(edge => edge.label === "Delete"));
});

test("replays different toggle choices rendered by the same JSX declaration", async t => {
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({ maxStateDepth: 1, maxDataActionsPerFrame: 3 }),
    "main.tsx": header + `
function App() {
  const [choice, select] = useState("");
  return <main>{["Mon", "Tue", "Wed"].map(day =>
    <button key={day} aria-pressed={day === choice} onClick={() => select(day)}>{day}</button>
  )}</main>;
}
` + mount,
  }, { plugins: [storyboard()] });
  const { manifest } = await analyzeProject(app);
  const edges = manifest.transitions.filter(edge => edge.from.stateId === "initial" && edge.trigger === "element-click");
  assert.deepEqual(edges.map(edge => edge.label).sort(), ["Mon", "Tue", "Wed"]);
  assert.equal(new Set(edges.map(edge => edge.to.stateId)).size, 3);
});
