import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { captureStoryboard } from "@app-storyboard/core/capture";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";
import { dataTargetsFromRun } from "../packages/cli/dist/data-discovery.js";
import { resolveCaptureOptions, resolveProjectSettings } from "../packages/cli/dist/config.js";

test("follows representative data cards through their real callbacks, detail reads and subsequent navigation", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "card.tsx": `import React, { memo } from "react";
const Card = memo(function Card({ item, onOpen }) {
  return <article role="button" tabIndex={0} data-state={item.status} onClick={() => onOpen(item)}>
    <h2>{item.name}</h2>
  </article>;
});
export default Card;`,
    "main.tsx": `import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes, useNavigate, useParams } from "react-router";
import Card from "./card";
function List() {
  const [rows, setRows] = useState([]);
  const [selected, select] = useState(null);
  const [detail, setDetail] = useState(null);
  const navigate = useNavigate();
  useEffect(() => { fetch("/api/items").then(r => r.json()).then(setRows); }, []);
  useEffect(() => {
    if (!selected) return;
    fetch("/api/item/" + selected.id).then(r => r.json()).then(setDetail).catch(() => {});
  }, [selected]);
  const open = (row) => select(row);
  const close = () => { select(null); setDetail(null); };
  return <main><h1>Library</h1>
    {rows.map((item) => <Card key={item.id} item={item} onOpen={open} />)}
    {detail && <section role="dialog"><h2>{detail.title}</h2>
      <button onClick={() => navigate("/read/" + detail.id)}>Read chapter</button>
      <button onClick={close}>Close details</button>
      <button onClick={() => { select(null); fetch("/api/delete", { method: "POST" }); }}>Delete volume</button>
    </section>}
  </main>;
}
function Reader() { const { id } = useParams(); return <main><h1>Reading {id}</h1></main>; }
createRoot(document.getElementById("root")).render(<BrowserRouter><Routes>
  <Route path="/" element={<List/>}/><Route path="/read/:id" element={<Reader/>}/>
</Routes></BrowserRouter>);`,
    "app-storyboard.config.json": JSON.stringify({
      maxNodes: 20,
      readiness: { screens: [{ path: "/", visible: ['article:has-text("First volume")'] }] },
      network: { mocks: [
        { url: "/api/items", json: [{ id: "first", name: "First volume", status: "available" },
          { id: "second", name: "Second volume", status: "available" },
          { id: "archived", name: "Archived volume", status: "archived" },
          { id: "missing", name: "Unconfigured volume", status: "unconfigured" }] },
        ...["first", "second", "archived"].map((id) => ({ url: "/api/item/" + id, json: { id, title: "Details for " + id } })),
      ] },
    }),
  }, { plugins: [storyboard()] });

  const file = join(app.project, "plan.json");
  const entry = { id: "library", title: "Library", kind: "route", group: null, parentId: null, path: "/", requiresAuth: false,
    preconditions: [], expect: { visible: [], hidden: [], text: ["Library"] }, evidence: [] };
  await writeFile(file, JSON.stringify({ schemaVersion: 1, projectPath: app.project, app: { summary: "", stack: [], devScript: null },
    inventory: { skillHash: "", fingerprint: "", files: [] }, targets: [entry], scenarios: [], fixtures: [], diagnostics: [] }));
  const { manifest, directory } = await analyzeProject(app, "--plan", file);
  const collection = manifest.screens.find(({ pathname }) => pathname === "/");
  const root = collection.instances[0].states.find(({ id }) => id === "initial");
  const details = manifest.transitions.filter(({ from, trigger }) => from.stateId === "initial" && from.screenId === collection.id && trigger === "element-click");
  assert.deepEqual(details.map(({ label }) => label).sort(), ["Archived volume", "First volume"]);
  const first = details.find(({ label }) => label === "First volume");
  const opened = collection.instances[0].states.find(({ id }) => id === first.to.stateId);
  assert.equal(opened.heading, "Details for first");
  assert.ok(opened.network.responses.some(({ url, source }) => new URL(url).pathname === "/api/item/first" && source === "mock"));
  const item = root.elements.find(({ id }) => id === first.elementId);
  assert.ok(item.callGraph.nodes.some(({ name }) => name === "open"));
  assert.ok(item.callGraph.edges.some(({ relation }) => relation === "prop-callback"));
  const chapter = manifest.transitions.find(({ from, label }) => from.stateId === opened.id && label === "Read chapter");
  assert.ok(chapter);
  assert.equal(chapter.dataEvent, "route");
  assert.equal(manifest.screens.find(({ id }) => id === chapter.to.screenId).instances[0].states[0].heading, "Reading first");
  assert.ok(!manifest.transitions.some(({ label }) => label === "Delete volume"));
  assert.ok(!manifest.screens.some(({ instances }) => instances.some(({ url }) => new URL(url).pathname === "/read/second")));
  assert.ok(manifest.diagnostics.some(({ code, message }) => code === "data-dependency" && message === "/api/item/missing"));
  assert.deepEqual(dataTargetsFromRun(manifest), ["library"]);
  const unresolved = manifest.exploration.events.find(({ name }) => name === "Unconfigured volume");
  assert.equal(unresolved?.cause, "data");

  const flags = { project: app.project };
  const options = resolveCaptureOptions(flags, app.project, await resolveProjectSettings(flags, app.project), app.url);
  options.network.mocks.push({ url: "/api/item/missing", method: "GET", status: 200, json: { id: "missing", title: "Recovered details" } });
  const continued = await captureStoryboard({ ...options, discovery: manifest.discovery, reuse: { directory, run: manifest } });
  const resumed = JSON.parse(await readFile(join(continued.directory, "result.json"), "utf8"));
  assert.equal(resumed.exploration.events.find(({ id }) => id === unresolved.id)?.status, "verified");
  assert.ok(resumed.screens.some(({ instances }) => instances.some(({ states }) => states.some(({ heading }) => heading === "Recovered details"))));

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(await openViewer(t, directory));
  await page.getByRole("button", { name: /Open screen \/read\// }).waitFor();
  await page.getByRole("button", { name: "Open screen /", exact: true }).click();
  await page.getByRole("button", { name: "Inspect board element: First volume", exact: true }).click();
  await page.getByRole("heading", { name: "Element code flow", exact: true }).waitFor();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  const destination = page.getByRole("region", { name: "Observed item destination" });
  await destination.getByRole("button", { name: /Details for first/ }).click();
  await page.getByRole("heading", { name: "Details for first", exact: true }).waitFor();
});
