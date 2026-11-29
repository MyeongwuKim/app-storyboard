import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { storyboard } from "@app-storyboard/vite-plugin";
import { html, startProject } from "./support/project.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));
const routes = ["Alpha", "Beta", "Gamma"];
const router = (names) => `import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
${names.map((name) => `import { ${name} } from "./${name}Page";`).join("\n")}
createRoot(document.getElementById("root")!).render(<BrowserRouter><Routes>
${names.map((name) => `  <Route path="/${name.toLowerCase()}" element={<${name} />} />`).join("\n")}
</Routes></BrowserRouter>);`;
const screen = (name, common = false) => `import React from "react";
${common ? 'import { Shared } from "./Shared";' : ""}
export function ${name}() { return <main><h1>${name}</h1>${common ? "<Shared />" : ""}
<button onClick={(event) => { event.currentTarget.title = "Checked"; }}>Check</button>
<a href="/gamma">Open Gamma</a></main>; }`;
const shared = (title) => `import React from "react"; export function Shared() { return <p>${title}</p>; }`;
const sourceAgent = `#!/usr/bin/env node
const fs = require("node:fs");
const text = fs.readFileSync(0, "utf8");
const mode = text.match(/\\nMode: ([\\w-]+)\\n/)[1];
const input = JSON.parse(text.split("Input data:\\n").at(-1));
const actual = input.entries?.map(({ id }) => id);
fs.appendFileSync(process.env.STORYBOARD_TEST_CALLS, JSON.stringify({ mode, actual }) + "\\n");
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function source(file) {
  const line = file.content.split("\\n").find(line => line.split("\\t")[1]?.trim());
  const [number, ...parts] = line.split("\\t");
  return { file: file.sourcePath, line: Number(number), quote: parts.join("\\t").trim().slice(0, 100) };
}
async function reply() {
  const phase = input.observations ? "feedback" : mode;
  if (process.env.STORYBOARD_INTERRUPT_MODE === phase && fs.existsSync(process.env.STORYBOARD_TEST_HOLD)) {
    fs.rmSync(process.env.STORYBOARD_TEST_HOLD);
    process.stderr.write("waiting for the fixture CLI to be interrupted\\n");
    await wait(1200);
  } else await wait(70);
  let output;
  if (mode === "discover") output = { app: { summary: "Fixture", stack: ["React"], devScript: null },
    targets: [], scenarios: [], fixtures: [], files: input.files.map(file => ({
      path: file.path, summary: "Reviewed original source", evidence: source(file),
    })) };
  else if (mode === "source-integrate") output = { reviewed: input.entries.map(({ id, evidence }) => ({ id, evidence: evidence[0] })),
    targets: [], transitions: [] };
  else if (mode === "integrate") output = { reviewed: input.entries?.map(({ id }) => id) ?? [], targets: [], transitions: [] };
  else if (mode === "preview") output = { unavailable: [], previews: input.targets.map(({ target }) => {
    const name = target.path.slice(1);
    const symbol = name[0].toUpperCase() + name.slice(1);
    const file = input.files.find(({ path }) => path === symbol + "Page.tsx");
    const evidence = file && source({ ...file, sourcePath: file.path });
    if (!evidence) throw new Error("Missing preview input for " + target.path);
    return { targetId: target.id, component: { file: evidence.file, exportName: symbol }, propsJson: "{}", callbacks: [],
      providers: [], stores: [], queryClient: null, router: null, styles: [], document: { lang: null, bodyClass: null, htmlClass: null },
      fixtures: [], steps: [], expect: { visible: ["h1"], hidden: [], text: [] }, evidence: [evidence] };
  }) };
  else process.exit(2);
  fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], JSON.stringify(output));
}
reply();
`;

async function runFixture(t) {
  const app = await startProject(t, {
    "index.html": html, "main.tsx": router(routes), "AlphaPage.tsx": screen("Alpha", true),
    "BetaPage.tsx": screen("Beta", true), "GammaPage.tsx": screen("Gamma"), "Shared.tsx": shared("Common before"),
    ...Object.fromEntries(Array.from({ length: 38 }, (_, i) => [`unit-${i}.ts`, `export const data = ${i};\n`])),
  }, { plugins: [storyboard()] });
  const work = join(app.project, ".app-storyboard");
  const agent = join(work, "agent.cjs");
  const calls = join(work, "calls.jsonl");
  const hold = join(work, "hold");
  await mkdir(work, { recursive: true });
  await writeFile(agent, sourceAgent, { mode: 0o700 });
  const env = { ...process.env, APP_STORYBOARD_CODEX: agent, STORYBOARD_TEST_CALLS: calls, STORYBOARD_TEST_HOLD: hold };
  const args = (flags) => [cli, flags.includes("--app-only") || flags.includes("--preview-only") ? "analyze" : "wireframe",
    "--no-view", "--jobs", "1", ...flags];
  async function analyze(...flags) {
    const { stdout, stderr } = await exec(process.execPath, args(flags), { cwd: app.project, env });
    const directory = stdout.trim();
    const read = (name) => readFile(join(directory, name), "utf8").then(JSON.parse);
    const metrics = JSON.parse(stderr.split("Analysis metrics: ").at(-1).trim());
    return { directory, stderr, metrics, plan: await read("plan.json"), run: await read("result.json") };
  }
  async function interrupt(mode, check, ...flags) {
    const child = spawn(process.execPath, args(flags), {
      cwd: app.project, env: { ...env, STORYBOARD_INTERRUPT_MODE: mode }, stdio: ["ignore", "pipe", "pipe"], detached: true,
    });
    let log = "";
    child.stderr.on("data", (bytes) => { log += bytes; });
    const exited = once(child, "exit");
    try {
      for (let i = 0; i < 300 && !check(log) && child.exitCode === null; i++) await new Promise((done) => setTimeout(done, 20));
      assert(check(log), log);
    } finally {
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGTERM");
      await exited;
    }
  }
  return { ...app, analyze, interrupt, calls, hold, set: (file, data) => writeFile(join(app.project, file), data) };
}

function wireframe(analysis, route) {
  const { targets, wireframes } = analysis.run.discovery;
  return wireframes.find(({ targetId }) => targetId === targets.find(({ path }) => path === route)?.id);
}

test("the CLI reuses reviews and JSX, limits relationship work, and merges added and deleted files", { timeout: 90_000 }, async (t) => {
  const app = await runFixture(t);
  const before = await app.analyze("--full");
  const warm = await app.analyze();
  assert.equal(warm.directory, before.directory);
  assert.deepEqual([warm.metrics.files, warm.metrics.batches, warm.metrics.aiCalls], [0, 0, 0]);
  await app.set("AlphaPage.tsx", screen("Alpha", true).replace("<h1>Alpha", "<h1>Alpha updated"));
  const component = await app.analyze();
  assert.deepEqual([component.metrics.files, component.metrics.batches, component.metrics.aiCalls], [1, 1, 2], component.stderr);
  assert.deepEqual(wireframe(component, "/beta"), wireframe(before, "/beta"));
  assert.deepEqual(wireframe(component, "/gamma"), wireframe(before, "/gamma"));
  assert.match(component.stderr, /Reused JSX and event code for 2 routes/);
  assert.match(JSON.stringify(wireframe(component, "/alpha")), /Alpha updated/);

  await app.set("Shared.tsx", shared("Common updated"));
  const sharedEdit = await app.analyze();
  assert.deepEqual([sharedEdit.metrics.files, sharedEdit.metrics.batches, sharedEdit.metrics.aiCalls], [1, 1, 2], sharedEdit.stderr);
  assert.match(sharedEdit.stderr, /Reused JSX and event code for 1 routes/);
  for (const path of ["/alpha", "/beta"]) assert.match(JSON.stringify(wireframe(sharedEdit, path)), /Common updated/);
  assert.deepEqual(wireframe(sharedEdit, "/gamma"), wireframe(component, "/gamma"));

  await app.set("DeltaPage.tsx", screen("Delta"));
  await app.set("main.tsx", router([...routes, "Delta"]));
  const added = await app.analyze();
  assert.match(added.stderr, /1 added, 1 modified, 0 removed/);
  assert(wireframe(added, "/delta"));
  await rm(join(app.project, "DeltaPage.tsx"));
  await app.set("main.tsx", router(routes.filter((name) => name !== "Beta")));
  await rm(join(app.project, "BetaPage.tsx"));
  const deleted = await app.analyze();
  assert.match(deleted.stderr, /0 added, 1 modified, 2 removed/);
  assert(!deleted.plan.inventory.files.some(({ path }) => path === "BetaPage.tsx" || path === "DeltaPage.tsx"));
  assert(!deleted.run.discovery.targets.some(({ path }) => ["/beta", "/delta"].includes(path)));
  assert(!deleted.run.discovery.structure.transitions.some(({ from, to }) => /beta|delta/.test(from + to)));

  const forced = await app.analyze("--full", "--output", ".app-storyboard/force");
  assert.equal(forced.metrics.files, 43);
  assert.deepEqual(deleted.run.discovery.wireframes, forced.run.discovery.wireframes);
  const cases = [["Full", before], ["No changes", warm], ["Component", component], ["Shared component", sharedEdit],
    ["Added screen", added], ["Deleted screens", deleted]];
  t.diagnostic(JSON.stringify(Object.fromEntries(cases.map(([name, result]) => [name, result.metrics]))));
});

test("an interrupted discovery resumes a completed source batch automatically", { timeout: 60_000 }, async (t) => {
  const app = await runFixture(t);
  await app.interrupt("discover", (log) => log.includes("Discovering source batch 2/2"));
  const resumed = await app.analyze();
  assert.match(resumed.stderr, /Reused verified reviews for 30 unchanged files/);
  assert.equal(resumed.metrics.batches, 1);
  assert.equal(resumed.plan.inventory.files.filter(({ status }) => status === "unanalyzed").length, 0);
  t.diagnostic(JSON.stringify({ resumed: resumed.metrics }));
});

test("an interrupted integration resumes the completed entry group", { timeout: 60_000 }, async (t) => {
  const app = await runFixture(t);
  await app.interrupt("source-integrate", (log) => log.includes("Integrating source relationships for entry group 2"));
  const result = await app.analyze();
  assert.equal(result.metrics.batches, 0);
  assert.equal(result.metrics.aiCacheHits, 0, result.stderr);
  assert.equal(result.metrics.aiCalls, 1);
  assert.equal(result.plan.structure.relationshipAnalysis.status, "complete");
});

test("with capture, an unrelated route keeps the original image and the edited route renders again", { timeout: 75_000 }, async (t) => {
  const app = await runFixture(t);
  const flags = ["--app-only", "--plan-only", "--max-passes", "1", "--server-url", app.url];
  function frame(result, path) {
    return result.run.screens.find(({ pathname }) => pathname === path)?.instances[0].states[0];
  }
  const before = await app.analyze(...flags, "--full");
  for (const path of ["/alpha", "/beta", "/gamma"]) assert(frame(before, path), before.stderr);
  const warm = await app.analyze(...flags);
  assert.equal(warm.directory, before.directory);
  await app.set("AlphaPage.tsx", screen("Alpha", true).replace("<h1>Alpha", "<h1>Alpha captured"));
  const after = await app.analyze(...flags);
  assert.match(after.stderr, /Reused 2 app capture frame\(s\)/);
  assert.equal(frame(after, "/alpha").heading, "Alpha captured");
  assert.notEqual(frame(after, "/alpha").capture.capturedAt, frame(before, "/alpha").capture.capturedAt);
  for (const path of ["/beta", "/gamma"]) {
    const prev = frame(before, path);
    const next = frame(after, path);
    assert.equal(next.capture.capturedAt, prev.capture.capturedAt);
    assert.deepEqual(await readFile(join(after.directory, next.capture.file)), await readFile(join(before.directory, prev.capture.file)));
  }
  t.diagnostic(JSON.stringify({ captureFull: before.metrics, captureWarm: warm.metrics, captureComponent: after.metrics }));
});

test("a runtime analysis interrupted during feedback resumes after the completed capture", { timeout: 75_000 }, async (t) => {
  const app = await runFixture(t);
  const flags = ["--app-only", "--plan-only", "--max-passes", "2", "--server-url", app.url];
  await writeFile(app.hold, "");
  await app.interrupt("feedback", (log) => /Reviewing [1-9]\d* rendered entries/.test(log), ...flags);
  const after = await app.analyze(...flags);
  assert.match(after.stderr, /Resumed after 1 completed rendering pass/);
  assert.doesNotMatch(after.stderr, /Rendering analysis pass 1/);
  assert.equal(after.metrics.batches, 0);
  assert.equal(after.run.discovery.feedback.passes.length, 1);
  assert.equal(after.run.discovery.feedback.stop, "stable");
  assert.equal(after.run.screens.length, 3);
  t.diagnostic(JSON.stringify({ captureResumed: after.metrics }));
});

test("preview analysis renders the affected component and preserves independent previews", { timeout: 75_000 }, async (t) => {
  const app = await runFixture(t);
  const flags = ["--preview-only", "--preview-attempts", "1"];
  const before = await app.analyze(...flags);
  const reports = (result) => new Map(result.run.discovery.previews.map((report) => [report.targetId, report]));
  assert.equal([...reports(before).values()].filter(({ status }) => status === "rendered").length, 3, before.stderr + JSON.stringify(before.run.discovery.previews));
  await app.set("AlphaPage.tsx", screen("Alpha", true).replace("<h1>Alpha", "<h1>Preview updated"));
  const after = await app.analyze(...flags);
  assert.match(after.stderr, /Reused 2 component preview\(s\)/);
  const stages = reports(after);
  assert.equal(stages.get("declared-route:/alpha").frame.heading, "Preview updated");
  for (const path of ["/beta", "/gamma"]) {
    const old = reports(before).get("declared-route:" + path).frame;
    const newer = stages.get("declared-route:" + path).frame;
    assert.equal(newer.capture.capturedAt, old.capture.capturedAt);
    assert.deepEqual(await readFile(join(after.directory, newer.capture.file)), await readFile(join(before.directory, old.capture.file)));
  }
  t.diagnostic(JSON.stringify({ previewFull: before.metrics, previewComponent: after.metrics }));
});
