import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { acquireAuthentication } from "@app-storyboard/core/auth-browser";
import { networkSettingsSchema, readinessSettingsSchema } from "@app-storyboard/core/result";
import { html, startProject } from "./support/project.mjs";

const exec = promisify(execFile);
const bin = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));
const testPassword = "Storyboard-fixture-586";

async function fixture(t) {
  let generation = 1;
  const writes = [];
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Navigate, Outlet, Route, Routes } from "react-router";
function RequireSession() {
  const value = sessionStorage.getItem("fixture-access");
  return value ? <Outlet /> : <Navigate to="/door" replace />;
}
function Door() {
  const [step, setStep] = React.useState(location.search === "?manual" ? 1 : 0);
  async function signIn(event) {
    event.preventDefault();
    const box = new FormData(event.currentTarget);
    const response = await fetch("/test-session", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(Object.fromEntries(box)) });
    if (!response.ok) return;
    const { access } = await response.json();
    sessionStorage.setItem("fixture-access", access);
    location.assign("/studio");
  }
  return <main><h1>Sign in</h1>{step === 1 && <button onClick={() => setStep(0)}>Continue with a code</button>}
    {step === 0 && <form onSubmit={signIn}><label>Account<input name="account" autoComplete="username" required /></label>
    <label>Passphrase<input name="passphrase" type="password" autoComplete="current-password" required /></label>
    <button type="submit">Proceed</button></form>}</main>;
}
createRoot(document.getElementById("root")).render(<BrowserRouter><Routes>
  <Route path="/" element={<main><h1>Public gallery</h1><Link to="/studio">Studio</Link></main>} />
  <Route path="/door" element={<Door />} />
  <Route element={<RequireSession />}><Route path="/studio" element={<main><h1>Members studio</h1></main>} /></Route>
</Routes></BrowserRouter>);`,
  }, { plugins: [storyboard(), { name: "test-session-api", configureServer(server) {
    server.middlewares.use(async (request, response, next) => {
      const path = new URL(request.url, "http://localhost").pathname;
      if (path === "/studio" && request.headers.cookie && !request.headers.cookie.includes("fixture=" + generation)) {
        response.writeHead(302, { location: "/door" }).end();
      } else if (path === "/test-session" && request.method === "POST") {
        const parts = [];
        for await (const part of request) parts.push(part);
        const body = JSON.parse(Buffer.concat(parts));
        writes.push(body.account === "test-user" && body.passphrase === testPassword);
        if (!writes.at(-1)) return response.writeHead(403).end();
        response.writeHead(200, { "content-type": "application/json", "set-cookie": `fixture=${generation}; Path=/; HttpOnly; SameSite=Lax` });
        response.end(JSON.stringify({ access: "fixture-value" }));
      } else next();
    });
  } }] });
  return { ...app, writes, expire: () => generation++ };
}

function withTerminal(cwd, env, answers) {
  const ptyScript = `
import errno, json, os, pty, subprocess, sys
master, slave = pty.openpty()
answers = json.load(sys.stdin)
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
buffer = b""
index = 0
try:
    while True:
        try:
            data = os.read(master, 8192)
        except OSError as err:
            if err.errno == errno.EIO: break
            raise
        if not data: break
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
        buffer += data
        if index < len(answers):
            prompt, value = answers[index]
            offset = buffer.find(prompt.encode())
            if offset >= 0:
                buffer = buffer[offset + len(prompt.encode()):]
                index += 1
                os.write(master, (value + "\\n").encode())
finally:
    os.close(master)
print("\\nPTY answers:", index)
sys.exit(child.wait())
`;
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-c", ptyScript, process.execPath, bin, "analyze"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.end(JSON.stringify(answers));
    let output = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("Timed out waiting for the local authentication flow.")); }, 50_000);
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => { clearTimeout(timer); resolve({ output, code, answered: Number(/PTY answers: (\d+)/.exec(output)?.[1]) }); });
  });
}

test("ordinary analyze signs in from its terminal menu, masks credentials and reuses the source and session",
  { timeout: 110_000, skip: spawnSync("python3", ["--version"]).status !== 0 }, async (t) => {
  const app = await fixture(t);
  const privateDirectory = await mkdtemp(join(tmpdir(), "storyboard-test-vault-"));
  t.after(() => rm(privateDirectory, { recursive: true, force: true }));
  const agent = join(app.project, ".app-storyboard", "auth-agent.cjs");
  const config = join(app.project, "app-storyboard.config.json");
  await mkdir(join(app.project, ".app-storyboard"), { recursive: true });
  await writeFile(config, JSON.stringify({ serverUrl: app.url, analysis: { noView: true, maxPasses: 2 } }));
  await writeFile(agent, `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0, "utf8");
const input = JSON.parse(prompt.split("Input data:\\n").at(-1));
const output = prompt.includes("Mode: integrate") ? { reviewed: input.entries?.map(({id}) => id) ?? [], targets: [], transitions: [] } :
  { app: { summary: "Synthetic test UI", stack: ["React"], devScript: null }, targets: [], scenarios: [], fixtures: [],
    files: input.files.map(file => {
      const [line, ...content] = file.content.split("\\n").find(item => item.split("\\t")[1]?.trim()).split("\\t");
      return { path: file.path, summary: "Local fixture", evidence: { file: file.sourcePath, line: Number(line), quote: content.join("\\t").trim() } };
    }) };
fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], JSON.stringify(output));`, { mode: 0o700 });
  const env = { ...process.env, APP_STORYBOARD_SESSION_DIR: privateDirectory, APP_STORYBOARD_CODEX: agent, APP_STORYBOARD_CONFIG: config };
  delete env.CI;
  const answer = () => [["Login method", "1"], ["Test ID or email", "test-user"], ["Password (hidden)", testPassword], ["[y/N]", "y"]];
  const first = await withTerminal(app.project, env, answer());
  assert.equal(first.code, 0, first.output.replaceAll(testPassword, "[redacted]"));
  assert.equal(first.answered, 4);
  assert(first.output.includes("Login verified."));
  assert(!first.output.includes(testPassword), "password was echoed");
  assert.deepEqual(app.writes, [true]);
  const [key] = await readdir(privateDirectory);
  const state = join(privateDirectory, key, "default", "session.json");
  assert.equal((await stat(state)).mode & 0o777, 0o600);
  const stateText = await readFile(state, "utf8");
  assert(!stateText.includes(testPassword));
  assert(JSON.parse(stateText).sessionStorage);
  const command = (args = []) => exec(process.execPath, [bin, "analyze", ...args], { cwd: app.project, env });
  const warm = await command();
  assert.match(warm.stderr, /Reused verified test session/);
  assert.match(warm.stderr, /No source batches or rendering were needed/);
  const run = JSON.parse(await readFile(join(warm.stdout.trim(), "result.json"), "utf8"));
  assert.equal(run.session, "storage-state");
  assert(run.screens.some(({ instances }) => instances.some(({ states }) => states.some(({ heading }) => heading === "Members studio"))));
  assert.deepEqual(app.writes, [true]);
  app.expire();
  const expired = await command();
  assert.match(expired.stderr, /saved test session could not be verified/);
  assert.equal(JSON.parse(await readFile(join(expired.stdout.trim(), "result.json"), "utf8")).session, "guest");
  let renewed;
  if (process.platform === "darwin" || process.env.DISPLAY) {
    const driver = join(app.project, ".app-storyboard", "headed-driver.mjs");
    await writeFile(driver, `import {chromium} from "playwright";
const launch = chromium.launch;
chromium.launch = async function (options) {
  const browser = await launch.call(this, options);
  if (options?.headless !== false) return browser;
  const create = browser.newContext.bind(browser);
  browser.newContext = async function (configuration) {
    const context = await create(configuration);
    context.once("page", (page) => {
      void (async () => {
        await page.getByRole("heading", {name:"Sign in"}).waitFor();
        await new Promise(resolve => setTimeout(resolve, 300));
        await page.goto(new URL("/door?manual", page.url()).href);
        await page.getByRole("button", {name:"Continue with a code"}).click();
        await page.getByLabel("Account").fill("test-user");
        await page.getByLabel("Passphrase").fill(${JSON.stringify(testPassword)});
        await page.getByRole("button", {name:"Proceed"}).click();
        await page.getByRole("heading", {name:"Members studio"}).waitFor();
        console.error("Synthetic browser interaction completed.");
      })().catch(() => console.error("Synthetic browser interaction failed."));
    });
    return context;
  };
  return browser;
};`);
    renewed = await withTerminal(app.project, { ...env, NODE_OPTIONS: "--import=" + driver }, [
      ["Login method", "2"], ["Enter for local only)", ""], ["[allow/deny]", "allow"], ["Synthetic browser interaction completed.", "done"],
    ]);
    assert.equal(renewed.answered, 4, renewed.output);
  } else renewed = await withTerminal(app.project, env, answer());
  assert.equal(renewed.code, 0, renewed.output.replaceAll(testPassword, "[redacted]"));
  assert.match(renewed.output, /"files":0,"batches":0/);
  assert.deepEqual(app.writes, [true, true]);
  const forgot = await command(["--forget-session"]);
  assert.match(forgot.stderr, /Removed the selected local test session/);
  await assert.rejects(stat(state), { code: "ENOENT" });
});

test("the separate headed login browser accepts a multi-step manual flow and verifies a new read-only context",
  { timeout: 35_000, skip: process.platform !== "darwin" && !process.env.DISPLAY }, async (t) => {
    const app = await fixture(t);
    const origin = new URL(app.url);
    const launch = chromium.launch;
    let manualPage;
    chromium.launch = async function (options) {
      const browser = await launch.call(this, options);
      if (options?.headless === false) {
        const newContext = browser.newContext.bind(browser);
        browser.newContext = async (settings) => {
          const context = await newContext(settings);
          context.once("page", (page) => { manualPage = page; });
          return context;
        };
      }
      return browser;
    };
    try {
      const requests = [];
      const state = await acquireAuthentication({ server: origin, projectPath: app.project, appDirectory: app.project,
        network: networkSettingsSchema.parse({}), readiness: readinessSettingsSchema.parse({}) },
      { entry: "/door?manual", protectedPaths: ["/studio"], approve: async ({ address }) => {
        requests.push(new URL(address).pathname);
        return requests.at(-1) === "/test-session";
      }, finish: async () => {
        await manualPage.getByRole("button", { name: "Continue with a code" }).click();
        await manualPage.getByLabel("Account").fill("test-user");
        await manualPage.getByLabel("Passphrase").fill(testPassword);
        await manualPage.getByRole("button", { name: "Proceed" }).click();
        await manualPage.getByRole("heading", { name: "Members studio" }).waitFor();
        return true;
      } });
      assert(state);
      assert.deepEqual(app.writes, [true]);
      assert.deepEqual(requests, ["/test-session"]);
    } finally { chromium.launch = launch; }
  });
