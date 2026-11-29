import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

test("puts a real popup and its next screen on the board with observed action labels", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({
      viewport: "mobile",
      network: { mocks: [{ url: "/mock", json: { name: "Pier" } }] },
      scenarios: [{ name: "Find a pier", startUrl: "/", steps: [
        { selector: "#search", label: "Open search", expect: { visible: ["#results"] } },
        { selector: "#results", label: "View pier", expect: { url: "/details", visible: ["h1"] } },
      ] }],
    }),
    "main.tsx": `import React, { useState } from "react";
import { createRoot } from "react-dom/client";
function Home() {
  const [results, setResults] = useState("");
  return <main><h1>Home</h1>
    <button id="search" onClick={() => fetch("/mock").then(r => r.json()).then(data => setResults(data.name))}>Search</button>
    {results && <div role="dialog"><h2>Search results</h2><a id="results" href="/details">{results}</a></div>}
    <a href="/elsewhere">Elsewhere</a>
  </main>;
}
createRoot(document.getElementById("root")!).render(location.pathname === "/" ? <Home /> : <h1>{location.pathname === "/details" ? "Pier detail" : "Elsewhere"}</h1>);`,
  }, { plugins: [storyboard()] });
  const run = await analyzeProject(app);
  const transitions = run.manifest.transitions.filter(({ trigger }) => trigger === "scenario-click");
  assert.deepEqual(transitions.map(({ label }) => label), ["Open search", "View pier"]);
  assert.deepEqual(transitions[0].to, transitions[1].from);
  assert.ok(run.manifest.transitions.some(({ trigger }) => trigger === "direct-url"));
  const states = run.manifest.screens[0].instances[0].states;
  assert.equal(states[1].heading, "Search results");
  assert.ok(states.every(({ readiness }) => readiness.status === "ready"));
  assert.equal(new Set(states.map(({ capture }) => capture.file)).size, 2);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(await openViewer(t, run.directory));
  await page.getByRole("button", { name: "Open screen Search results", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: /URL discovery ·/ }).count(), 0);
  assert.equal(await page.getByLabel("Source logic").count(), 0);
  await page.locator(".edge-label").filter({ hasText: "Open search" }).click();
  const details = page.getByLabel("Screen details");
  await details.getByRole("heading", { name: "Search results" }).waitFor();
  await details.getByRole("button", { name: "Information", exact: true }).click();
  await details.getByRole("region", { name: "Next screens" }).getByRole("button", { name: /View pier/ }).click();
  await details.getByRole("heading", { name: "Pier detail" }).waitFor();
  await details.getByRole("button", { name: "Close screen details" }).click();
  await page.getByRole("button", { name: "Collapse states for /", exact: true }).click();
  assert.equal(await page.getByRole("button", { name: "Open screen Search results", exact: true }).count(), 0);
  await page.getByRole("button", { name: "Expand states for /", exact: true }).click();
  await page.getByRole("button", { name: "Open screen Search results", exact: true }).waitFor();
  const ratio = await page.getByRole("button", { name: "Open screen Search results", exact: true }).locator("img")
    .evaluate((image) => image.height / image.width);
  assert.ok(Math.abs(ratio - 844 / 390) < .02);
  const cards = await page.locator(".screen-frame").evaluateAll(nodes => nodes.map(node => {
    const { left, top, right, bottom } = node.getBoundingClientRect();
    return { left, top, right, bottom };
  }));
  assert.ok(cards.every((a, index) => cards.slice(index + 1).every((b) =>
    a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top)));
});
