import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

test("keeps full-page hotspots in document coordinates at web and mobile capture sizes", async (t) => {
  const app = await startProject(t, { "index.html": html, "main.tsx": `import React from "react";
import {createRoot} from "react-dom/client";
function inspect() { return true; }
createRoot(document.getElementById("root")!).render(<main>
  <button style={{position:"fixed", top:0}}>Pinned</button>
  <div style={{height:1550,background:"#eedbcc"}} />
  <button onClick={inspect}>Bottom inspection</button>
</main>);` }, { plugins: [storyboard()] });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const [preset, width, height] of [["web", 1440, 900], ["mobile", 390, 844]]) {
    await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({ viewport: preset }));
    const run = await analyzeProject(app);
    const state = run.manifest.screens[0].instances[0].states[0];
    assert.deepEqual([state.capture.width, state.capture.height], [width, height]);
    assert.equal(state.fullCapture.width, width);
    assert.ok(state.fullCapture.height > height);
    const bottom = state.elements.find(({ name }) => name === "Bottom inspection");
    assert.ok(bottom.fullBounds.y > height);
    assert.match(state.elements[0].fullPositionReason, /fixed/);
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(await openViewer(t, run.directory));
    await page.getByRole("button", { name: "Open screen /", exact: true }).click();
    await page.getByRole("button", { name: "Information", exact: true }).click();
    await page.getByRole("button", { name: "Elements", exact: true }).click();
    await page.getByRole("button", { name: "Full page", exact: true }).click();
    await page.getByRole("slider", { name: "Zoom" }).press("End");
    await page.setViewportSize({ width: 820, height: 900 });
    const image = page.getByRole("img", { name: "Full capture of /", exact: true });
    await image.evaluate((element) => element.decode());
    const hotspot = page.getByRole("button", { name: "Select on image: Bottom inspection", exact: true });
    const area = await hotspot.boundingBox();
    const display = await image.boundingBox();
    assert.ok(Math.abs(area.y - (display.y + bottom.fullBounds.y * display.height / state.fullCapture.height)) < 2);
    await hotspot.click();
    await page.getByRole("button", { name: "Show logic" }).click();
    await page.getByText("main.tsx:3", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Pinned", exact: true }).click();
    await page.getByText("A fixed, sticky, or clipped position cannot be mapped to the full page.", { exact: true }).waitFor();
    await page.close();
  }
});
