import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { createServer as createViteServer } from "vite";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/vite-app/", import.meta.url));
const evidence = fileURLToPath(new URL("../.app-storyboard/evidence/", import.meta.url));

test("captures one real screen and reopens it after Vite shuts down", { timeout: 60_000 }, async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "storyboard-test-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const requests = [];
  let redirectRequests = 0;
  const outside = createHttpServer((request, response) => {
    requests.push(request.url);
    response.end("outside test endpoint");
  }).listen(0, "127.0.0.1");
  await once(outside, "listening");
  t.after(() => new Promise((resolve) => outside.close(resolve)));
  const outsideUrl = "http://127.0.0.1:" + outside.address().port;

  const vite = await createViteServer({
    root: fixture,
    configFile: false,
    server: { host: "127.0.0.1", port: 0, hmr: false },
    plugins: [{
      name: "record-test-requests",
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          if (request.url === "/main.jsx?redirect=1") {
            redirectRequests++;
            response.writeHead(302, { location: outsideUrl + "/redirected.js" }).end();
          } else if (request.url.startsWith("/api/")) {
            requests.push(request.url);
            response.end("unexpected API request");
          } else {
            next();
          }
        });
      },
    }],
  });
  t.after(() => vite.close());
  await vite.listen();
  const serverUrl = vite.resolvedUrls.local[0];
  const startUrl = "/?external=" + encodeURIComponent(outsideUrl);

  const result = await exec(process.execPath, [cli, "capture", "--server-url", serverUrl,
    "--start-url", startUrl, "--output", temporary], { cwd: fixture });
  const directory = result.stdout.trim();
  const run = JSON.parse(await readFile(join(directory, "result.json"), "utf8"));
  assert.equal(run.schemaVersion, 1);
  assert.equal(run.projectPath, fixture.replace(/\/$/, ""));
  assert.equal(run.screens.length, 1);
  const [screen] = run.screens;
  assert.equal(screen.title, "Harbor Field Notes");
  assert.equal(screen.instances.length, 1);
  assert.equal(screen.instances[0].states.length, 1);
  assert.equal(screen.instances[0].url, new URL(startUrl, serverUrl).href);
  const preview = await readFile(join(directory, screen.instances[0].states[0].capture.file));
  assert.equal(preview.toString("hex", 0, 8), "89504e470d0a1a0a");
  assert.equal(preview.readUInt32BE(16), 1440);
  assert.equal(preview.readUInt32BE(20), 900);
  assert.equal(redirectRequests, 1);
  assert.deepEqual(requests, []);

  const project = fixture.replace(/\/$/, "");
  const config = join(temporary, "settings.json");
  await writeFile(config, JSON.stringify({ projectPath: relative(temporary, project), serverUrl }));
  const fromConfig = await exec(process.execPath, [cli, "capture", "--config", config, "--output", temporary]);
  const fromConfigRun = JSON.parse(await readFile(join(fromConfig.stdout.trim(), "result.json"), "utf8"));
  assert.equal(fromConfigRun.projectPath, project);
  assert.equal(fromConfigRun.startUrl, serverUrl);

  await writeFile(config, JSON.stringify({ projectPath: "missing", serverUrl: "http://not-local.test" }));
  const configured = await exec(process.execPath, [cli, "capture", "--config", config,
    "--project", project, "--server-url", serverUrl, "--output", temporary]);
  const configuredRun = JSON.parse(await readFile(join(configured.stdout.trim(), "result.json"), "utf8"));
  assert.equal(configuredRun.projectPath, project);

  await vite.close();
  await new Promise((resolve) => outside.close(resolve));
  await assert.rejects(
    exec(process.execPath, [cli, "capture", "--server-url", outsideUrl, "--output", temporary]),
    (error) => error.code === 1 && error.stderr.includes(outsideUrl) && /ECONNREFUSED|ERR_CONNECTION_REFUSED/.test(error.stderr),
  );

  // 01번에서 저장한 형식도 새 뷰어에서 열 수 있어야 한다.
  delete run.startUrls;
  delete run.transitions;
  await writeFile(join(directory, "result.json"), JSON.stringify(run));
  const viewer = spawn(process.execPath, [cli, "view", "--result", directory], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => {
    if (viewer.exitCode === null && viewer.signalCode === null) {
      viewer.kill();
      await once(viewer, "exit");
    }
  });
  const viewerLines = createInterface({ input: viewer.stdout });
  const viewerUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    viewer.stderr.on("data", (chunk) => { stderr += chunk; });
    viewerLines.once("line", resolve);
    viewer.once("exit", () => reject(new Error(stderr || "Viewer exited before reporting a URL")));
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  const failedRequests = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("requestfailed", (request) => failedRequests.push(request.url()));
  page.on("response", (response) => {
    if (!response.ok()) failedRequests.push(response.url());
  });
  await mkdir(evidence, { recursive: true });
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await page.goto(viewerUrl);
    const screenNode = page.getByRole("button", { name: "Open screen Harbor Field Notes", exact: true });
    await screenNode.click();
    await page.getByRole("button", { name: "Information", exact: true }).click();
    const image = page.getByRole("img", { name: "Full capture of Harbor Field Notes" });
    await image.waitFor({ state: "visible" });
    const panelPixel = await image.evaluate(async (element) => {
      await element.decode();
      if (element.naturalWidth !== 1440) throw new Error("The saved screenshot is missing.");
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext("2d");
      context.drawImage(element, 187, 200, 1, 1, 0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data];
    });
    assert.deepEqual(panelPixel, [36, 69, 54, 255], "React rendered and the Save note handler remained untouched");
    const box = await image.boundingBox();
    assert.ok(box.width <= viewport.width);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const displayedImage = await page.request.get(new URL(await image.getAttribute("src"), viewerUrl).href);
    assert.deepEqual(await displayedImage.body(), preview);
    await page.screenshot({ path: join(evidence, `viewer-${viewport.width}.png`), fullPage: true });
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(failedRequests, []);
});
