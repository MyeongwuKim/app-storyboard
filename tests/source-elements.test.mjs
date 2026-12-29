import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { captureStoryboard } from "@app-storyboard/core/capture";
import { build } from "vite";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";
import { resolveCaptureOptions, resolveProjectSettings } from "../packages/cli/dist/config.js";

const source = `import React from "react";
import { createRoot } from "react-dom/client";
function inspect() { return "ready"; }
createRoot(document.getElementById("root")!).render(<button onClick={inspect}>Inspect berth</button>);`;

test("replays forwarded hook callbacks while leaving a write unexecuted", async (t) => {
  const app = await startProject(t, { "index.html": html, "main.tsx": `
import React, { useState, useRef } from "react";
import { createRoot } from "react-dom/client";
function usePanel() {
  const [open, setOpen] = useState(false);
  const [ready, setReady] = useState(false);
  const opener = useRef(null);
  function reveal() {
    opener.current = true;
    setReady(true);
    setOpen(current => !current);
  }
  return { reveal, open, ready };
}
function Trigger({ invoke, label }) {
  return <button aria-label={label} onClick={() => { if (invoke) invoke(); }}><svg aria-hidden="true"/></button>;
}
function Heading({ actions }) { return <header>{actions}</header>; }
function Header({ onOpen }) { return <Heading actions={<Trigger label="Open panel" invoke={onOpen}/>}/>; }
function AnotherHeader() {
  return <Heading actions={<Trigger label="External action" invoke={() => fetch("/write", { method: "POST" })}/>}/>;
}
function App() {
  const { reveal: openPanel, open, ready } = usePanel();
  const [next, step] = useState(false);
  return <main><h1>Home</h1><Header onOpen={openPanel}/>
    <button onClick={() => { void fetch("/write", { method: "POST" }); }}>Submit changes</button>
    {open && ready && <section role="dialog"><h2>Panel</h2>
      <button onClick={() => step(true)}>Continue panel</button>
      {next && <section role="dialog"><h2>Next panel</h2></section>}
    </section>}
  </main>;
}
createRoot(document.getElementById("root")).render(<App/>);
` }, { plugins: [storyboard()] });
  const { manifest } = await analyzeProject(app);
  const first = manifest.exploration.events.find(({ name }) => name === "Open panel");
  assert.equal(first?.status, "verified", first?.reason);
  const root = manifest.screens[0].instances[0].states[0];
  const button = root.elements.find(({ name }) => name === "Open panel");
  assert.ok(button.callGraph.nodes.some(({ name }) => name === "reveal"));
  assert.ok(button.callGraph.nodes.some(({ name, kind }) => name === "setOpen" && kind === "state-update"));
  assert.ok(manifest.exploration.events.some(({ name, status, from }) =>
    name === "Continue panel" && status === "verified" && from.stateId === first.to.stateId));
  assert.ok(manifest.exploration.events.some(({ name, status }) => name === "Submit changes" && status === "blocked"));

  const flags = { project: app.project };
  const options = resolveCaptureOptions(flags, app.project, await resolveProjectSettings(flags, app.project), app.url);
  const reviewed = await captureStoryboard({ ...options, focused: { roots: options.startUrls, profiles: new Set() } });
  const focused = JSON.parse(await readFile(join(reviewed.directory, "result.json"), "utf8"));
  assert.ok(focused.exploration.events.some(({ name, status }) => name === "Continue panel" && status === "verified"));
});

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
  await page.getByRole("button", { name: "Show logic" }).click();
  await page.getByText("main.tsx:4", { exact: true }).waitFor();
  await page.getByText("main.tsx:3", { exact: true }).waitFor();
});
