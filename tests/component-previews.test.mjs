import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { chromium } from "playwright";
import { openPreviewBrowser } from "@app-storyboard/core/preview-capture";
import { networkSettingsSchema, readinessSettingsSchema } from "@app-storyboard/core/result";
import { html, openViewer, startProject } from "./support/project.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));

test("hybrid analysis repairs an isolated preview and keeps app evidence on its original screen", { timeout: 55_000 }, async (t) => {
  const main = `import React from "react";
import { createRoot } from "react-dom/client";
import { Library, LibraryContext } from "./Library";
import "./site.css";
createRoot(document.querySelector("#root")!).render(location.pathname === "/curator"
  ? <main><h1>Sign in</h1></main>
  : <LibraryContext.Provider value={{name:"Reading room"}}><Library /></LibraryContext.Provider>);`;
  const library = `import React, { createContext, useContext, useState } from "react";
import { create } from "zustand";
export const LibraryContext = createContext<{name:string} | null>(null);
export const useCase = create<{label:string | null}>(() => ({label:null}));
function context() {
  const value = useContext(LibraryContext);
  if (!value) throw new Error("Missing LibraryContext provider");
  return value;
}
export function Library() {
  const {name} = context();
  const [selected, select] = useState(false);
  const [filters, showFilters] = useState(false);
  return <main><h1>{name}</h1><Card onOpen={() => select(true)} />
    <button onClick={() => showFilters(true)}>Filters</button>
    {filters && <section role="dialog" id="filters"><h2>Filters</h2></section>}
    {selected && <Detail />}
  </main>;
}
function Card({onOpen}:{onOpen:()=>void}) {
  return <button id="record-card" onClick={onOpen}><span>Open record</span></button>;
}
function Detail() {
  const [origin, showOrigin] = useState(false);
  const [reference, setReference] = useState("");
  return <section id="record"><h2>Record</h2>
    <form><label>Reference<input id="reference" value={reference} onChange={e => setReference(e.target.value)} /></label>
      <button id="trace" type="button" disabled={!reference} onClick={() => showOrigin(true)}>Trace provenance</button></form>
    {origin && <article id="origin" aria-label="Provenance"><h3>Provenance</h3></article>}
  </section>;
}
export function Curator() {
  const {name} = context();
  const label = useCase(state => state.label);
  return label ? <main><h1>Curator</h1><p>{name} · {label}</p></main> : <p>No open case</p>;
}`;
  const files = { "index.html": html, "main.tsx": main, "Library.tsx": library, "site.css": "body { background: rgb(225, 240, 226) }" };
  const app = await startProject(t, files);
  const evidence = (quote, file = "Library.tsx") => ({ file, quote,
    line: files[file].split("\n").findIndex((line) => line.includes(quote)) + 1 });
  const expect = (selector, text = []) => ({ visible: selector ? [selector] : [], hidden: [], text });
  const route = (id, title, path, component, auth = false) => ({ id, title, path, kind: "route", parentId: null,
    group: "Library", requiresAuth: auth, preconditions: [], expect: expect("h1", [title]), evidence: [evidence(component)] });
  const overlay = (id, title, parentId, selector, quote) => ({ id, title, parentId, path: null, kind: "overlay",
    group: "Library", requiresAuth: false, preconditions: [], expect: expect(selector), evidence: [evidence(quote)] });
  const root = route("library", "Reading room", "/", "export function Library()");
  const curator = route("curator", "Curator", "/curator", "export function Curator()", true);
  const detail = overlay("detail", "Record", null, "#record", 'id="record"');
  const origin = { ...overlay("origin", "Provenance", detail.id, "#origin", 'origin && <article id="origin" aria-label="Provenance"'), kind: "component" };
  const filters = overlay("FilterDialog", "Filters", root.id, "#filters", 'id="filters"');
  const targetList = [root, curator, detail, origin];
  const edge = (from, to, quote) => {
    const at = evidence(quote);
    return { from: from.id, to: to.id, label: "Open " + to.title, surface: "screen", reason: null,
      event: { component: "Library", event: "onClick", handler: null, arguments: [] }, operations: [], evidence: [at],
      flow: [{ kind: "event", name: "Open " + to.title, evidence: at }], scenario: null };
  };
  const discovery = { app: { summary: "Library", stack: ["React"], devScript: null }, fixtures: [], scenarios: [],
    targets: [...targetList, filters], files: Object.entries(files).map(([path, value]) => ({
      path, summary: "Application source", evidence: evidence(value.split("\n")[0], path),
    })) };
  const integrate = { reviewed: [root.id, curator.id], targets: [], transitions: [
    edge(root, detail, 'id="record-card"'),
  ] };
  const provider = { file: "Library.tsx", exportName: "LibraryContext", kind: "context",
    propsJson: '{"value":{"name":"Reading room"}}' };
  const detailStep = { selector: "#record-card span", label: "Open record", expect: detail.expect, input: null };
  const plans = targetList.map((target) => ({
    targetId: target.id, component: { file: "Library.tsx", exportName: target.id === "curator" ? "Curator" : "Library" },
    propsJson: "{}", callbacks: [], providers: [provider], stores: target.id === "curator" ?
      [{ file: "Library.tsx", exportName: "useCase", stateJson: '{"label":"Green case"}' }] : [],
    queryClient: null, router: null, styles: [], document: { lang: "en", bodyClass: null, htmlClass: null },
    fixtures: [], steps: target.id === "detail" ? [detailStep] : target.id === "origin" ? [
      detailStep, { selector: "#reference", label: "Set reference", input: { kind: "fill", value: "Notebook index" }, expect: expect("#trace:enabled") },
      { selector: "#trace", label: "Trace provenance", expect: origin.expect, input: null },
    ] : [], expect: target.id === "curator" ? expect("h1", ["Reading room · Green case"]) : target.expect,
    evidence: target.evidence,
  }));
  const agentDir = join(app.project, ".app-storyboard");
  await mkdir(agentDir, { recursive: true });
  const agent = join(agentDir, "codex.cjs");
  await writeFile(agent, `#!/usr/bin/env node
const fs = require("node:fs");
const text = fs.readFileSync(0, "utf8");
const input = JSON.parse(text.split("Input data:\\n").at(-1));
let output;
if (text.includes("Mode: preview")) {
  const plans = ${JSON.stringify(plans)};
  output = { previews: input.targets.map(({target, failures}) => {
    const plan = plans.find(({targetId}) => targetId === target.id);
    if (target.id === "origin" && !input.relatedPreviews.some(({targetId}) => targetId === "detail")) return null;
    if (target.id !== "curator") return plan;
    if (!failures.length) return {...plan, providers:[]};
    if (!failures.some(({reason}) => reason.includes("Missing LibraryContext provider"))) process.exit(3);
    return plan;
  }).filter(Boolean), unavailable:[] };
} else if (text.includes("Mode: integrate")) output = ${JSON.stringify(integrate)};
else if (text.includes("Mode: repair")) output = {scenarios:[]};
else output = ${JSON.stringify(discovery)};
fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], JSON.stringify(output));
`);
  await chmod(agent, 0o700);
  await writeFile(join(app.project, "mobile.json"), '{"viewport":"mobile"}');
  const analysis = await exec(process.execPath, [cli, "analyze", "--project", app.project, "--server-url", app.url,
    "--config", "mobile.json", "--preview-for", "/", "--preview-for", curator.id, "--max-passes", "1", "--plan-only", "--no-view"], {
    cwd: app.project, env: { ...process.env, APP_STORYBOARD_CODEX: agent },
  });
  const output = analysis.stdout.trim();
  const result = JSON.parse(await readFile(join(output, "result.json")));
  const preview = new Map(result.discovery.previews.map((item) => [item.targetId, item]));
  assert.equal(result.discovery.targets.find(({ id }) => id === curator.id).status, "blocked");
  assert.equal(preview.get(curator.id).status, "rendered", JSON.stringify(preview.get(curator.id).attempts));
  assert.equal(preview.get(curator.id).attempts.length, 2);
  assert.equal(preview.get(origin.id).status, "rendered", JSON.stringify(preview.get(origin.id).attempts));
  assert.equal(preview.get(origin.id).attempts.length, 2);
  assert.equal(preview.get(origin.id).frame.capture.width, 390);
  assert.equal(preview.get(origin.id).frame.capture.height, 844);
  assert.equal(preview.has(filters.id), false);
  assert(result.discovery.targets.some(({ id }) => id === filters.id));
  assert.equal(result.transitions.length, 0);

  const viewer = await openViewer(t, output);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(viewer);
  const rootCard = page.getByRole("button", { name: "Open screen Reading room", exact: true });
  await rootCard.waitFor();
  assert.equal(await rootCard.count(), 1);
  await page.getByRole("button", { name: "Open screen Provenance", exact: true }).waitFor();
  await rootCard.click();
  await page.getByLabel("Screen details").getByRole("button", { name: "Information", exact: true }).click();
  await page.getByRole("navigation", { name: "Capture source" }).getByRole("button", { name: "App capture" }).click();
  assert.equal(await page.getByRole("navigation", { name: "Capture source" }).getByRole("button", { name: "App capture" }).getAttribute("aria-pressed"), "true");
  assert.equal((await page.request.get(viewer + "/" + preview.get(curator.id).frame.capture.file)).status(), 200);
});

test("preview-for opens standalone components without creating app actions or merging different props", { timeout: 60_000 }, async (t) => {
  const source = `import React from "react";
export default function Badge({label}: {label: string}) { return <><h1>{label}</h1><p>{stamp}</p></>; }
const stamp = crypto.randomUUID();`;
  const app = await startProject(t, { "index.html": html, "Badge.tsx": source });
  const work = join(app.project, ".app-storyboard");
  await mkdir(work);
  const targets = ["front", "copy", "back", "unselected"].map((id) => ({
    id, title: "Badge " + id, kind: "component", path: null, parentId: null, group: null, requiresAuth: false,
    preconditions: [], expect: { visible: ["h1"], hidden: [], text: [id === "back" ? "Back" : "Front"] },
    evidence: [{ file: "Badge.tsx", line: 2, quote: "export default function Badge" }],
  }));
  const file = join(work, "plan.json");
  await writeFile(file, JSON.stringify({ schemaVersion: 1, projectPath: app.project,
    app: { summary: "Badges", stack: ["React"], devScript: null }, inventory: { skillHash: "", fingerprint: "", files: [] },
    targets, scenarios: [], diagnostics: [], structure: { nodes: [], relations: [], screens: {}, features: [], transitions: [] } }));
  const agent = join(work, "agent.cjs");
  await writeFile(agent, `#!/usr/bin/env node
const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(0, "utf8").split("Input data:\\n").at(-1));
const previews = input.targets.map(({target}) => ({
  targetId: target.id, component: {file: "Badge.tsx", exportName: "default"},
  propsJson: JSON.stringify({label: target.expect.text[0]}), callbacks: [], providers: [], stores: [],
  queryClient: null, router: null, styles: [], document: {lang:null, htmlClass:null, bodyClass:null},
  fixtures: [], steps: [], expect: target.expect, evidence: target.evidence
}));
fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], JSON.stringify({previews, unavailable:[]}));
`, { mode: 0o700 });
  const { stdout } = await exec(process.execPath, [cli, "analyze", "--plan", file, "--server-url", app.url,
    "--preview-only", "--preview-for", "front", "--preview-for", "copy", "--preview-for", "back",
    "--jobs", "1", "--preview-attempts", "1", "--no-view"], {
    cwd: app.project, env: { ...process.env, APP_STORYBOARD_CODEX: agent },
  });
  const output = stdout.trim();
  const run = JSON.parse(await readFile(join(output, "result.json")));
  assert.deepEqual(run.discovery.previews.map(({ targetId, status, frame }) => [targetId, status, frame?.heading]),
    [["front", "rendered", "Front"], ["copy", "rendered", "Front"], ["back", "rendered", "Back"]]);
  const [front, copy] = run.discovery.previews.map(({ frame }) => frame.capture);
  assert.notEqual(front.file, copy.file);
  assert((await readFile(join(output, front.file))).equals(await readFile(join(output, copy.file))));
  assert.equal(run.screens.length, 0);
  assert.equal(run.transitions.length, 0);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(await openViewer(t, output));
  for (const id of ["front", "copy", "back"]) {
    await page.getByRole("button", { name: "Open screen Badge " + id, exact: true }).waitFor();
  }
});

test("preview captures respect one slot, isolate assertions and release failed inputs for retry", async (t) => {
  let total = 0, concurrent = 0, peak = 0;
  const app = await startProject(t, {}, { plugins: [{ name: "delay-first-preview", configureServer(server) {
    server.middlewares.use((request, response, next) => {
      if (request.url !== "/component.html") return next();
      peak = Math.max(peak, ++concurrent);
      response.on("finish", () => { concurrent--; });
      if (++total === 1) setTimeout(() => response.writeHead(503).end(), 150);
      else response.writeHead(200, { "content-type": "text/html" }).end("<h1>Badge</h1>");
    });
  } }] });
  await mkdir(join(app.project, "captures"));
  const browser = await openPreviewBrowser(app.project, { width: 390, height: 844 }, readinessSettingsSchema.parse({}),
    { mask: [] }, app.project, 1);
  t.after(() => browser.close());
  const capture = (id, selector) => browser.capture(new URL("/component.html", app.url), "/component.js",
    { steps: [], expect: { visible: [selector], text: [], hidden: [] } }, networkSettingsSchema.parse({}), app.project, id);
  const [failed, same, other] = await Promise.all([capture("a", "h1"), capture("b", "h1"), capture("c", "body h1")]);
  assert.match(failed.reason, /503/);
  assert.equal(same.reason, failed.reason);
  assert.equal(other.frame?.heading, "Badge");
  assert.equal((await capture("retry", "h1")).frame?.heading, "Badge");
  assert.equal(total, 3);
  assert.equal(peak, 1);
});
