import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

test("groups matching BrowserRouter instances and leaves dynamic declarations separate", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "unmounted.tsx": 'import React from "react"; import {Routes,Route} from "react-router"; export const Unmounted = <Routes><Route path="/unlisted/:name" element={<h1>Unused</h1>}/></Routes>;',
    "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route as AppRoute, Routes, useParams } from "react-router";
const unknown = "/unlisted/:name";
function Detail() { return <h1>Place {useParams().id ?? useParams().name}</h1>; }
createRoot(document.getElementById("root")!).render(
  <BrowserRouter><Routes>
    <AppRoute path="/places/:id" element={<Detail />} />
    <AppRoute path={unknown} element={<Detail />} />
  </Routes></BrowserRouter>
);`,
  });
  const run = await analyzeProject(app, "--start-url", "/places/42", "--start-url", "/places/73", "--start-url", "/unlisted/a", "--start-url", "/unlisted/b");
  const grouped = run.manifest.screens.find((screen) => screen.pathname === "/places/:id");
  assert.deepEqual(grouped.instances.map(({ params }) => params), [{ id: "42" }, { id: "73" }]);
  assert.equal(new Set(grouped.instances.map(({ states }) => states[0].capture.file)).size, 2);
  const unknown = run.manifest.screens.filter((screen) => screen.pathname.startsWith("/unlisted/"));
  assert.equal(unknown.length, 2);
  assert.ok(unknown.every(({ routing }) => routing.reason.includes("statically")));
  await app.vite.close();
  const viewer = await openViewer(t, run.directory);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(viewer);
  await page.getByRole("button", { name: "Open screen /places/:id · /places/73", exact: true }).click();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  await page.getByText("id = 73", { exact: true }).waitFor();
  assert.match(await page.getByRole("img", { name: "Full capture of /places/:id" }).getAttribute("src"), /screen-2/);
});
