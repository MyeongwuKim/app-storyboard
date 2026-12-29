import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { openViewer, startProject } from "./support/project.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));
const html = `<!doctype html>
<main><h1>Workshop</h1><button id="open">Open card</button></main>
<script type="module" src="/screen.js"></script>`;
const js = `document.querySelector('#open').onclick = () => {
  document.querySelector('main').insertAdjacentHTML('beforeend', '<section id="card" role="dialog"><h2>Workshop card</h2></section>');
};`;

// Codex 경계의 응답을 고정하고 그 밖의 파일 검증·Playwright·뷰어는 실제로 실행한다.
const testAgent = `#!/usr/bin/env node
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
const output = process.argv[process.argv.indexOf('--output-last-message') + 1];
const condition = (visible) => ({ visible, hidden: [], text: [] });
const scenario = (selector) => ({ id: 'open-card', startUrl: '/index.html', requiresAuth: false,
  steps: [{ targetId: 'card', selector, label: 'Open card', expect: { ...condition(['#card']), url: null } }] });
const evidence = { file: 'index.html', line: 2, quote: '<h1>Workshop</h1>' };
const overlayEvidence = { file: 'screen.js', line: 2, quote: 'Workshop card' };
const target = (id, title, kind, path, parentId, source) => ({ id, title, kind, path, parentId,
  group: 'Workshop', requiresAuth: false, preconditions: [], expect: condition(['h1']), evidence: [source] });
const input = JSON.parse(prompt.split('Input data:\\n').at(-1));
if (prompt.includes('Mode: journey')) {
  fs.writeFileSync(output, JSON.stringify({ targets: [], journeys: [
    { name: 'Use the workshop', goal: 'Open the card', steps: [{ from: 'home', to: 'card', label: 'Open card', role: 'primary', evidence: overlayEvidence }] },
  ] }));
} else if (prompt.includes('Mode: repair')) {
  if (!input.failures.some(({ reason }) => reason.includes('#missing'))) process.exit(2);
  const fixed = scenario('#open');
  fixed.steps[0].expect.visible = ['#card h2'];
  fs.writeFileSync(output, JSON.stringify({ scenarios: [fixed] }));
} else {
  if (input.files.some(({ path }) => path === '.env')) process.exit(3);
  fs.writeFileSync(output, JSON.stringify({ app: { summary: 'Workshop fixture', stack: ['HTML'], devScript: null },
    files: [{ path: 'index.html', summary: 'Entry and action', evidence },
      { path: 'screen.js', summary: 'False source reference', evidence: { ...overlayEvidence, quote: 'Missing source content' } }],
    targets: [{ ...target('home', 'Workshop', 'route', '/index.html', null, evidence), expect: { ...condition(['h1']), hidden: ['#card'] } },
      target('card', 'Workshop card', 'overlay', null, 'home', overlayEvidence),
      { ...target('profile', 'Private profile', 'route', '/profile', null, evidence), requiresAuth: true },
      target('invented', 'Invalid evidence', 'route', '/invented', null, { ...evidence, quote: 'Invented content' })], scenarios: [scenario('#missing')], fixtures: [] }));
}`;

test("tracks verified files, replays a saved plan and repairs a same-URL state in analyze", { timeout: 45_000 }, async (t) => {
  const app = await startProject(t, { "index.html": html, "screen.js": js, ".env": "SHOULD_NOT_BE_SENT=fixture" });
  const agent = join(app.project, ".app-storyboard", "test-codex.cjs");
  await mkdir(join(app.project, ".app-storyboard"));
  await writeFile(agent, testAgent);
  await chmod(agent, 0o755);
  const env = { ...process.env, APP_STORYBOARD_CODEX: agent };
  const { stdout } = await exec(process.execPath, [cli, "discover"], { cwd: app.project, env });
  const planFile = stdout.trim();
  const plan = JSON.parse(await readFile(planFile, "utf8"));
  assert.deepEqual(plan.targets.map(({ id }) => id), ["home", "card", "profile"], JSON.stringify(plan.diagnostics));
  const files = Object.fromEntries(plan.inventory.files.map(({ path, status }) => [path, status]));
  assert.equal(files["index.html"], "analyzed");
  assert.equal(files["screen.js"], "unanalyzed");
  assert.equal(files[".env"], "excluded");
  assert.equal(plan.inventory.files.find(({ path }) => path === "index.html").hash.length, 64);

  const independent = await exec(process.execPath, [cli, "capture", "--plan", planFile, "--server-url", app.url], { cwd: app.project });
  const independentRun = JSON.parse(await readFile(join(independent.stdout.trim(), "result.json"), "utf8"));
  assert.deepEqual(independentRun.discovery.targets.map(({ status }) => status), ["captured", "incomplete", "blocked"]);
  const independentUrl = await openViewer(t, independent.stdout.trim());
  assert.equal((await fetch(independentUrl + "/result.json")).status, 200);

  const repaired = await exec(process.execPath, [cli, "capture", "--plan", planFile, "--repair", "--server-url", app.url],
    { cwd: app.project, env });
  const repairedRun = JSON.parse(await readFile(join(repaired.stdout.trim(), "result.json"), "utf8"));
  assert.equal(repairedRun.discovery.targets.find(({ id }) => id === "card").status, "captured");
  const repairedEdge = repairedRun.discovery.structure.transitions.find(({ from, to, role }) =>
    from === "home" && to === "card" && role !== "hierarchy");
  assert.deepEqual(repairedEdge.condition.visible, ["#card h2"]);
  assert.equal(repairedEdge.execution.status, "verified");

  const processHandle = spawn(process.execPath, [cli, "analyze", "--with-capture", "--server-url", app.url],
    { cwd: app.project, env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => {
    if (processHandle.exitCode === null && processHandle.signalCode === null) {
      const exited = once(processHandle, "exit");
      processHandle.kill();
      await exited;
    }
  });
  let log = "";
  processHandle.stderr.on("data", (chunk) => { log += chunk; });
  const [directory, url] = await new Promise((resolve, reject) => {
    const lines = createInterface({ input: processHandle.stdout });
    let directory;
    lines.on("line", (line) => {
      if (line.startsWith("Viewer: ")) resolve([directory, line.slice("Viewer: ".length)]);
      else if (line.startsWith(app.project)) directory = line;
    });
    processHandle.once("exit", () => reject(new Error(log || "Analyze stopped before starting viewer")));
  });
  const run = JSON.parse(await readFile(join(directory, "result.json"), "utf8"));
  assert.deepEqual(run.screens.map(({ pathname }) => pathname), ["/index.html"]);
  assert.deepEqual(run.discovery.targets.map(({ status }) => status), ["captured", "captured", "blocked"]);
  assert.ok(run.transitions.some(({ label, trigger }) => label === "Open card" && trigger === "scenario-click"));
  assert.ok(run.discovery.diagnostics.some((line) => line.includes("Retried 1")));
  const finalPlan = JSON.parse(await readFile(join(directory, "plan.json"), "utf8"));
  assert.equal(finalPlan.scenarios[0].steps[0].selector, "#open");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(url);
  const coverage = page.getByRole("button", { name: /Analysis progress/ });
  assert.match(await coverage.innerText(), /App targets 2\/3/);
  await coverage.click();
  const panel = page.getByRole("dialog", { name: "Analysis progress" });
  await panel.getByRole("button", { name: /Private profile/ }).click();
  assert.equal(await panel.isVisible(), false);
  await page.getByRole("button", { name: "Close screen details" }).click();
  await page.getByText("Source discovery", { exact: true }).click();
  await page.getByText("2 of 3 discovered targets captured", { exact: true }).waitFor();
  await page.getByText("Source discovery", { exact: true }).click();
  await page.locator(".candidate-frame").getByText("Private profile", { exact: true }).waitFor();
  await page.locator(".screen-card img").evaluateAll((images) => Promise.all(images.map((image) => image.decode())));
});

test("adds an executable interaction missing from the initial source review", async (t) => {
  const app = await startProject(t, { "index.html": html, "screen.js": js });
  const directory = join(app.project, ".app-storyboard");
  await mkdir(directory);
  const agent = join(directory, "flow-codex.cjs");
  await writeFile(agent, testAgent.replace("if (prompt.includes('Mode: repair')) {", `if (input.planning) {
  if (!input.targets.some(({ id }) => id === 'card') || !input.files.some(({ path }) => path === 'index.html') ||
      !input.files.some(({ path }) => path === 'screen.js')) process.exit(7);
  fs.writeFileSync(output, JSON.stringify({ app: { summary: '', stack: [], devScript: null },
    files: [], targets: [], scenarios: [scenario('#open')], fixtures: [] }));
} else if (prompt.includes('Mode: repair')) {`)
    .replace("{ ...overlayEvidence, quote: 'Missing source content' }", "overlayEvidence")
    .replace("scenarios: [scenario('#missing')]", "scenarios: []"));
  await chmod(agent, 0o755);
  const env = { ...process.env, APP_STORYBOARD_CODEX: agent };
  const { stdout } = await exec(process.execPath, [cli, "discover"], { cwd: app.project, env });
  const planFile = stdout.trim();
  const plan = JSON.parse(await readFile(planFile, "utf8"));
  assert.equal(plan.scenarios.find(({ id }) => id === "open-card")?.steps[0].selector, "#open");
  assert(plan.structure.features.some(({ name, targets }) => name === "Use the workshop" && targets.join(",") === "home,card"));
  const capture = await exec(process.execPath, [cli, "capture", "--plan", planFile, "--server-url", app.url], { cwd: app.project });
  const result = JSON.parse(await readFile(join(capture.stdout.trim(), "result.json"), "utf8"));
  assert.equal(result.discovery.targets.find(({ id }) => id === "card").status, "captured");
  assert.ok(result.transitions.some(({ label, trigger }) => label === "Open card" && trigger === "scenario-click"));
});

test("resumes verified files, revisits changes and reviews every source part without the old batch cutoff", { timeout: 30_000 }, async (t) => {
  const project = await mkdtemp(join(tmpdir(), "storyboard-source-coverage-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const output = join(project, ".app-storyboard");
  await mkdir(output);
  const agent = join(output, "review.cjs");
  await writeFile(agent, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const input = JSON.parse(fs.readFileSync(0, 'utf8').split('Input data:\\n').at(-1));
const output = process.argv[process.argv.indexOf('--output-last-message') + 1];
const files = input.files.flatMap((file) => {
  const marker = path.join(path.dirname(process.env.APP_STORYBOARD_CODEX), 'omitted-once');
  if (file.path === 'unit-020.js' && !fs.existsSync(marker)) { fs.writeFileSync(marker, ''); return []; }
  const first = file.content.split('\\n').find((line) => line.split('\\t')[1]?.trim());
  const [line, text] = first.split('\\t');
  return [{ path: file.path, summary: 'Verified fixture source', evidence: { file: file.sourcePath, line: Number(line), quote: text.slice(0, 48) } }];
});
fs.writeFileSync(output, JSON.stringify({ app: { summary: 'Fixture', stack: ['JS'], devScript: null }, files, targets: [], scenarios: [], fixtures: [] }));
`);
  await chmod(agent, 0o755);
  const files = Array.from({ length: 275 }, (_, index) => [`unit-${String(index).padStart(3, "0")}.js`, `export const value = ${index};\n`]);
  await Promise.all(files.map(([name, contents]) => writeFile(join(project, name), contents)));
  await writeFile(join(project, "index.html"), "<main>Before</main>\n");
  await writeFile(join(project, "wide.js"), "const data = '" + "x".repeat(140_000) + "';\n");
  const env = { ...process.env, APP_STORYBOARD_CODEX: agent };
  async function discover(...args) {
    const result = await exec(process.execPath, [cli, "discover", ...args], { cwd: project, env });
    const path = result.stdout.trim();
    const plan = JSON.parse(await readFile(path, "utf8"));
    return { path, plan, log: result.stderr };
  }
  const partial = await discover("--max-batches", "1");
  assert.ok(partial.plan.inventory.files.some(({ status }) => status === "unanalyzed"));
  const oldEntry = partial.plan.inventory.files.find(({ path }) => path === "index.html");
  await writeFile(join(project, "index.html"), "<main>After</main>\n");
  const resumed = await discover("--resume", partial.path);
  assert.match(resumed.log, /Reused verified reviews/);
  assert.doesNotMatch(resumed.log, /still unverified/);
  const reviewed = resumed.plan.inventory.files.filter(({ status }) => status === "analyzed");
  assert.equal(reviewed.length, 277);
  assert.notEqual(reviewed.find(({ path }) => path === "index.html").hash, oldEntry.hash);
  const wide = reviewed.find(({ path }) => path === "wide.js");
  assert.ok(wide.reviewedParts.length > 1);
  assert.ok(wide.reviewedParts.every(({ evidence }) => evidence.file === "wide.js"));
  const again = await discover("--resume", resumed.path);
  assert.match(again.log, /Reused verified reviews for 277 unchanged files/);
  assert.doesNotMatch(again.log, /Discovering source batch/);
});
