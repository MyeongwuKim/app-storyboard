import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { syntheticImage } from "../packages/core/dist/synthetic-image.js";
import { captureStoryboard } from "@app-storyboard/core/capture";
import { resolveCaptureOptions, resolveProjectSettings } from "../packages/cli/dist/config.js";
import { readRun } from "../packages/cli/dist/analysis-cache.js";
import { readVisualResult } from "../packages/cli/dist/visual-cache.js";
import { refreshVisualRun, verifyCachedCapture } from "../packages/cli/dist/visual-refresh.js";
import { withAnalysisProgress } from "../packages/cli/dist/progress.js";
import { analyzeProject, startProject } from "./support/project.mjs";

const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));
const exec = promisify(execFile);

// 같은 진입 조건으로 실제 촬영과 이미지 재보완을 비교할 로컬 계정 화면을 지정한다.
function accountPlan(projectPath) {
  return { schemaVersion: 1, projectPath, app: { summary: "", stack: [], devScript: null },
    inventory: { skillHash: "", fingerprint: "", files: [] }, scenarios: [], fixtures: [], diagnostics: [],
    targets: [{ id: "account", title: "Account", kind: "route", group: null, parentId: null, path: "/", requiresAuth: false,
      preconditions: [], expect: { visible: [], hidden: [], text: ["Account"] }, evidence: [] }] };
}

test("image refresh preserves the original account and data settings and only updates its own saved run", async (t) => {
  const hits = [];
  const images = createServer((request, response) => {
    hits.push(request.url);
    response.writeHead(200, { "Content-Type": "image/png" });
    response.end(syntheticImage("test"));
  });
  await new Promise((resolve, reject) => images.listen(0, "127.0.0.1", resolve).once("error", reject));
  t.after(() => new Promise(resolve => images.close(resolve)));
  const imageOrigin = "http://127.0.0.1:" + images.address().port;
  const app = await startProject(t, {
    "index.html": `<!doctype html><main><h1>Account</h1><img src="${imageOrigin}/photo.png" width="90" height="90"></main>`,
  });
  const privateDir = await mkdtemp(join(tmpdir(), "storyboard-test-images-"));
  t.after(() => rm(privateDir, { recursive: true, force: true }));
  const plan = join(privateDir, "plan.json");
  const origin = new URL(app.url).origin;
  const config = join(privateDir, "config.json");
  const storage = join(privateDir, "session.json");
  const setAccount = value => writeFile(storage, JSON.stringify({ cookies: [], origins: [{ origin, localStorage: [{ name: "fixture", value }] }] }));
  await setAccount("account-one-private");
  await writeFile(plan, JSON.stringify(accountPlan(app.project)));
  const { directory, manifest } = await analyzeProject(app, "--plan", plan, "--storage-state", storage);
  const output = join(app.project, ".app-storyboard");
  const original = await readFile(join(directory, "result.json"), "utf8");
  assert.equal(manifest.screens[0].instances[0].states[0].visual.status, "partial");
  assert.doesNotMatch(original, /account-one-private/);
  assert.match(await readFile(join(directory, ".capture-scope"), "utf8"), /^[0-9a-f]{64}$/);
  const command = (...args) => exec(process.execPath, [cli, ...args, "--server-url", app.url, "--no-view"], {
    cwd: app.project, env: { ...process.env, APP_STORYBOARD_SESSION_DIR: privateDir, APP_STORYBOARD_CODEX: join(privateDir, "disabled") },
  });
  const refresh = (source, ...args) => command("refresh-images", "--result", source, "--image-origin", imageOrigin, ...args);
  const flags = { project: app.project, "storage-state": storage };
  const options = resolveCaptureOptions(flags, app.project, await resolveProjectSettings(flags, app.project), app.url);
  const saved = await readRun(output, basename(directory));
  const { scope } = await verifyCachedCapture(options, saved);
  await assert.rejects(verifyCachedCapture({ ...options, privacy: { ...options.privacy, mask: [".new-mask"] } }, saved),
    /Cannot verify the original test session/);
  for (const replaceUrl of [
    run => { run.startUrl = imageOrigin; },
    run => { run.startUrls = [app.url, imageOrigin]; },
    run => { run.screens[0].instances[0].url = imageOrigin; },
    run => { run.screens[0].instances[0].states[0].url = imageOrigin; },
  ]) {
    const changed = structuredClone(saved);
    replaceUrl(changed.run);
    await assert.rejects(verifyCachedCapture(options, changed), /must match the frontend origin/);
  }
  const changed = structuredClone(manifest);
  changed.screens[0].instances[0].states[0].url = imageOrigin;
  await writeFile(join(directory, "result.json"), JSON.stringify(changed));
  await assert.rejects(refresh(directory, "--storage-state", storage), /must match the frontend origin/);
  await writeFile(join(directory, "result.json"), original);

  await setAccount("account-two-private");
  await assert.rejects(verifyCachedCapture(options, saved), /Cannot verify the original test session/);
  await assert.rejects(captureStoryboard({ ...options, expectedScope: scope }), /session changed after cache selection/);
  await assert.rejects(refresh(directory, "--storage-state", storage), /Cannot verify the original test session/);
  await writeFile(config, JSON.stringify({ storageState: "./session.json", analysis: { reuseResult: directory } }));
  await assert.rejects(command("analyze", "--plan", plan, "--config", config), /Cannot verify the original test session/);
  await setAccount("account-one-private");
  await writeFile(config, JSON.stringify({ storageState: "./session.json", network: { mocks: [{ url: "/profile", json: { id: 2 } }] } }));
  await assert.rejects(refresh(directory, "--config", config), /Cannot verify the original test session/);
  assert.ok(!(await readdir(output)).some(name => name.startsWith("image-origins-")));
  assert.deepEqual(hits, []);

  const guest = await analyzeProject(app, "--plan", plan);
  await assert.rejects(refresh(guest.directory, "--storage-state", storage), /guest capture/);
  await writeFile(config, JSON.stringify({ storageState: "./session.json" }));
  const refreshed = (await refresh(directory, "--config", config)).stdout.trim();
  assert.notEqual(refreshed, directory);
  const result = JSON.parse(await readFile(join(refreshed, "result.json"), "utf8"));
  assert.equal(result.visualRefresh.refreshed, 1);
  assert.equal(result.screens[0].instances[0].states[0].visual.status, "ready");
  assert.deepEqual(hits, ["/photo.png"]);
  assert.equal(await readFile(join(directory, "result.json"), "utf8"), original);
  const latest = async source => (await readVisualResult(await readRun(output, basename(source)))).directory;
  assert.equal(await latest(directory), refreshed);
  assert.equal(await latest(guest.directory), guest.directory);
  const updated = await readRun(output, basename(refreshed));
  assert.equal((await refreshVisualRun(options, updated, options.network)).summary.selected, 0);
  await setAccount("account-two-private");
  await assert.rejects(refreshVisualRun(options, updated, options.network), /Cannot verify the original test session/);
  await assert.rejects(refresh(refreshed, "--config", config), /Cannot verify the original test session/);
});

test("image refresh saves new full pages, keeps the last complete pair on failure and retries with updated positions", async t => {
  const screen = (height, showOld = false) => `<!doctype html><style>
    html,body {height:100%;overflow:hidden;margin:0} main {height:100%;overflow:auto}
    h1 {margin:0} button {display:block;height:40px}
  </style><main>
    <div style="height:${height}px"><h1>Account</h1><img src="/photo.png" width="90" height="90"></div>
    <button>Details</button>${showOld ? "<button>Previous offer</button>" : ""}
  </main><script>fetch("/profile.json")</script>`;
  const app = await startProject(t, {
    "index.html": screen(240, true),
    "public/photo.png": "invalid image",
    "public/profile.json": JSON.stringify({ id: 42 }),
    "app-storyboard.config.json": JSON.stringify({ viewport: "mobile", network: { allowReads: [{ url: "/profile.json" }] } }),
  });
  const plan = join(app.project, "plan.json");
  await writeFile(plan, JSON.stringify(accountPlan(app.project)));
  const { directory } = await analyzeProject(app, "--plan", plan);
  const flags = { project: app.project };
  const options = resolveCaptureOptions(flags, app.project, await resolveProjectSettings(flags, app.project), app.url);
  const saved = await readRun(options.outputDirectory, basename(directory));
  const first = result => result.run.screens[0].instances[0].states[0];
  const refresh = async (source, html, compare = false) => {
    await writeFile(join(app.project, "index.html"), html);
    const events = [];
    const result = await withAnalysisProgress({ send: event => events.push(event) },
      () => refreshVisualRun(options, source, options.network, true, compare));
    const persisted = await readRun(options.outputDirectory, basename(result.directory));
    const render = events.findLast(e => e.type === "stage" && e.stage === "render")?.status;
    const screens = events.findLast(e => e.type === "metrics" && e.values.screens)?.values.screens;
    return { ...persisted, render, screens };
  };
  const checkPartial = result => {
    const { selected, refreshed, failed, comparisonFrames = 0 } = result.run.visualRefresh;
    assert.deepEqual({ selected, refreshed, failed, comparisonFrames }, { selected: 1, refreshed: 0, failed: 1, comparisonFrames: 0 });
    assert.equal(result.render, "partial");
    assert.equal(result.screens.failed, 1);
    assert.equal(result.screens.rendered + result.screens.failed, result.screens.discovered);
    assert.match(result.run.diagnostics.at(-1).message, /limit/);
  };
  const checkFull = async (source, state, height) => {
    assert.equal(state.fullCapture?.kind, "full-page");
    assert.equal(state.fullCapture.scrollRegions, 1);
    assert.equal(state.fullCapture.capturedAt, state.capture.capturedAt);
    assert.equal(state.scrollCaptureIssue, undefined);
    const png = await readFile(join(source.directory, state.fullCapture.file));
    assert.deepEqual([state.fullCapture.width, state.fullCapture.height], [390, height]);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [390, height]);
  };
  assert.equal(first(saved).fullCapture, undefined);
  assert.equal(first(saved).readiness.status, "ready");
  assert.equal(first(saved).visual.status, "partial");
  const expanded = await refresh(saved, screen(824, true));
  await checkFull(expanded, first(expanded), 904);
  assert.equal(first(expanded).elements.find(e => e.name === "Details").viewportClip.height, 20);
  const hidden = first(expanded).elements.find(e => e.name === "Previous offer");
  assert.ok(hidden.fullBounds);
  assert.equal(hidden.viewportClip, null);

  await writeFile(join(app.project, "public/photo.png"), syntheticImage("test"));
  const failed = await refresh(expanded, screen(20000));
  checkPartial(failed);
  assert.deepEqual(first(failed), first(expanded));
  for (const { file } of [first(expanded).capture, first(expanded).fullCapture]) {
    assert.deepEqual(await readFile(join(failed.directory, file)), await readFile(join(expanded.directory, file)));
  }
  const recovered = await refresh(failed, screen(1440));
  await checkFull(recovered, first(recovered), 1480);
  assert.equal(first(recovered).visual.status, "ready");
  const old = first(recovered).elements.find(e => e.name === "Previous offer");
  assert.equal(old?.bounds, undefined);
  assert.equal(old?.fullBounds, undefined);
  assert.equal(old?.viewportClip, undefined);
  const details = first(recovered).elements.find(e => e.name === "Details");
  assert.equal(details.fullBounds.y, 1440);
  assert.equal(details.viewportClip, null);

  const partial = await refresh(saved, screen(20000));
  assert.equal(first(partial).fullCapture, undefined);
  assert.equal(first(partial).scrollCaptureIssue, "limit");
  checkPartial(partial);
  const stillPartial = await refresh(partial, screen(21000, true));
  checkPartial(stillPartial);
  assert.deepEqual(first(stillPartial), first(partial));
  const retried = await refresh(stillPartial, screen(1120));
  await checkFull(retried, first(retried), 1160);
  assert.equal(retried.render, "done");
  assert.equal(retried.run.visualRefresh.refreshed, 1);

  const shorter = await refresh(expanded, screen(240));
  assert.equal(first(shorter).fullCapture, undefined);
  assert.equal(first(shorter).scrollCaptureIssue, undefined);
  assert.equal(first(shorter).elements.find(e => e.name === "Details").bounds.y, 240);
  assert.equal(first(shorter).elements.find(e => e.name === "Details").viewportClip, undefined);

  // 합성 루트가 이미 수집됐다고 가정하고 비교 화면만 로컬 테스트 API에서 다시 읽는다.
  recovered.run.navigation = { roots: [{ url: app.url, label: "Account" }], externalEntries: [] };
  first(recovered).network.responses[0].source = "generated-mock";
  const incomplete = await refresh(recovered, screen(20000), true);
  const comparisons = result => result.run.screens[0].instances[0].states.filter(s => s.label === "Test API comparison");
  assert.equal(comparisons(incomplete)[0].scrollCaptureIssue, "limit");
  checkPartial(incomplete);
  const stillIncomplete = await refresh(incomplete, screen(21000, true), true);
  checkPartial(stillIncomplete);
  assert.deepEqual(comparisons(stillIncomplete), comparisons(incomplete));
  const compared = await refresh(stillIncomplete, screen(1280), true);
  assert.equal(compared.run.visualRefresh.failed, 0);
  assert.equal(compared.run.visualRefresh.comparisonFrames, 1);
  assert.equal(compared.render, "done");
  assert.deepEqual(compared.screens, { discovered: 2, rendered: 2, failed: 0 });
  assert.equal(comparisons(compared).length, 1);
  const [live] = comparisons(compared);
  await checkFull(compared, live, 1320);
  assert.equal(live.elements.find(e => e.name === "Details").fullBounds.y, 1280);
});
