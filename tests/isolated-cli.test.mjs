import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { captureScope, saveCaptureScope } from "@app-storyboard/core/capture-session";
import { resolveCaptureOptions } from "../packages/cli/dist/config.js";
import { refreshVisualRun, verifyCachedCapture, verifyCaptureContext } from "../packages/cli/dist/visual-refresh.js";

const origin = "http://127.0.0.1:5173";
function options(settings = {}) {
  return resolveCaptureOptions({}, process.cwd(), { projectPath: process.cwd(), settings: { isolatedExploration: true, ...settings } }, origin);
}
async function temp(t) {
  const directory = await mkdtemp(join(tmpdir(), "isolated-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("isolated configuration rejects real read and image permissions before capture", () => {
  for (const network of [{ allowReads: [{ url: "/profile" }] },
    { allowGraphqlReads: [{ url: "/query", operationName: "Me", document: "query Me { me }" }] },
    { imageOrigins: ["https://example.invalid"] }]) {
    assert.throws(() => options({ network }), /isolatedExploration/);
    assert.doesNotThrow(() => options({ network, isolatedExploration: false }));
  }
  assert.equal(options({ network: { mocks: [{ url: "/profile", json: {} }] } }).network.mocks.length, 1);
});

test("guest caches and direct refresh require the same exploration mode and mock scope", async t => {
  const directory = await temp(t);
  const config = options();
  const normal = options({ isolatedExploration: false });
  const saved = { directory, run: { isolatedExploration: true, screens: [], startUrl: origin + "/" } };
  const old = { directory, run: { screens: [], startUrl: origin + "/" } };
  await saveCaptureScope(directory, captureScope(config));
  await verifyCachedCapture(config, saved);
  await verifyCachedCapture(normal, old);
  for (const verify of [verifyCachedCapture, verifyCaptureContext]) {
    await assert.rejects(verify(config, old), /isolatedExploration/);
    await assert.rejects(verify(normal, saved), /isolatedExploration/);
  }
  await assert.rejects(verifyCachedCapture(options({ network: { mocks: [{ url: "/changed", json: {} }] } }), saved), /capture settings/);
  await assert.rejects(refreshVisualRun(config, saved, { ...config.network, imageOrigins: [origin] }), /isolatedExploration/);
  await assert.rejects(refreshVisualRun(config, saved, config.network, true, true), /isolatedExploration/);
});

test("isolated analyze rejects managed sign-in before frontend setup", async t => {
  const project = await temp(t);
  await writeFile(join(project, "app-storyboard.config.json"), JSON.stringify({ isolatedExploration: true }));
  for (const flags of [["--session", "fixture"], ["--reauth"]]) {
    await assert.rejects(promisify(execFile)(process.execPath, ["packages/cli/bin/app-storyboard.js", "analyze",
      "--project", project, "--config", join(project, "app-storyboard.config.json"), "--no-view", ...flags],
    { env: { ...process.env, APP_STORYBOARD_MAX_AI_CALLS: "0" } }), /isolatedExploration/);
  }
});

test("isolated managed Vite disables project proxy rules before listening", async () => {
  const { startAnalysisServer } = await import("../packages/cli/dist/runtime.js");
  const server = { proxy: { "/api": "https://example.invalid" } };
  const vite = { async createServer({ plugins }) {
    const guard = plugins.find(plugin => plugin.name === "storyboard-isolated-server");
    assert.ok(guard);
    guard.configResolved({ server });
    assert.equal(server.proxy, undefined);
    return { listen: async () => {}, close: async () => {}, resolvedUrls: { local: [origin] } };
  } };
  const runtime = await startAnalysisServer({ vite, inline: {}, config: { server, base: "/", port: 5173 } },
    process.cwd(), { isolatedExploration: true });
  await runtime.close();
});

test("isolated refresh rejects live and managed options on a real saved guest run", async t => {
  const { startProject, analyzeProject } = await import("./support/project.mjs");
  const app = await startProject(t, {
    "index.html": "<!doctype html><main><h1>Fixture</h1></main>",
    "app-storyboard.config.json": JSON.stringify({ isolatedExploration: true }),
  });
  const plan = join(await temp(t), "plan.json");
  await writeFile(plan, JSON.stringify({ schemaVersion: 1, projectPath: app.project, app: { summary: "", stack: [], devScript: null },
    inventory: { skillHash: "", fingerprint: "", files: [] }, scenarios: [], fixtures: [], diagnostics: [],
    targets: [{ id: "fixture", title: "Fixture", kind: "route", group: null, parentId: null, path: "/", requiresAuth: false,
      preconditions: [], expect: { visible: [], hidden: [], text: ["Fixture"] }, evidence: [] }] }));
  const { directory, manifest } = await analyzeProject(app, "--plan", plan);
  assert.equal(manifest.isolatedExploration, true);
  const refresh = (...flags) => promisify(execFile)(process.execPath, [join(process.cwd(), "packages/cli/bin/app-storyboard.js"),
    "refresh-images", "--result", directory, "--server-url", app.url, "--no-view", ...flags],
  { cwd: app.project, env: { ...process.env, APP_STORYBOARD_MAX_AI_CALLS: "0" } });
  await refresh();
  for (const flags of [["--live-root"], ["--session", "fixture"], ["--image-origin", origin]])
    await assert.rejects(refresh(...flags), /isolatedExploration/);
  await writeFile(join(app.project, "app-storyboard.config.json"), "{}");
  await assert.rejects(refresh(), /isolatedExploration/);
});
