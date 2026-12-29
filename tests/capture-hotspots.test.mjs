import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

test("selects repeated DOM occurrences at scaled coordinates and follows a recorded link", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
function pick() { return "ok"; }
createRoot(document.getElementById("root")!).render(location.pathname === "/details"
  ? <h1>Details</h1>
  : <main style={{padding: 48}}>
      {[1, 2].map(n => <button key={n} onClick={pick}>Inspect {n}</button>)}
      <p><a href="/details">Details</a></p>
    </main>);`,
  }, { plugins: [storyboard()] });
  const result = await analyzeProject(app);
  const [first, second] = result.manifest.screens[0].instances[0].states[0].elements;
  assert.notEqual(first.id, second.id);
  assert.deepEqual(first.source, second.source);
  assert.deepEqual(first.handler, second.handler);
  assert.ok(first.bounds.x < second.bounds.x);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(await openViewer(t, result.directory));
  await page.getByRole("button", { name: "Open screen /", exact: true }).click();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  const image = page.getByRole("img", { name: "Full capture of /", exact: true });
  await image.evaluate((element) => element.decode());
  const secondHotspot = page.getByRole("button", { name: "Select on image: Inspect 2" });
  await page.getByRole("button", { name: "Elements", exact: true }).click();
  await secondHotspot.click();
  await page.getByRole("button", { name: "Show logic" }).click();
  await page.getByText("main.tsx:3", { exact: true }).waitFor();
  const slider = page.getByRole("slider", { name: "Zoom" });
  await slider.press("End");
  await page.setViewportSize({ width: 850, height: 900 });
  const displayed = await image.boundingBox();
  const hotspot = await secondHotspot.boundingBox();
  assert.ok(Math.abs(hotspot.x - (displayed.x + second.bounds.x / 1440 * displayed.width)) < 2);
  assert.equal(await secondHotspot.getAttribute("aria-pressed"), "true");
  await page.getByRole("button", { name: "URL discovery", exact: true }).click();
  await page.getByRole("button", { name: "Flow", exact: true }).click();
  await page.getByRole("button", { name: "Select on image: Details", exact: true }).click();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  await page.getByRole("img", { name: "Full capture of /details", exact: true }).waitFor();
});
