import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import test from "node:test";
import { indexSourceRelations } from "../packages/core/dist/source-relations.js";
import { resolveFrontend } from "../packages/cli/dist/frontend.js";
import { legacyDiscoverySkill } from "../packages/cli/dist/discovery.js";
import { fingerprint } from "../packages/cli/dist/inventory.js";
import { canRunTerminal, withTerminal } from "./support/terminal.mjs";

const exec = promisify(execFile);
const workspace = fileURLToPath(new URL("../", import.meta.url));
const bin = join(workspace, "packages/cli/bin/app-storyboard.js");
const app = "clients/website";
const agent = `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0,"utf8");
const input = JSON.parse(prompt.split("Input data:\\n").at(-1));
const answer = prompt.includes("Mode: integrate")
  ? { reviewed: input.entries?.map(({ id }) => id) ?? [], targets: [], transitions: [] }
  : { app: { summary: "Fixture", stack: ["React"], devScript: "dev" }, targets: [], scenarios: [], fixtures: [],
      files: input.files.map(file => {
        const [line, ...pieces] = file.content.split("\\n").find(item => item.split("\\t")[1]?.trim()).split("\\t");
        return { path: file.path, summary: "Reviewed source", evidence: { file: file.sourcePath, line: Number(line), quote: pieces.join("\\t").trim().slice(0, 100) } };
      }) };
fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], JSON.stringify(answer));
`;

async function fixture(t, files) {
  const root = await mkdtemp(join(workspace, ".app-storyboard/frontend-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function put(path, contents) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  const packageJson = JSON.stringify({ name: "@fixture/ui", scripts: { dev: "vite" },
    dependencies: { react: "*", "react-dom": "*", "react-router": "*" }, devDependencies: { vite: "*" } });
  for (const [path, contents] of Object.entries({ "package.json": '{"name":"fixture"}', "pnpm-workspace.yaml": "packages:\n  - clients/*\n",
    [app + "/package.json"]: packageJson, [app + "/index.html"]: '<!doctype html><div id="root"></div><script type="module" src="/main.tsx"></script>',
    ...files })) await put(path, contents);
  const executable = join(root, ".app-storyboard/agent.cjs");
  await mkdir(dirname(executable), { recursive: true });
  await writeFile(executable, agent, { mode: 0o700 });
  const env = { ...process.env, APP_STORYBOARD_CODEX: executable, APP_STORYBOARD_CONFIG: join(root, "app-storyboard.config.json") };
  return { root, put, packageJson, env, analyze: () => exec(process.execPath, [bin, "analyze"], { cwd: root, env }) };
}

async function availablePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("bare analyze selects a workspace web app, reuses its saved workspace review and captures a configured test session", { timeout: 55_000 }, async (t) => {
  const files = {
    [app + "/factory.ts"]: 'export {createBrowserRouter as startBrowser, createHashRouter as startMobile} from "react-router";',
    [app + "/router.tsx"]: `import React from 'react';
import { Link, RouterProvider } from 'react-router';
import { startBrowser, startMobile } from './factory';
function useRealRouter(routes: Parameters<typeof startBrowser>[0]) {
  const factory = location.hash ? startMobile : startBrowser;
  return factory(routes);
}
function Account() {
  const [label, setLabel] = React.useState("");
  React.useEffect(() => { if (localStorage.getItem("fixture-session")) fetch("/api/label").then(response => response.json()).then(data => setLabel(data.title)); }, []);
  return label ? <><h1>{label}</h1><Link to="/detail/7">Detail</Link></> : <h1>Sign in</h1>;
}
function definitions() {
  return [{path:"/", element:<Account/>}, {path:"/detail/:id", element:<h1>Original detail</h1>}];
}
export function App() { return <RouterProvider router={useRealRouter(definitions())} />; }`,
    [app + "/main.tsx"]: 'import React from "react"; import {createRoot} from "react-dom/client"; import {App} from "./router"; createRoot(document.getElementById("root")!).render(<App/>);',
    "system/version.ts": "export const version = 1;",
  };
  const fixtureApp = await fixture(t, files);
  const { root, put } = fixtureApp;
  const index = indexSourceRelations(root, Object.keys(files), { appDirectory: join(root, app) });
  assert.deepEqual([...index.declaredRoutes.keys()], ["/", "/detail/:id"]);
  const port = await availablePort();
  const origin = "http://127.0.0.1:" + port;
  await put(".app-storyboard/storage.json", JSON.stringify({ cookies: [], origins: [{ origin, localStorage: [{ name: "fixture-session", value: "local-only" }] }] }));
  const skill = await readFile(join(workspace, "packages/cli/skills/storyboard-discovery/SKILL.md"), "utf8");
  const old = { schemaVersion: 1, projectPath: root, app: { summary: "Previous review", stack: ["React"], devScript: "dev" },
    targets: [], scenarios: [], fixtures: [], diagnostics: [], inventory: { skillHash: fingerprint(legacyDiscoverySkill(skill)), fingerprint: "legacy",
      files: Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.byteLength(text), status: "analyzed", hash: fingerprint(text),
        summary: "Verified source", evidence: { file: path, line: 1, quote: text.split("\n")[0] } })) } };
  const checkpoint = ".app-storyboard/discovery-legacy/plan.json";
  const saved = JSON.stringify(old);
  await put(checkpoint, saved);
  await put("app-storyboard.config.json", JSON.stringify({ serverPort: port, storageState: ".app-storyboard/storage.json",
    readiness: { screens: [{ path: "/", text: ["Original account"] }] },
    network: { mocks: [{ url: "/api/label", json: { title: "Original account" } }] },
    analysis: { plan: checkpoint, maxPasses: 1, noView: true } }));
  const result = await fixtureApp.analyze();
  assert.match(result.stderr, /Frontend: .*clients\/website/);
  assert.match(result.stderr, /Reused verified reviews for 4 unchanged files/);
  assert.match(result.stderr, /Resuming unfinished discovery and relationships before capture/);
  assert.match(result.stderr, /Integrating source relationships/);
  assert.match(result.stderr, /Rendering analysis pass 1\/1/);
  const run = JSON.parse(await readFile(join(result.stdout.trim(), "result.json"), "utf8"));
  assert.equal(run.session, "storage-state");
  assert.equal(run.discovery.feedback.passes.length, 1);
  assert(run.screens.some(({ pathname, instances }) => pathname === "/" && instances[0].states[0].heading === "Original account"));
  assert(run.screens.some(({ pathname, instances }) => pathname === "/detail/:id" && instances[0].states[0].heading === "Original detail"));
  assert(run.transitions.length > 0);
  assert.equal(run.discovery.wireframes, undefined);
  assert.equal(await readFile(join(root, checkpoint), "utf8"), saved);
});

test("workspace app ambiguity requires an explicit frontend", async (t) => {
  const { root, put, packageJson } = await fixture(t, {});
  await put("clients/other/package.json", packageJson.replace("@fixture/ui", "@fixture/other"));
  await put("clients/other/index.html", "<main>Other</main>");
  await assert.rejects(resolveFrontend(root), /Multiple frontend apps.*--app/);
  assert.equal((await resolveFrontend(root, "@fixture/other")).path, "clients/other");
});

test("a rendered error cannot complete bare analyze or open an empty viewer", { timeout: 35_000 }, async (t) => {
  const testApp = await fixture(t, { [app + "/main.tsx"]: 'throw new Error("browser fixture crashed");' });
  const serverPort = await availablePort();
  await testApp.put("app-storyboard.config.json", JSON.stringify({ serverPort, maxDurationMs: 5500, readiness: { maxWaitMs: 1200 },
    analysis: { maxPasses: 1 } }));
  await assert.rejects(testApp.analyze(), (error) => {
    assert.match(error.stderr, /No verified UI screens were rendered/);
    assert.match(error.stderr, /Saved diagnostics:/);
    assert.doesNotMatch(error.stdout, /Viewer:/);
    return true;
  });
});

test("the interactive dashboard leaves a failed-stage diagnosis and a saved checkpoint",
  { timeout: 35_000, skip: !canRunTerminal }, async (t) => {
    const appFixture = await fixture(t, { [app + "/main.tsx"]: 'throw new Error("browser fixture crashed");' });
    await appFixture.put("app-storyboard.config.json", JSON.stringify({ serverPort: await availablePort(), maxDurationMs: 5500, readiness: { maxWaitMs: 1200 },
      analysis: { maxPasses: 1 } }));
    const env = { ...appFixture.env };
    delete env.CI;
    const terminal = await withTerminal(appFixture.root, env);
    const output = stripVTControlCharacters(terminal.output);
    assert.equal(terminal.code, 1, output);
    assert.match(output, /Analysis failed · Render original screens/);
    assert.match(output, /No verified UI screens were rendered/);
    assert.doesNotMatch(output, /Viewer:/);
    const checkpoint = output.match(/Checkpoint saved: ([^\r\n]+)/)?.[1];
    assert(checkpoint, output);
    assert(JSON.parse(await readFile(checkpoint, "utf8")));
  });
