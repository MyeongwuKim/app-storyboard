import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import test from "node:test";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { acquireAuthentication, checkAuthConnection } from "@app-storyboard/core/auth-browser";
import { analysisServerSettings, proxyTarget, startAnalysisServer } from "../packages/cli/dist/runtime.js";
import { networkSettingsSchema, readinessSettingsSchema } from "@app-storyboard/core/result";
import { html, startProject } from "./support/project.mjs";
import { canRunTerminal, withTerminal } from "./support/terminal.mjs";

const exec = promisify(execFile);
const bin = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));
const testPassword = "Storyboard-fixture-586";

const authAgent = `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0, "utf8");
const input = JSON.parse(prompt.split("Input data:\\n").at(-1));
const output = prompt.includes("Mode: integrate") ? { reviewed: input.entries?.map(({id}) => id) ?? [], targets: [], transitions: [] } :
  { app: { summary: "Synthetic test UI", stack: ["React"], devScript: null }, targets: [], scenarios: [], fixtures: [],
    files: input.files.map(file => {
      const [line, ...content] = file.content.split("\\n").find(item => item.split("\\t")[1]?.trim()).split("\\t");
      return { path: file.path, summary: "Local fixture", evidence: { file: file.sourcePath, line: Number(line), quote: content.join("\\t").trim() } };
    }) };
fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], JSON.stringify(output));`;

async function fixture(t) {
  let generation = 1;
  let dropNextLogin = false;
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
        if (dropNextLogin) {
          dropNextLogin = false;
          response.destroy();
          return;
        }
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
  return { ...app, writes, expire: () => generation++, dropLogin: () => { dropNextLogin = true; } };
}

test("ordinary analyze signs in from its terminal menu, masks credentials and reuses the source and session",
  { timeout: 110_000, skip: !canRunTerminal }, async (t) => {
  const app = await fixture(t);
  const privateDirectory = await mkdtemp(join(tmpdir(), "storyboard-test-vault-"));
  t.after(() => rm(privateDirectory, { recursive: true, force: true }));
  const agent = join(app.project, ".app-storyboard", "auth-agent.cjs");
  const config = join(app.project, "app-storyboard.config.json");
  await mkdir(join(app.project, ".app-storyboard"), { recursive: true });
  await writeFile(config, JSON.stringify({ serverUrl: app.url, analysis: { noView: true, maxPasses: 2 } }));
  await writeFile(agent, authAgent, { mode: 0o700 });
  const env = { ...process.env, APP_STORYBOARD_SESSION_DIR: privateDirectory, APP_STORYBOARD_CODEX: agent, APP_STORYBOARD_CONFIG: config };
  delete env.CI;
  const deadline = join(privateDirectory, "short-auth-deadline.mjs");
  // Reach the old idle deadline without making every authentication test wait three minutes.
  await writeFile(deadline, `const timeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => timeout(ms === 180_000 || ms === 300_000 ? 100 : ms);`);
  const answer = (approval = "y") => [["Login method", "1"], ["Test ID or email", "test-user"], ["Password (hidden)", testPassword], ["[y/N]", approval]];
  app.dropLogin();
  const answers = [["Login method", "", 350], ["Login method", "\u0004"],
    ...Array.from({ length: 4 }, () => ["Login method", "?"]),
    ["Login method", "1"], ["Test ID or email", "\u001b"],
    ["Login method", "1"], ["Test ID or email", "test-user"], ["Password (hidden)", "Back"],
    ...answer(""), ["Login failed [1-4]", "1"], ...answer("maybe").slice(1), ["[y/N]", " YES "],
    ["Login failed [1-4]", "1", 350], ...answer("aLlOw").slice(1)];
  const first = await withTerminal(app.project, { ...env, NODE_OPTIONS: "--import=" + deadline }, answers, ["--verbose"]);
  assert.equal(first.code, 0, first.output.replaceAll(testPassword, "[redacted]"));
  const loginOutput = stripVTControlCharacters(first.output).split("Protected screens found.").at(-1);
  assert.equal(first.answered, answers.length, loginOutput.slice(0, 600).replaceAll(testPassword, "[redacted]"));
  assert(first.output.includes("Login verified."));
  assert.match(loginOutput, /Cannot connect to the test API.*\/test-session/);
  assert.doesNotMatch(loginOutput.split("Login verified.")[0], /Rendering analysis pass/);
  assert.match(loginOutput, /Rendering analysis pass/);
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
  const missingState = join(privateDirectory, "missing-playwright-state.json");
  const cancelAnswers = [
    ["Login method", "3", 600], ["Playwright session file", missingState], ["Login failed [1-4]", "2"],
    ["Login method", "3"], ["Playwright session file", missingState], ["Login failed [1-4]", "4"],
  ];
  const cancelled = await withTerminal(app.project, env, cancelAnswers, ["--with-capture", "--verbose"]);
  assert.equal(cancelled.code, 130, stripVTControlCharacters(cancelled.output).slice(-1000));
  assert.equal(cancelled.answered, cancelAnswers.length);
  assert.match(cancelled.output, /Authentication cancelled/);
  assert.doesNotMatch(cancelled.output, /Component preview pass|Rendering analysis pass/);
  const interruptedAnswers = [["Login method", { keys: "\x1b[B\x1b[B\r" }], ["Playwright session file", missingState],
    ["Login failed", "\u001b"], ["Login method", null]];
  const interrupted = await withTerminal(app.project, env, interruptedAnswers);
  assert.equal(interrupted.code, 130, stripVTControlCharacters(interrupted.output).slice(-1000));
  assert.equal(interrupted.answered, interruptedAnswers.length);
  assert.match(interrupted.output, /Checkpoint saved:/);
  assert.doesNotMatch(interrupted.output, /Analysis complete/);
  let renewed;
  if (process.platform === "darwin" || process.env.DISPLAY) {
    const driver = join(app.project, ".app-storyboard", "headed-driver.mjs");
    await writeFile(driver, `import {chromium} from "playwright";
const launch = chromium.launch;
let manualWindows = 0;
chromium.launch = async function (options) {
  const browser = await launch.call(this, options);
  if (options?.headless !== false) return browser;
  const create = browser.newContext.bind(browser);
  browser.newContext = async function (configuration) {
    const context = await create(configuration);
    context.once("page", (page) => {
      const window = ++manualWindows;
      void (async () => {
        await page.getByRole("heading", {name:"Sign in"}).waitFor();
        if (window === 1) return page.close();
        if (window === 2) return;
        await new Promise(resolve => setTimeout(resolve, 300));
        await page.goto(new URL("/door?manual", page.url()).href);
        await page.getByRole("button", {name:"Continue with a code"}).click();
        await page.getByLabel("Account").fill("test-user");
        await page.getByLabel("Passphrase").fill(${JSON.stringify(testPassword)});
        const submit = page.getByRole("button", {name:"Proceed"});
        if (window >= 4) {
          for (let i = 0; i < 4; i++) {
            const denied = page.waitForEvent("requestfailed", { predicate: (request) => new URL(request.url()).pathname === "/test-session" });
            await submit.click();
            await denied;
          }
        }
        await submit.click();
        await page.getByRole("heading", {name:"Members studio"}).waitFor();
        console.error("Synthetic browser interaction completed.");
      })().catch(() => console.error("Synthetic browser interaction failed."));
    });
    return context;
  };
  return browser;
};`);
    const manualAnswers = [
      ["Login method", "2"], ["Enter for local only)", ""],
      ["Login method", "2"], ["Enter for local only)", ""], ["Sign in in Chromium", "cancel"],
      ["Login method", "2"], ["Enter for local only)", ""], ["[y/N]", "Back"],
      ["Login method", "2"], ["Enter for local only)", ""], ["[y/N]", "maybe"],
      ...["", " N ", "nO", "DeNy", "Y"].map((value) => ["[y/N]", value, 350]),
      ["Synthetic browser interaction completed.", "done"],
    ];
    renewed = await withTerminal(app.project, { ...env, NODE_OPTIONS: `--import=${driver} --import=${deadline}` }, manualAnswers, ["--verbose"]);
    assert.equal(renewed.answered, manualAnswers.length, stripVTControlCharacters(renewed.output).slice(-1000));
    assert.match(renewed.output, /Login browser closed/);
  } else renewed = await withTerminal(app.project, env, answer(), ["--verbose"]);
  assert.equal(renewed.code, 0, renewed.output.replaceAll(testPassword, "[redacted]"));
  assert.match(stripVTControlCharacters(renewed.output), /Analysis metrics: \{"files":0,"batches":0,/);
  assert.deepEqual(app.writes, [true, true]);
  const forgot = await command(["--forget-session"]);
  assert.match(forgot.stderr, /Removed the selected local test session/);
  await assert.rejects(stat(state), { code: "ENOENT" });
});

test("analyze reuses its Vite server, waits for a separate API, reports CORS and keeps capture read-only",
  { timeout: 100_000, skip: !canRunTerminal }, async (t) => {
    const calls = [];
    let webOrigin;
    let cors = false;
    const api = createServer(async (req, res) => {
      calls.push([req.method, req.url, req.headers.origin]);
      if (cors && req.headers.origin === webOrigin) res.setHeader("access-control-allow-origin", webOrigin);
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "access-control-allow-methods": "POST, GET", "access-control-allow-headers": "content-type, authorization" }).end();
      } else if (req.method === "POST" && req.url === "/auth/session") {
        const parts = [];
        for await (const part of req) parts.push(part);
        const { id, password } = JSON.parse(Buffer.concat(parts));
        if (id !== "test-user" || password !== testPassword) return res.writeHead(403).end();
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: "fixture-token" }));
      } else if (req.method === "GET" && req.url === "/profile" && req.headers.authorization === "Bearer fixture-token") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: "Read-only profile" }));
      } else res.writeHead(404).end();
    });
    api.listen(0, "127.0.0.1");
    await once(api, "listening");
    const apiPort = api.address().port;
    await new Promise((resolve) => api.close(resolve));
    t.after(() => api.listening && new Promise((resolve) => api.close(resolve)));
    const address = `http://127.0.0.1:${apiPort}`;
    const app = await startProject(t, {
      "index.html": html,
      "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Outlet, Route, Routes } from "react-router";
const api = ${JSON.stringify(address)};
function Gate() { return localStorage.getItem("token") ? <Outlet /> : <Navigate to="/login" replace />; }
function Login() {
  return <main><h1>Sign in</h1><form onSubmit={async (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const response = await fetch(api + "/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(Object.fromEntries(data)) });
    if (!response.ok) return;
    const { token } = await response.json();
    localStorage.setItem("token", token);
    location.assign("/studio");
  }}><label>Account<input name="id" autoComplete="username" pattern="[A-Za-z0-9_\\-]+" required /></label><label>Password<input name="password" type="password" required /></label><button>Sign in</button></form></main>;
}
function Studio() {
  const [heading, setHeading] = React.useState("Loading profile");
  React.useEffect(() => {
    void fetch(api + "/profile", { headers: { authorization: "Bearer " + localStorage.getItem("token") } }).then(response => response.json()).then(({name}) => setHeading(name));
    void fetch(api + "/unrelated", { method: "POST" }).catch(() => {});
  }, []);
  return <main><h1>{heading}</h1></main>;
}
createRoot(document.getElementById("root")).render(<BrowserRouter><Routes><Route path="/login" element={<Login />} /><Route element={<Gate />}><Route path="/" element={<Studio />} /><Route path="/studio" element={<Studio />} /></Route></Routes></BrowserRouter>);`,
    }, { server: { port: 0 }, plugins: [storyboard()] });
    webOrigin = new URL(app.url).origin;
    await writeFile(join(app.project, "package.json"), JSON.stringify({ name: "cross-origin-fixture", scripts: {
      dev: `vite --host 127.0.0.1 --port ${new URL(webOrigin).port}`,
    }, devDependencies: { vite: "*" } }));
    await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({
      auth: { loginPath: "/login", protectedPaths: ["/studio"] }, network: { allowReads: [{ url: address + "/profile" }] },
      analysis: { noView: true, maxPasses: 1 },
    }));
    const vault = await mkdtemp(join(tmpdir(), "storyboard-cross-auth-"));
    t.after(() => rm(vault, { recursive: true, force: true }));
    const agent = join(vault, "agent.cjs");
    await writeFile(agent, authAgent, { mode: 0o700 });
    const env = { ...process.env, APP_STORYBOARD_SESSION_DIR: vault, APP_STORYBOARD_CODEX: agent };
    delete env.CI;
    const answers = [["Test API unavailable", "", 250], ["CORS check failed", "", 250], ["Login method", "1"],
      ["Test ID or email", "test-user"], ["Password (hidden)", testPassword], ["Approve authentication request", { keys: "\x1b[D\r" }]];
    let next = 0;
    const analysis = await withTerminal(app.project, env, answers, [], (output) => {
      if (next === 0 && output.includes("Test API unavailable")) { next++; api.listen(apiPort, "127.0.0.1"); }
      if (next === 1 && output.includes("CORS check failed")) { next++; cors = true; }
    });
    const clean = stripVTControlCharacters(analysis.output).replaceAll(testPassword, "[redacted]");
    assert.equal(analysis.code, 0, clean.slice(-4500));
    assert.equal(analysis.answered, answers.length, clean.slice(-4500));
    assert.match(clean, /Reused the project's development server/);
    assert.match(clean, /Test API unavailable[\s\S]+CORS check failed[\s\S]+API connection failed[\s\S]+Login method/);
    assert.match(clean, /Login verified/);
    assert.deepEqual(calls.filter(([method]) => method === "POST"), [["POST", "/auth/session", webOrigin]]);
    assert(calls.some(([method, path]) => method === "GET" && path === "/profile"));
    const runPath = clean.split(/\r?\n/).find((line) => line.startsWith(app.project + "/.app-storyboard/run-"));
    const run = JSON.parse(await readFile(join(runPath, "result.json"), "utf8"));
    assert.equal(run.session, "storage-state");
    assert(run.screens.some(({ instances }) => instances.some(({ states }) => states.some(({ heading, capture }) => heading === "Read-only profile" && capture))));
    const warm = await exec(process.execPath, [bin, "analyze"], { cwd: app.project, env });
    assert.match(warm.stderr, /Reused verified test session/);
    assert.match(warm.stderr, /No source batches or rendering were needed/);
    assert.equal(warm.stdout.trim(), runPath);
    if (process.platform === "darwin" || process.env.DISPLAY) {
      const driver = join(app.project, ".app-storyboard", "cross-origin-driver.mjs");
      await writeFile(driver, `import { chromium } from "playwright";
const launch = chromium.launch.bind(chromium);
chromium.launch = async (options) => {
  const browser = await launch(options);
  if (options?.headless !== false) return browser;
  const create = browser.newContext.bind(browser);
  browser.newContext = async (config) => {
    const context = await create(config);
    context.once("page", (page) => {
      void (async () => {
        await page.getByLabel("Account").fill("test-user");
        await page.getByLabel("Password").fill(${JSON.stringify(testPassword)});
        const submit = page.getByRole("button", { name: "Sign in" });
        for (let attempt = 1; attempt <= 3; attempt++) {
          const denied = page.waitForEvent("requestfailed", { predicate: (request) => new URL(request.url()).pathname === "/auth/session" });
          await submit.click();
          await denied;
          console.error("Manual denial " + attempt + " verified.");
        }
        await submit.click();
        await page.getByRole("heading", { name: "Read-only profile" }).waitFor();
        console.error("Manual API check complete.");
      })().catch(() => console.error("Manual API check failed."));
    });
    return context;
  };
  return browser;
};`);
      const manualAnswers = [["Login method", { keys: "\x1b[B\r" }], ["Approved external HTTPS origins", ""],
        ["Approve authentication request", "yes please"], ["Choose Yes or No", ""], ["Manual denial 1 verified.", { keys: "" }],
        ["Approve authentication request", { keys: "n" }], ["Manual denial 2 verified.", { keys: "" }],
        ["Approve authentication request", { keys: "\x1b[D\x1b[C\r" }], ["Manual denial 3 verified.", { keys: "" }],
        ["Approve authentication request", { keys: "Y" }]];
      const manual = await withTerminal(app.project, { ...env, NODE_OPTIONS: `--import=${driver}` }, manualAnswers, ["--reauth"]);
      const log = stripVTControlCharacters(manual.output).replaceAll(testPassword, "[redacted]");
      assert.equal(manual.code, 0, log.slice(-2500));
      assert.equal(manual.answered, manualAnswers.length, log.slice(-2500));
      assert.match(log, /Login verified/);
      assert.match(log, /Test session saved/);
      assert.match(log, /App Storyboard +v\d+\.\d+\.\d+/);
      assert.match(log, /Endpoint +http:\/\/127\.0\.0\.1:\d+\/auth\/session/);
      assert.match(log, /Scope +One request during this sign-in/);
      assert.match(log, /Analysis (complete|saved with pending work)/);
      assert.deepEqual(calls.filter(([method]) => method === "POST"), Array(2).fill(["POST", "/auth/session", webOrigin]));
    }
  });

test("a managed Vite server keeps the script mode, development port and local proxy rewrite", async (t) => {
  const api = createServer((req, res) => {
    if (req.url !== "/session") return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/plain" }).end("test proxy target");
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => new Promise((resolve) => api.close(resolve)));
  const backend = `http://127.0.0.1:${api.address().port}`;
  const reserved = createServer();
  reserved.listen(0, "127.0.0.1");
  await once(reserved, "listening");
  const port = reserved.address().port;
  await new Promise((resolve) => reserved.close(resolve));
  const directory = await mkdtemp(fileURLToPath(new URL("../.app-storyboard/test-vite-config-", import.meta.url)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "package.json"), JSON.stringify({ scripts: { dev: "vite --mode testenv" } }));
  await writeFile(join(directory, "index.html"), html);
  await writeFile(join(directory, "main.tsx"), `console.log(import.meta.env.VITE_AUTH_URL);`);
  await writeFile(join(directory, ".env.testenv"), "VITE_AUTH_URL=/api/session\n");
  await writeFile(join(directory, "vite.config.mjs"), `export default { server: { host: "127.0.0.1", port: ${port}, proxy: { "/api": {
    target: ${JSON.stringify(backend)}, rewrite: (path) => path.replace(/^\\/api/, ""),
  } } } };`);
  const settings = await analysisServerSettings(directory, "dev");
  assert.equal(settings.config.env.VITE_AUTH_URL, "/api/session");
  const runtime = await startAnalysisServer(settings, directory, {});
  try {
    assert.equal(runtime.reused, false);
    assert.equal(new URL(runtime.url).port, String(port));
    const origin = new URL(runtime.url);
    const endpoint = new URL("/api/session", origin);
    const connection = { proxy: (url) => proxyTarget(settings.config.server.proxy, url) };
    assert.deepEqual(await checkAuthConnection(origin, { url: endpoint.href, method: "POST", headers: ["content-type"] }, connection),
      { url: endpoint.href, target: backend + "/session", origin: origin.origin, state: "ready" });
    assert.equal(await fetch(endpoint).then((res) => res.text()), "test proxy target");
    const blocked = await checkAuthConnection(origin, { url: endpoint.href, method: "POST", headers: [] },
      { proxy: () => new URL("https://example.invalid/session") });
    assert.equal(blocked.state, "blocked");
  } finally { await runtime.close(); }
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
