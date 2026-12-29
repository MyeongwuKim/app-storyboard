import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { storyboard } from "@app-storyboard/vite-plugin";
import { html, startProject } from "./support/project.mjs";
import { recoverEntries } from "../packages/cli/dist/entry-recovery.js";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));

async function analyzeEntry(t, visible, text) {
  const main = `import React, { useState } from "react";
import { createRoot } from "react-dom/client";
function App() {
  const [open, setOpen] = useState(false);
  return <main className="shell"><h1>Library</h1>
    <button aria-haspopup="dialog" onClick={() => setOpen(true)}>Inspect</button>
    {open && <section id="inspection" role="dialog"><h2>Inspection</h2></section>}
  </main>;
}
createRoot(document.getElementById("root")).render(<App />);`;
  const app = await startProject(t, { "index.html": html, "main.tsx": main }, { plugins: [storyboard()] });
  const evidence = (line) => ({ file: "main.tsx", line, quote: main.split("\n")[line - 1].trim() });
  const target = (id, line, selector) => ({ id, title: id, kind: id === "home" ? "route" : "overlay",
    path: id === "home" ? "/" : null, parentId: id === "home" ? null : "home", group: null, requiresAuth: false,
    preconditions: [], expect: { visible: [selector], hidden: [], text: [] }, evidence: [evidence(line)] });
  const plan = { schemaVersion: 1, projectPath: app.project, app: { summary: "", stack: [], devScript: null },
    inventory: { skillHash: "", fingerprint: "", files: [] }, targets: [target("home", 5, "h1"), target("inspection", 7, "#inspection")],
    journeys: [{ name: "Inspect", goal: "Inspect a book", steps: [
      { from: "home", to: "inspection", label: "Inspect", role: "primary", evidence: evidence(6) },
    ] }], scenarios: [], fixtures: [], diagnostics: [] };
  plan.targets[1].expect = { visible, hidden: [], text };
  const file = join(app.project, "plan.json");
  await writeFile(file, JSON.stringify(plan));
  const agent = join(app.project, ".app-storyboard", "fixture-agent.cjs");
  await mkdir(join(app.project, ".app-storyboard"), { recursive: true });
  await writeFile(agent, `#!/usr/bin/env node
const fs = require("node:fs");
fs.readFileSync(0);
fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1],
  JSON.stringify({ reviewed: ["home"], targets: [], transitions: [] }));`, { mode: 0o700 });
  const { stdout } = await exec(process.execPath, [cli, "analyze", "--plan", file, "--server-url", app.url,
    "--no-view", "--guest", "--max-passes", "3"], { cwd: app.project, env: { ...process.env, APP_STORYBOARD_CODEX: agent } });
  return JSON.parse(await readFile(join(stdout.trim(), "result.json")));
}

test("analyze replays a missing source-backed entry and verifies its destination without agent suggestions", async (t) => {
  const result = await analyzeEntry(t, ["#inspection"], ["Inspect"]);
  const destination = result.discovery.targets.find(({ id }) => id === "inspection");
  assert.equal(destination.status, "captured", destination.reason);
  const edge = result.discovery.structure.transitions.find(({ role }) => role === "primary");
  assert.equal(edge.execution.status, "verified");
  assert.deepEqual(edge.replay[0].steps[0].expect.visible, ["#inspection"]);
  assert.deepEqual(result.transitions.find(({ transitionId }) => transitionId === edge.id).to, destination.endpoint);
  assert.equal(result.transitions.length, 1, "verification must not duplicate the original click");
  assert.equal(result.discovery.feedback.passes.length, 2);
});

test("a recovered same-URL action cannot verify a different overlay using an existing shell or button label", async (t) => {
  const result = await analyzeEntry(t, ["#root", ".shell"], ["Inspect"]);
  const destination = result.discovery.targets.find(({ id }) => id === "inspection");
  const edge = result.discovery.structure.transitions.find(({ role }) => role === "primary");
  assert.equal(destination.status, "incomplete");
  assert.match(destination.reason, /already visible/);
  assert.equal(edge.execution.status, "failed");
  assert.equal(result.transitions.some(({ transitionId }) => transitionId === edge.id), false);
});

test("a recovered same-URL action can use exact text that appears after the click", async (t) => {
  const result = await analyzeEntry(t, ["#root"], ["Inspection"]);
  const destination = result.discovery.targets.find(({ id }) => id === "inspection");
  assert.equal(destination.status, "captured", destination.reason);
});

test("missing entry recovery rejects ambiguous, unsafe and unauthorized paths", () => {
  const source = { file: "main.tsx", line: 2, column: 1, snippet: "<button onClick={open}>" };
  const element = { id: "button", source, sourceSelector: '[data-app-storyboard-source="token"]:visible' };
  const path = "http://localhost:5173/";
  const endpoint = (stateId) => ({ screenId: "s", instanceId: "i", stateId });
  const click = { from: endpoint("home"), to: endpoint("detail"), elementId: element.id };
  const state = (id, elements) => ({ id, elements, url: path, readiness: { status: "ready" } });
  const target = (id) => ({ id, kind: id === "home" ? "route" : "overlay", path: id === "home" ? "/" : null,
    expect: { visible: ["#" + id], hidden: [], text: [] }, requiresAuth: false });
  const edge = { id: "open", label: "Open", role: "primary", from: "home", to: "detail", source, execution: { status: "unplanned" } };
  const plan = { targets: [target("home"), target("detail")], structure: { transitions: [edge], screens: {} } };
  const run = { startUrl: path, screens: [{ id: "s", instances: [{ id: "i", states: [state("home", [element]), state("detail", [])] }] }],
    transitions: [{ ...click, trigger: "element-click" }],
    exploration: { events: [{ ...click, status: "verified", traversal: { initialUrl: path, actions: [], action: { id: element.id, token: "token" } } }] },
    discovery: { targets: [{ id: "home", status: "captured", endpoint: click.from }, { id: "detail", status: "unattempted" }] } };
  assert.equal(recoverEntries(plan, run, false).length, 1);
  for (const change of [
    ({ plan }) => { plan.targets[1].requiresAuth = true; },
    ({ plan }) => { plan.targets[1].expect.visible = []; },
    ({ plan }) => { plan.targets[1].expect.visible = ["main"]; },
    ({ plan }) => { plan.structure.transitions[0].source = { ...source, line: 18 }; },
    ({ plan }) => { plan.structure.transitions.push({ ...edge, to: "other" }); },
    ({ run }) => { run.transitions[0].trigger = "direct-url"; },
    ({ run }) => { run.exploration.events[0].status = "blocked"; },
    ({ run }) => { run.screens[0].instances[0].states[0].elements.push({ ...element, id: "other" }); },
    ({ run }) => { run.screens[0].instances[0].states[0].elements[0].skip = "Write action blocked"; },
    ({ run }) => { run.screens[0].instances[0].states[1].url = "https://example.org/"; },
  ]) {
    const changed = structuredClone({ plan, run });
    change(changed);
    assert.deepEqual(recoverEntries(changed.plan, changed.run, false), [], String(change));
  }
});
