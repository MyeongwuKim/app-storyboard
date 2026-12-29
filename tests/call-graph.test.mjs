import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

test("captures cross-module calls, cycles and external boundaries without executing the handler", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
import { inspect as check } from "./first";
function handle() { check(); }
createRoot(document.getElementById("root")!).render(<button onClick={handle}>Inspect</button>);`,
    "first.ts": `import { next } from "./second";
export function inspect() { next(); }`,
    "second.ts": `import { inspect } from "./first";
import { createElement } from "react";
export function next() { inspect(); createElement("span"); go(location.pathname); }
declare const go: (href: string) => void;`,
  }, { plugins: [storyboard()] });
  const result = await analyzeProject(app);
  const state = result.manifest.screens[0].instances[0].states[0];
  const graph = state.elements[0].callGraph;
  const names = new Map(graph.nodes.map((node) => [node.id, node.name]));
  assert.deepEqual(graph.edges.slice(0, 3).map(({ from, to, location }) =>
    [names.get(from), names.get(to), location.file, location.line]), [
    ["handle", "inspect", "main.tsx", 4],
    ["inspect", "next", "first.ts", 2],
    ["next", "inspect", "second.ts", 3],
  ]);
  assert.ok(graph.nodes.some((node) => node.name === "createElement" && /External/.test(node.reason)));
  assert.ok(graph.nodes.some((node) => node.name === "go" && /Unresolved/.test(node.reason)));
  assert.deepEqual(result.manifest.transitions, []);
  await writeFile(join(app.project, "first.ts"), "export function inspect() {}");
  await app.vite.close();

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(await openViewer(t, result.directory));
  await page.getByRole("button", { name: "Open screen /", exact: true }).click();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  await page.getByRole("button", { name: "Elements", exact: true }).click();
  await page.getByRole("button", { name: "Inspect", exact: true }).click();
  await page.getByRole("button", { name: "Show logic" }).click();
  await page.getByText("inspect → next", { exact: true }).click();
  await page.getByText("Call site · first.ts:2:29", { exact: true }).waitFor();
  await page.getByText("next()", { exact: true }).first().waitFor();
});
