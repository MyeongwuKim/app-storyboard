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
  await page.getByRole("button", { name: "로직 보기" }).click();
  await page.getByText("JSX", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Flow", exact: true }).click();
  await page.getByRole("button", { name: "Select on image: Continue below", exact: true }).click();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  await page.getByRole("img", { name: "Full capture of /details", exact: true }).waitFor();
});
