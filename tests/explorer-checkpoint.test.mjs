import assert from "node:assert/strict";
import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { link, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { startProject } from "./support/project.mjs";

const cli = join(process.cwd(), "packages/cli/bin/app-storyboard.js");

test("capture --resume requires explicit isolation before opening a checkpoint", async () => {
  await assert.rejects(promisify(execFile)(process.execPath,
    [cli, "capture", "--resume", "run-missing", "--server-url", "http://127.0.0.1:5173"]), /isolatedExploration/);
});

test("isolated CLI resumes only the signed snapshot with the same source, scope and images", async t => {
  const source = "<!doctype html><main><h1>Sample</h1></main>";
  const config = { isolatedExploration: true, maxNodes: 2 };
  const app = await startProject(t, { "index.html": source, "app-storyboard.config.json": JSON.stringify(config) });
  const home = await mkdtemp(join(tmpdir(), "explorer-session-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const storage = join(home, "test-storage.json");
  const session = value => writeFile(storage, JSON.stringify({ cookies: [], origins: [
    { origin: new URL(app.url).origin, localStorage: [{ name: "test", value }] }] }));
  await session("private-fixture-001");
  const capture = async (...args) => (await promisify(execFile)(process.execPath,
    [cli, "capture", "--server-url", app.url, "--storage-state", storage, ...args],
    { cwd: app.project, env: { ...process.env, APP_STORYBOARD_SESSION_DIR: home, APP_STORYBOARD_MAX_AI_CALLS: "0" } })).stdout.trim();
  const directory = await capture();
  const file = join(directory, "checkpoint.json");
  const original = await readFile(file, "utf8");
  assert.doesNotMatch(original, /private-fixture/);
  const snapshot = JSON.parse(original);
  const image = join(directory, snapshot.screens[0].instances[0].states[0].capture.file);
  await unlink(join(directory, "result.json"));
  await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({ ...config, maxNodes: 5 }));
  const resumed = await capture("--resume", file);
  assert.notEqual(resumed, directory);
  const saved = JSON.parse(await readFile(join(resumed, "result.json")));
  assert.equal(saved.screens.length, 1);
  assert.equal(saved.captureMetrics.stages.visit?.count ?? 0, 0);
  assert.equal(saved.screens[0].instances[0].states[0].capture.capturedAt,
    snapshot.screens[0].instances[0].states[0].capture.capturedAt);
  assert.equal(saved.limits.maxNodes, 5);
  assert.equal(await readFile(file, "utf8"), original);
  const reject = (...flags) => assert.rejects(capture("--resume", directory, ...flags), error => /checkpoint/i.test(error.stderr));
  await reject("--start-url", "/other");
  await reject("--viewport", "mobile");
  await session("private-fixture-002");
  await reject();
  await session("private-fixture-001");
  await writeFile(join(app.project, "index.html"), source + "changed");
  await reject();
  await writeFile(join(app.project, "index.html"), source);
  await writeFile(file, JSON.stringify({ ...snapshot, startUrl: app.url + "other" }));
  await reject();
  await writeFile(file, original);
  await rename(image, image + ".saved");
  await symlink(image + ".saved", image);
  await reject();
  await unlink(image);
  await link(image + ".saved", image);
  await reject();
  await unlink(image);
  await writeFile(image, "altered image");
  await reject();
});

test("managed Vite resumes at its authenticated loopback origin without specifying the previous random port", async t => {
  const app = await startProject(t, { "index.html": "<main>Local fixture</main>",
    "app-storyboard.config.json": JSON.stringify({ isolatedExploration: true }) });
  const home = await mkdtemp(join(tmpdir(), "explorer-session-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const capture = async (...args) => (await promisify(execFile)(process.execPath, [cli, "capture", ...args],
    { cwd: app.project, env: { ...process.env, APP_STORYBOARD_SESSION_DIR: home } })).stdout.trim();
  const first = await capture();
  // 다른 Vite 프로젝트가 기본 포트를 선점해도 인증된 재개 주소가 바뀌면 안 된다.
  await startProject(t, { "index.html": "<main>Another local project</main>" });
  const second = await capture("--resume", first);
  const result = async directory => JSON.parse(await readFile(join(directory, "result.json")));
  assert.equal((await result(first)).startUrl, (await result(second)).startUrl);
});

test("SIGKILL between screens leaves the first frame reusable without result.json", async t => {
  let stop;
  const app = await startProject(t, {
    "index.html": "<main><h1>Start</h1></main>", "second.html": "<main><h1>Second</h1></main>",
    "app-storyboard.config.json": JSON.stringify({ isolatedExploration: true, startUrls: ["/", "/second.html"] }),
  }, { plugins: [{ name: "interrupt-second-visit", configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (req.url === "/second.html" && stop) {
        stop();
        stop = undefined;
        return res.end();
      }
      next();
    });
  } }] });
  const home = await mkdtemp(join(tmpdir(), "explorer-session-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const args = [cli, "capture", "--server-url", app.url];
  const options = { cwd: app.project, env: { ...process.env, APP_STORYBOARD_SESSION_DIR: home, APP_STORYBOARD_MAX_AI_CALLS: "0" } };
  const child = spawn(process.execPath, args, options);
  stop = () => child.kill("SIGKILL");
  const [code, signal] = await once(child, "exit");
  assert.equal(signal, "SIGKILL", "Unexpected process exit " + code);
  const output = join(app.project, ".app-storyboard");
  const directory = join(output, (await readdir(output)).find(name => name.startsWith("run-")));
  await assert.rejects(readFile(join(directory, "result.json")), { code: "ENOENT" });
  const first = JSON.parse(await readFile(join(directory, "checkpoint.json")));
  assert.equal(first.screens.length, 1);
  const result = await promisify(execFile)(process.execPath, [...args, "--resume", directory], options);
  const run = JSON.parse(await readFile(join(result.stdout.trim(), "result.json")));
  assert.equal(run.screens.length, 2);
  assert.equal(run.captureMetrics.stages.visit.count, 1);
  assert.equal(run.screens[0].instances[0].states[0].capture.capturedAt,
    first.screens[0].instances[0].states[0].capture.capturedAt);
});
