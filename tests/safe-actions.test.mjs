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
    assert.match(instance.states[0].elements[0].skip, /effect|ancestor/i);
  }
});
