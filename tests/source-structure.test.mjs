import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { coverageReport } from "@app-storyboard/core/exploration-stats";
import { coversDeclaredRoute } from "@app-storyboard/core/source-relations";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));

test("recognizes a concrete entry backed by the same dynamic route declaration", () => {
  const evidence = { file: "Routes.tsx", line: 8, quote: '"/exhibits/:id"' };
  const declaration = { path: "/exhibits/:id", evidence };
  const target = { kind: "route", path: "/exhibits/atlas?tab=notes", evidence: [{ ...evidence, quote: '<Route path="/exhibits/:id"' }] };
  assert(coversDeclaredRoute(target, declaration));
  assert(!coversDeclaredRoute({ ...target, path: "/exhibits" }, declaration));
  assert(!coversDeclaredRoute({ ...target, evidence: [{ ...evidence, line: 10 }] }, declaration));
});

test("keeps the source hierarchy before replay and opens screen and element graphs on a read-only board", async (t) => {
  const files = {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({ readiness: { screens: [{ path: "/", visible: ["h1"], useConfiguredEntry: true }] } }),
    "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./tsconfig.app.json" }] }),
    "tsconfig.app.json": JSON.stringify({ compilerOptions: { paths: { "@work/*": ["./src/*"] } }, include: ["src", "main.tsx"] }),
    "src/usePlace.ts": `export function usePlace() { return 'Pier'; }`,
    "src/Card.tsx": `import React from 'react'; export function Card({ place }) { return <p>{place}</p>; }`,
    "main.tsx": `import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router';
import { usePlace } from '@work/usePlace';
import { Card } from './src/Card';
function Workshop() {
  const place = usePlace();
  const [open, setOpen] = useState(false);
  return <main><h1>Workshop</h1><Card place={place} />
    <button id="open" onClick={() => setOpen(true)}>Open exhibit</button>
    {open && <section id="exhibit" role="dialog"><h2>Exhibit</h2></section>}
    {open && false && <section id="restricted"><h2>Restricted detail</h2></section>}
  </main>;
}
createRoot(document.querySelector('#root')).render(<BrowserRouter><Routes><Route path="/" element={<Workshop />} /></Routes></BrowserRouter>);`,
  };
  const app = await startProject(t, files, { plugins: [storyboard(), { name: "work-alias", config: ({ root }) => ({
    resolve: { alias: { "@work/usePlace": join(root, "src/usePlace.ts") } },
  }) }] });
  const lines = files["main.tsx"].split("\n");
  const evidence = (quote) => ({ file: "main.tsx", line: lines.findIndex((line) => line.includes(quote)) + 1, quote });
  const condition = (selector) => ({ visible: [selector], hidden: [], text: [] });
  const target = (id, title, kind, path, parentId, selector, quote) => ({ id, title, kind, path, parentId, group: "Exhibit visits",
    requiresAuth: false, preconditions: [], expect: condition(selector), evidence: [evidence(quote)] });
  const plan = {
    schemaVersion: 1, projectPath: app.project, app: { summary: "Exhibit app", devScript: null, stack: [] },
    inventory: { skillHash: "fixture", fingerprint: "fixture", files: Object.keys(files).map((path) => ({ path, status: "analyzed", bytes: files[path].length })) },
    targets: [target("home", "Workshop", "route", "/", null, "#unmounted-skeleton", '<Route path="/"'),
      target("open", "Exhibit", "overlay", null, "home", "#exhibit", 'id="exhibit"'),
      target("open-alias", "Exhibit alias", "overlay", null, "home", "#exhibit", 'id="exhibit"'),
      target("restricted", "Restricted detail", "state", null, "open", "#restricted", 'id="restricted"')],
    scenarios: [{ id: "open-exhibit", startUrl: "/", requiresAuth: false,
      steps: [{ targetId: "open", selector: "#open", label: "Open exhibit", expect: { ...condition("#exhibit"), url: null } }] }],
    journeys: [{ name: "Visit an exhibit", goal: "Inspect the exhibit", steps: [
      { from: "home", to: "open", label: "Open exhibit", role: "primary", evidence: evidence('id="open"') },
      { from: "open", to: "restricted", label: "Inspect restricted detail", role: "primary", evidence: evidence('id="restricted"') },
    ] }], diagnostics: [], fixtures: [],
  };
  const planFile = join(app.project, "plan.json");
  await writeFile(planFile, JSON.stringify(plan));
  const run = await analyzeProject(app, "--plan", planFile);
  const saved = JSON.parse(await readFile(join(run.directory, "plan.json"), "utf8"));
  const { structure } = run.manifest.discovery;
  assert.deepEqual(structure, saved.structure);
  assert(structure.files["main.tsx"].includes("src/usePlace.ts"));
  assert(structure.nodes.some(({ name, kind }) => name === "usePlace" && kind === "hook"));
  assert(structure.relations.some(({ kind, provenance }) => kind === "passes" && provenance === "source"));
  assert.equal(structure.screens["open-alias"].duplicateOf, "open");
  assert.deepEqual(coverageReport(run.manifest).primary, { label: "App targets", done: 2, total: 3 });
  assert.equal(run.manifest.discovery.targets.find(({ id }) => id === "restricted").status, "unattempted");
  assert.equal(run.manifest.discovery.targets.find(({ id }) => id === "home").status, "captured");
  assert(run.manifest.transitions.some(({ label, trigger }) => label === "Open exhibit" && trigger === "scenario-click"));

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(await openViewer(t, run.directory));
  const root = page.locator('.screen-frame[data-variant="false"]').filter({ has: page.getByText("/", { exact: true }) })
    .getByRole("button", { name: /^Open screen/ });
  await root.waitFor();
  const flowNode = root.locator("xpath=ancestor::*[contains(@class,'react-flow__node')][1]");
  // React Flow가 측정한 크기를 나중에 넣어도 드래그 전후의 캔버스 위치는 같아야 한다.
  const position = await flowNode.evaluate(node => node.style.transform);
  assert.match(position, /^translate/);
  const box = await root.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 90, box.y + 85, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.press("Delete");
  assert.equal(await flowNode.evaluate(node => node.style.transform), position);
  await root.click();
  const details = page.locator("aside.capture-detail");
  await details.getByRole("heading", { name: "Screen code flow" }).waitFor();
  await details.getByRole("button", { name: /usePlace.*hook/ }).click();
  await details.getByLabel("Selected source location").getByText(/src\/usePlace.ts:1:/).waitFor();
  await page.getByRole("button", { name: "Inspect board element: Open exhibit", exact: true }).click();
  await details.getByRole("heading", { name: "Element code flow" }).waitFor();
  await details.getByRole("button", { name: /setOpen.*state/ }).waitFor();
  assert.equal(await page.locator(".candidate-frame").count(), 0);
  await page.getByRole("button", { name: "Open screen Exhibit", exact: true }).click();
  await details.getByRole("button", { name: /^States/ }).click();
  await details.getByRole("button", { name: /Restricted detail.*unattempted/ }).click();
  await details.getByRole("heading", { name: "Restricted detail" }).waitFor();
  await details.getByText("Entry conditions", { exact: true }).waitFor();
  await details.getByRole("button", { name: "Code flow", exact: true }).click();
  await details.getByRole("heading", { name: "Screen code flow" }).waitFor();
});

test("replays a cross-file graph edge and shows its same-URL detail on the board", async (t) => {
  const files = {
    "index.html": html,
    "Card.tsx": `import React from "react";
export function Card({ onOpen }) {
  return <button id="pick" onClick={() => onOpen("atlas")}>Atlas</button>;
}`,
    "main.tsx": `import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { Card } from "./Card";
function Shelf() {
  const [selected, setSelected] = useState("");
  const [filtered, setFiltered] = useState(false);
  const openCard = (id) => setSelected(id);
  return <main><h1>Shelf</h1><Card onOpen={openCard} /><a href="/ambient">Ambient link</a>
    <button id="filter" onClick={() => setFiltered(true)}>Filter</button>
    {filtered && <p id="filtered">Filtered</p>}
    {selected && <section role="dialog" id="details"><h2>Atlas details</h2></section>}
    {false && <section id="unavailable">Unavailable exhibit</section>}
  </main>;
}
createRoot(document.getElementById("root")).render(<Shelf />);`,
  };
  const app = await startProject(t, files, { plugins: [storyboard()] });
  const evidence = (file, quote) => ({ file, line: files[file].split("\n").findIndex((line) => line.includes(quote)) + 1, quote });
  const expect = (selector) => ({ visible: selector ? [selector] : [], hidden: [], text: [] });
  const entry = evidence("main.tsx", "function Shelf()");
  const tap = evidence("Card.tsx", 'onClick={() => onOpen("atlas")}');
  const popup = evidence("main.tsx", 'role="dialog" id="details"');
  const filter = evidence("main.tsx", 'id="filtered"');
  const unavailable = evidence("main.tsx", 'id="unavailable"');
  const target = (id, title, kind, source, selector) => ({ id, title, kind, group: "Shelf", parentId: id === "shelf" ? null : "shelf",
    path: id === "shelf" ? "/" : null, requiresAuth: false, preconditions: [], expect: expect(selector), evidence: [source] });
  const scenario = (id, targetId, selector, destination, label) => ({ id, startUrl: "/", requiresAuth: false,
    steps: [{ targetId, selector, label, expect: { ...expect(destination), url: "/" } }] });
  const transition = (to, label, surface, source, replay, reason = null) => ({
    from: "shelf", to, label, surface, evidence: [source], operations: [],
    event: { component: "Card", event: "onClick", handler: "openCard", arguments: ["atlas"] },
    flow: [{ name: "Card onClick", kind: "event", evidence: source }], scenario: replay, reason,
  });
  const summary = {
    app: { summary: "Fixture shelf", stack: ["React"], devScript: null },
    files: Object.keys(files).map((file) => ({ path: file, summary: "Fixture source", evidence: evidence(file, files[file].split("\n")[0]) })),
    targets: [target("shelf", "Shelf", "route", entry, "h1")], scenarios: [], fixtures: [],
  };
  const integrated = { reviewed: ["shelf"], targets: [
    target("detail", "Atlas details", "overlay", popup, "#details"),
    target("filtered", "Filter selected", "state", filter, "#filtered"),
    target("unavailable", "Unavailable exhibit", "overlay", unavailable, "#unavailable"),
  ], transitions: [
    { ...transition("detail", "Open Atlas", "screen", tap, scenario("read-atlas", "detail", "#pick", "#details", "Open Atlas")),
      flow: [
        { name: "Card onClick", kind: "event", evidence: tap },
        { name: "Card onOpen", kind: "prop", evidence: evidence("main.tsx", "onOpen={openCard}") },
        { name: "openCard sets selected", kind: "state", evidence: evidence("main.tsx", "const openCard") },
        { name: "Atlas dialog", kind: "component", evidence: popup },
      ] },
    transition("filtered", "Set filter", "state", filter, scenario("filter", "filtered", "#filter", "#filtered", "Set filter")),
    transition("unavailable", "Open unavailable exhibit", "screen", unavailable, null, "The destination is behind a disabled fixture flag."),
  ] };
  const agentDirectory = join(app.project, ".app-storyboard");
  await mkdir(agentDirectory);
  const agent = join(agentDirectory, "agent.cjs");
  await writeFile(agent, `#!/usr/bin/env node
const fs = require("node:fs");
const input = fs.readFileSync(0, "utf8");
const answer = input.includes("Mode: integrate") ? ${JSON.stringify(integrated)} : ${JSON.stringify(summary)};
fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], JSON.stringify(answer));`);
  await chmod(agent, 0o700);
  const { stdout, stderr } = await exec(process.execPath, [cli, "discover"],
    { cwd: app.project, env: { ...process.env, APP_STORYBOARD_CODEX: agent } });
  const file = stdout.trim();
  const plan = JSON.parse(await readFile(file, "utf8"));
  assert.equal(plan.structure.relationshipAnalysis.status, "complete", stderr);
  const edge = plan.structure.transitions.find(({ from, to, surface }) => from === "shelf" && to === "detail" && surface === "screen");
  assert.equal(edge.replay[0].steps[0].transitionId, edge.id);
  assert.equal(edge.execution.status, "planned");
  assert.equal(edge.event.handler, "openCard");
  await writeFile(file, JSON.stringify({ ...plan, scenarios: [] }));

  const { directory, manifest } = await analyzeProject(app, "--plan", file, "--plan-only");
  assert(!manifest.transitions.some(({ trigger }) => trigger !== "scenario-click"));
  assert(!manifest.screens.some(({ pathname }) => pathname === "/ambient"));
  const observed = manifest.transitions.find(({ transitionId }) => transitionId === edge.id);
  assert.equal(observed.from.instanceId, observed.to.instanceId);
  assert.notEqual(observed.from.stateId, observed.to.stateId);
  assert.equal(manifest.discovery.structure.transitions.find(({ id }) => id === edge.id).execution.status, "verified");
  const unresolved = manifest.discovery.structure.transitions.find(({ to, surface }) => to === "unavailable" && surface === "screen");
  assert.equal(unresolved.execution.reason, "The destination is behind a disabled fixture flag.");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(await openViewer(t, directory));
  await page.getByRole("button", { name: "Open screen Atlas details", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: /Open screen Filter selected/ }).count(), 0);
  assert.equal(await page.locator(".candidate-frame").getByText("Unavailable exhibit", { exact: true }).count(), 0);
  await page.locator('.edge-label[data-observed="true"][title="Open Atlas"]').waitFor();
  await page.getByText("Source discovery", { exact: true }).click();
  await page.locator('details[aria-label="Source discovery"]').getByText("The destination is behind a disabled fixture flag.", { exact: true }).waitFor();
});
