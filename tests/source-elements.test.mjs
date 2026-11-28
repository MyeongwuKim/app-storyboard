import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { build } from "vite";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

const source = `import React from "react";
import { createRoot } from "react-dom/client";
function inspect() { return "ready"; }
createRoot(document.getElementById("root")!).render(<button onClick={inspect}>Inspect berth</button>);`;

test("links development DOM elements to real JSX and handler source", async (t) => {
  const app = await startProject(t, { "index.html": html, "main.tsx": source }, { plugins: [storyboard()] });
  const captured = await analyzeProject(app);
  const [element] = captured.manifest.screens[0].instances[0].states[0].elements;
  assert.equal(element.name, "Inspect berth");
  assert.equal(element.source.file, "main.tsx");
  assert.equal(element.source.line, 4);
  assert.equal(element.handler.line, 3);
  assert.equal(await readFile(join(app.project, "main.tsx"), "utf8"), source);
  const production = await build({ root: app.project, configFile: false, plugins: [storyboard()], build: { write: false } });
  assert.ok(production.output.every((chunk) => chunk.type !== "chunk" || !chunk.code.includes("data-app-storyboard-source")));

  const without = await startProject(t, { "index.html": html, "main.tsx": source });
  const plain = await analyzeProject(without);
  assert.match(plain.manifest.screens[0].instances[0].states[0].elements[0].reason, /not instrumented/);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(await openViewer(t, captured.directory));
  await page.getByRole("button", { name: "Open screen /", exact: true }).click();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  await page.getByRole("button", { name: "Elements", exact: true }).click();
  await page.getByRole("button", { name: "Inspect berth", exact: true }).click();
  await page.getByRole("button", { name: "로직 보기" }).click();
  await page.getByText("main.tsx:4", { exact: true }).waitFor();
  await page.getByText("main.tsx:3", { exact: true }).waitFor();
});
