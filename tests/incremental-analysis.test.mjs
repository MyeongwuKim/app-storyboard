import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import { storyboard } from "@app-storyboard/vite-plugin";
import { html, startProject } from "./support/project.mjs";
import { canRunTerminal, withTerminal } from "./support/terminal.mjs";
import { relationshipPartitionTimeoutKey, splitRelationshipWork } from "../packages/cli/dist/discovery.js";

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
const phase = input.observations ? "feedback" : mode;
fs.appendFileSync(process.env.STORYBOARD_TEST_CALLS, JSON.stringify({ mode, actual, phase, entry: input.entry?.id,
  files: input.entries && input.files?.map(({ path }) => path), bytes: Buffer.byteLength(text),
  hashes: input.entries && Object.fromEntries(Object.entries(input).map(([key, value]) => [key,
    require("node:crypto").createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 8)])) }) + "\\n");
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function source(file) {
  const line = file.content.split("\\n").find(line => line.split("\\t")[1]?.trim());
  const [number, ...parts] = line.split("\\t");
  return { file: file.sourcePath, line: Number(number), quote: parts.join("\\t").trim().slice(0, 100) };
}
async function reply() {
  if (process.env.STORYBOARD_INTERRUPT_MODE === phase && fs.existsSync(process.env.STORYBOARD_TEST_HOLD)) {
    fs.rmSync(process.env.STORYBOARD_TEST_HOLD);
    process.stderr.write("waiting for the fixture CLI to be interrupted\\n");
    await wait(1200);
  } else await wait(Number(process.env.STORYBOARD_TEST_AGENT_DELAY) || 70);
  let output;
  if (mode === "discover") output = { app: { summary: "Fixture", stack: ["React"], devScript: null },
    targets: [], scenarios: [], fixtures: [], files: input.files.map(file => ({
      path: file.path, summary: "Reviewed original source", evidence: source(file),
    })) };
  else if (mode === "source-integrate") output = { reviewed: input.entries.map(({ id, evidence }) => ({ id, evidence: evidence[0] })),
    targets: [], transitions: [] };
  else if (mode === "integrate") {
    if (phase === "integrate" && process.env.STORYBOARD_TEST_SPLIT_FAILURE &&
        fs.readFileSync(process.env.STORYBOARD_TEST_CALLS, "utf8").trim().split("\\n").map(JSON.parse)
          .filter(({ phase }) => phase === "integrate").length > 1) process.exit(1);
    output = { reviewed: input.entries?.map(({ id }) => id) ?? [], targets: [], transitions: [] };
    if (phase === "feedback" && process.env.STORYBOARD_TEST_REVIEW_FAILURE) {
      if (input.entry.path === "/alpha") process.exit(1);
      if (input.entry.path === "/beta") {
        const file = input.files.find(({ path }) => path === "BetaPage.tsx");
        const line = file.content.split("\\n").find(line => line.includes("Open details"));
        const evidence = { file: file.path, line: Number(line.split("\\t")[0]), quote: "Open details" };
        const targetId = "beta-details";
        const expect = { visible: ["section"], hidden: [], text: ["Beta details"] };
        output.targets.push({ id: targetId, title: "Beta details", kind: "overlay", group: null,
          parentId: input.entry.id, path: null, requiresAuth: false, preconditions: [], expect, evidence: [evidence] });
        output.transitions.push({ from: input.entry.id, to: targetId, label: "Open details", surface: "screen",
          operations: [], event: { component: "Beta", event: "click", handler: null, arguments: [] },
          flow: [{ kind: "event", name: "Open details", evidence }], evidence: [evidence], reason: null,
          scenario: { id: "beta-details", startUrl: "/beta", requiresAuth: false, steps: [
            { targetId, selector: "text=Open details", label: "Open details", expect: { ...expect, url: null } },
          ] } });
      }
    }
  }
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
  const requests = async () => (await readFile(calls, "utf8")).trim().split("\n").map(JSON.parse);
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
  return { ...app, analyze, interrupt, requests, hold, env, set: (file, data) => writeFile(join(app.project, file), data) };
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

test("the dashboard updates real source progress and preserves the checkpoint on terminal Ctrl+C",
  { timeout: 75_000, skip: !canRunTerminal }, async (t) => {
    const app = await runFixture(t);
    const env = { ...app.env, STORYBOARD_TEST_AGENT_DELAY: "450" };
    delete env.CI;
    const flags = ["--no-view", "--jobs", "1", "--app-only", "--guest", "--server-url", app.url];
    const interrupted = await withTerminal(app.project, env, [["Batch 2/2", null]], flags, undefined, { columns: 48 });
    const output = stripVTControlCharacters(interrupted.output);
    assert.equal(interrupted.code, 130, output);
    assert.equal(interrupted.answered, 1);
    const fileProgress = output.match(/Files 30\/(\d+) · 0 reused/);
    assert(fileProgress, output);
    assert(new Set(output.match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏](?= +Review source)/g)).size > 1, "spinner did not animate");
    assert.match(output, /[╭╰][─]+[╮╯]/);
    assert.match(output, /━{8,}/);
    assert.match(output, /Cached files +\d/);
    assert.match(output, /New reviews +\d/);
    assert.match(output, /\d AI calls · \d AI cache hits/);
    assert.match(output, /Interrupted · Analyze source files/);
    const checkpoint = output.match(/Checkpoint saved: ([^\r\n]+)/)?.[1];
    assert(checkpoint, output);
    const saved = JSON.parse(await readFile(checkpoint, "utf8"));
    assert.equal(saved.inventory.files.filter(({ status }) => status === "analyzed").length, 30);

    const resumed = await withTerminal(app.project, env, [], [...flags, "--verbose"]);
    assert.equal(resumed.code, 0, resumed.output);
    assert.doesNotMatch(resumed.output, /\x1b\[\?1049h/);
    assert.match(resumed.output, /Reused verified reviews for 30 unchanged files/);
    const totals = JSON.parse(resumed.output.match(/Analysis metrics: (\{[^\r\n]+\})/)[1]);
    assert.equal(totals.files, Number(fileProgress[1]) - 30);
    assert.equal(totals.batches, 1);
    assert(totals.stages.source.aiCalls > 0);
    assert(totals.stages.source.aiInputBytes > 0);
    assert(totals.stages.source.elapsedMs > 0);

    const ci = await withTerminal(app.project, { ...env, CI: "true" }, [], flags);
    assert.equal(ci.code, 0, ci.output);
    assert.doesNotMatch(ci.output, /\x1b\[\?1049h/);
    assert.match(ci.output, /Reused complete analysis/);

    const viewer = await withTerminal(app.project, env, [["Analysis scope", "1"], ["Analysis actions", null]],
      [...flags.filter((flag) => flag !== "--no-view"), "--viewport", "desktop"], undefined, { workflow: true });
    const viewerOutput = stripVTControlCharacters(viewer.output);
    assert.equal(viewer.code, 130, viewerOutput);
    assert.match(viewerOutput, /Analysis (complete|saved with pending work)/);
    assert.match(viewerOutput, /Viewer: http:\/\/127\.0\.0\.1:\d+/);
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

test("a later API recovery rerenders the failed entry without consuming its saved offline pass", { timeout: 60_000 }, async (t) => {
  const app = await runFixture(t);
  const api = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
    response.end(JSON.stringify({ title: "Recovered Alpha" }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const port = api.address().port;
  await new Promise((done) => api.close(done));
  const read = "http://127.0.0.1:" + port + "/read";
  await app.set("AlphaPage.tsx", `import React,{useState,useEffect} from "react";
export function Alpha() {
  const [title,setTitle]=useState("Alpha waiting");
  useEffect(()=>{fetch(${JSON.stringify(read)}).then(r=>r.json()).then(r=>setTitle(r.title)).catch(()=>setTitle("Alpha unavailable"));},[]);
  return <main><h1>{title}</h1></main>;
}`);
  await app.set("app-storyboard.config.json", JSON.stringify({ network: { allowReads: [{ url: read, method: "GET" }] } }));
  const args = ["--app-only", "--plan-only", "--max-passes", "1", "--server-url", app.url, "--guest"];
  const offline = await app.analyze(...args);
  const frame = (result, path) => result.run.screens.find(({ pathname }) => pathname === path)?.instances[0].states[0];
  assert(frame(offline, "/alpha").network.blocked.some(({ approvedRead, reason }) =>
    approvedRead && reason === "The test read could not be completed."), offline.stderr);
  api.listen(port, "127.0.0.1");
  await once(api, "listening");
  t.after(() => new Promise((done) => api.close(done)));
  const recovered = await app.analyze(...args);
  assert.equal(frame(recovered, "/alpha").heading, "Recovered Alpha", recovered.stderr);
  assert.match(recovered.stderr, /test API connection recovered/i);
  assert.equal(frame(recovered, "/beta").capture.capturedAt, frame(offline, "/beta").capture.capturedAt);
  assert.equal(frame(recovered, "/gamma").capture.capturedAt, frame(offline, "/gamma").capture.capturedAt);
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

test("only integrates the selected root and reuses it when another root is analyzed", { timeout: 45_000 }, async (t) => {
  const app = await runFixture(t);
  await app.set("main.tsx", router(routes).replace("<Routes>", '<><nav><a href="/alpha">Alpha</a><a href="/gamma">Gamma</a></nav><Routes>')
    .replace("</Routes></BrowserRouter>", "</Routes></></BrowserRouter>"));
  const args = ["--app-only", "--plan-only", "--max-passes", "1", "--server-url", app.url];
  const first = await app.analyze(...args, "--tab", "/alpha");
  assert.equal(first.plan.structure.relationshipAnalysis.status, "complete");
  assert.deepEqual(first.plan.structure.relationshipAnalysis.reviewed, ["declared-route:/alpha"]);
  assert.deepEqual((await app.requests()).filter(({ phase }) => phase === "integrate").flatMap(({ actual }) => actual), ["declared-route:/alpha"]);
  const before = (await app.requests()).length;
  const second = await app.analyze(...args, "--tab", "/gamma");
  assert.deepEqual(second.run.screens.map(({ pathname }) => pathname), ["/gamma"]);
  assert.deepEqual((await app.requests()).slice(before).flatMap(({ actual }) => actual ?? []), ["declared-route:/gamma"], second.stderr);
  const after = (await app.requests()).length;
  const again = await app.analyze(...args, "--tab", "/alpha");
  assert.deepEqual((await app.requests()).slice(after).filter(({ phase }) => phase !== "feedback"), [], again.stderr);
});

test("a timed-out relationship partition can shrink without losing original lines or root proof", () => {
  const source = Array.from({ length: 260 }, (_, i) => ({ line: i + 1, text: "const line" + i + " = " + "x".repeat(100) }));
  const route = { id: "root.tsx", path: "root.tsx", lines: source, bytes: source.reduce((sum, { text }) => sum + Buffer.byteLength(text) + 10, 0) };
  const scope = [{ id: "root", evidence: [{ file: "root.tsx", line: 1, quote: "const line0" }] }];
  const before = relationshipPartitionTimeoutKey([route], scope);
  assert.equal(relationshipPartitionTimeoutKey([route], [{ ...scope[0], title: "Changed candidate label" }]), before);
  assert.notEqual(relationshipPartitionTimeoutKey([{ ...route, lines: [{ ...source[0], text: "Different code" }, ...source.slice(1)] }], scope), before);
  const pieces = splitRelationshipWork([route], scope);
  assert.equal(pieces.length, 2);
  for (const piece of pieces) {
    assert(piece.reduce((sum, part) => sum + part.bytes, 0) < route.bytes);
    assert(piece.some(({ lines }) => lines.some(({ line, text }) => line === 1 && text.includes("const line0"))));
  }
  assert.deepEqual([...new Set(pieces.flatMap((piece) => piece.flatMap(({ lines }) => lines.map(({ line }) => line))))].sort((a, b) => a - b),
    source.map(({ line }) => line));
});

test("independent relation work resumes only the failed source partition", { timeout: 60_000 }, async (t) => {
  const app = await runFixture(t);
  await app.set("main.tsx", router(routes).replace("<Routes>", '<><nav><a href="/alpha">Alpha</a><a href="/gamma">Gamma</a></nav><Routes>')
    .replace("</Routes></BrowserRouter>", "</Routes></></BrowserRouter>"));
  const large = screen("Alpha", true) + "\n" + Array.from({length: 1500}, (_, i) =>
    "export const entry" + i + " = " + JSON.stringify("source evidence " + "x".repeat(50)) + ";").join("\n");
  await app.set("AlphaPage.tsx", large);
  app.env.STORYBOARD_TEST_SPLIT_FAILURE = "1";
  const args = ["--app-only", "--plan-only", "--max-passes", "1", "--server-url", app.url, "--tab", "/alpha"];
  const partial = await app.analyze(...args);
  const first = (await app.requests()).filter(({ phase }) => phase === "integrate");
  assert(first.length >= 2, partial.stderr);
  assert(first[0].files.includes("AlphaPage.tsx"));
  assert(!first[0].files.includes("GammaPage.tsx"));
  assert.notEqual(partial.plan.structure.relationshipAnalysis.status, "complete");
  delete app.env.STORYBOARD_TEST_SPLIT_FAILURE;
  const resumed = await app.analyze(...args);
  assert(resumed.metrics.stages.relationships.aiCacheHits >= 1, resumed.stderr + JSON.stringify({ first, resumed: (await app.requests()).filter(({ phase }) => phase === "integrate").slice(first.length),
    engines: [partial.plan.inventory.relationshipEngine, resumed.plan.inventory.relationshipEngine] }));
  assert.equal(resumed.plan.structure.relationshipAnalysis.status, "complete", resumed.stderr);
  const calls = (await app.requests()).filter(({ phase }) => phase === "integrate");
  assert(calls.slice(first.length).every(({ actual }) => actual.every((id) => id.includes("alpha"))));
  t.diagnostic(JSON.stringify({ before: partial.metrics.stages.relationships, resumed: resumed.metrics.stages.relationships }));
});

test("saved timeout work is divided instead of submitting an identical relationship request", { timeout: 60_000 }, async (t) => {
  const app = await runFixture(t);
  await app.set("main.tsx", router(routes).replace("<Routes>", '<><nav><a href="/alpha">Alpha</a><a href="/gamma">Gamma</a></nav><Routes>')
    .replace("</Routes></BrowserRouter>", "</Routes></></BrowserRouter>"));
  const padding = (prefix, count) => Array.from({length: count}, (_, i) =>
    "export const " + prefix + i + " = " + JSON.stringify("source evidence " + "x".repeat(65)) + ";").join("\n");
  await app.set("AlphaPage.tsx", screen("Alpha", true) + "\n" + padding("entry", 220));
  await app.set("Shared.tsx", shared("Common") + "\n" + padding("detail", 420));
  app.env.STORYBOARD_TEST_SPLIT_FAILURE = "1";
  const args = ["--app-only", "--plan-only", "--max-passes", "1", "--server-url", app.url, "--tab", "/alpha"];
  const partial = await app.analyze(...args);
  const first = (await app.requests()).filter(({ phase }) => phase === "integrate");
  assert(first.length >= 2, partial.stderr);
  const cache = join(app.project, ".app-storyboard", "analysis-cache");
  let marker;
  for (const root of await readdir(cache)) {
    for (const name of await readdir(join(cache, root))) {
      if (!/^agent-[a-f0-9]+\.json$/.test(name)) continue;
      const file = join(cache, root, name);
      const value = JSON.parse(await readFile(file, "utf8"));
      if (!Array.isArray(value.reviewed) || !value.reviewed.includes("declared-route:/alpha")) continue;
      // Simulate a persisted timeout of this exact input in the disposable test cache.
      await rm(file);
      marker = join(cache, root, name.replace(/^agent-/, "timeout-"));
      await writeFile(marker, JSON.stringify({ timeout: true }));
    }
  }
  assert(marker, partial.stderr);
  delete app.env.STORYBOARD_TEST_SPLIT_FAILURE;
  const resumed = await app.analyze(...args);
  const calls = (await app.requests()).filter(({ phase }) => phase === "integrate").slice(first.length);
  assert(calls.length >= 2, resumed.stderr);
  assert(calls[0].bytes < first[0].bytes, JSON.stringify({ first: first[0], resumed: calls[0] }));
  assert.notEqual(calls[0].hashes.files, first[0].hashes.files);
  assert.equal(resumed.plan.structure.relationshipAnalysis.status, "complete");
  t.diagnostic(JSON.stringify({ timedOutInputBytes: first[0].bytes, dividedInputBytes: calls[0].bytes }));
});

test("the terminal selects a mobile root and keeps results open until Exit", { timeout: 55_000, skip: !canRunTerminal }, async (t) => {
  const app = await runFixture(t);
  delete app.env.CI;
  await app.set("main.tsx", router(routes).replace("<Routes>", '<><nav><a href="/alpha">Alpha</a><a href="/gamma">Gamma</a></nav><Routes>')
    .replace("</Routes></BrowserRouter>", "</Routes></></BrowserRouter>"));
  const answers = [
    ["Capture viewport", { keys: "\x1b[A\r" }],
    ["Analysis scope", "2"],
    ["1. Alpha", { keys: "\x1b[B\r" }],
    ["Analysis actions", "6"],
    ["Analysis report", ""],
    ["Analysis actions", "5"],
    ["3. Tablet", "3"],
    ["Analysis actions", "3"],
    ["1. Alpha", ""],
    ["Analysis actions", { keys: "\x1b[A\r" }],
  ];
  const args = ["--app-only", "--guest", "--plan-only", "--no-view", "--max-passes", "1", "--server-url", app.url];
  const result = await withTerminal(app.project, app.env, answers, args, undefined, { workflow: true });
  assert.equal(result.code, 0, stripVTControlCharacters(result.output));
  assert.equal(result.answered, answers.length);
  const text = stripVTControlCharacters(result.output);
  assert.match(text, /390 × 844 · Gamma/);
  const directories = text.split(/\r?\n/).filter((line) => line.startsWith(app.project + "/.app-storyboard/run-"));
  const manifests = await Promise.all(directories.map((directory) => readFile(join(directory, "result.json"), "utf8").then(JSON.parse)));
  assert.deepEqual(manifests.map(({ viewport, screens }) => [viewport, screens.map(({ pathname }) => pathname)]), [
    [{ width: 390, height: 844 }, ["/gamma"]],
    [{ width: 768, height: 1024 }, ["/gamma"]],
    [{ width: 768, height: 1024 }, ["/alpha"]],
  ]);
  assert.equal((await app.requests()).filter(({ mode }) => mode === "discover").length, 2);
});

test("a failed feedback review is attempted once while another entry advances", { timeout: 45_000 }, async (t) => {
  const app = await runFixture(t);
  app.env.STORYBOARD_TEST_REVIEW_FAILURE = "1";
  await app.set("BetaPage.tsx", `import React, { useState } from "react";
export function Beta() {
  const [open, setOpen] = useState(false);
  return <main><h1>Beta</h1><button onClick={() => setOpen(true)}>Open details</button>
    {open && <section><h2>Beta details</h2></section>}</main>;
}`);
  const result = await app.analyze("--app-only", "--plan-only", "--max-passes", "3", "--server-url", app.url);
  assert.ok(result.run.discovery.feedback.passes.length > 1, result.stderr);
  assert.ok(result.run.discovery.targets.some(({ id, status }) => id === "beta-details" && status === "captured"), result.stderr);
  const requests = (await app.requests()).filter(({ phase, entry }) => phase === "feedback" && entry === "declared-route:/alpha");
  assert.equal(requests.length, 1, result.stderr);
  assert.equal(result.run.discovery.feedback.stop, "analysis-failed");
  const retry = await app.analyze("--app-only", "--plan-only", "--max-passes", "3", "--server-url", app.url);
  assert.match(retry.stderr, /Resumed after 2 completed rendering pass/);
  assert.equal((await app.requests()).filter(({ phase, entry }) => phase === "feedback" && entry === "declared-route:/alpha").length, 2);
  t.diagnostic(JSON.stringify(result.metrics));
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
