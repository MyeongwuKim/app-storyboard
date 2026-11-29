import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { createServer as createViteServer } from "vite";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/link-flow/", import.meta.url));
const evidence = fileURLToPath(new URL("../.app-storyboard/evidence/", import.meta.url));

test("crawls unique internal URLs and opens a real destination from a directed edge", { timeout: 45_000 }, async (t) => {
  const output = await mkdtemp(join(tmpdir(), "storyboard-flow-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const externalVisits = [];
  const external = createHttpServer((request, response) => {
    externalVisits.push(request.url);
    response.end("external test endpoint");
  }).listen(0, "127.0.0.1");
  await once(external, "listening");
  t.after(() => new Promise((resolve) => external.close(resolve)));
  const outside = "http://127.0.0.1:" + external.address().port;

  const visits = [];
  const vite = await createViteServer({
    root: fixture,
    configFile: false,
    cacheDir: join(fixture, "node_modules/.vite"),
    server: { host: "127.0.0.1", port: 0, hmr: false },
    plugins: [{
      name: "record-document-visits",
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          const path = new URL(request.url, "http://localhost").pathname;
          if (!["/", "/help", "/details", "/missing", "/clicked", "/redirect", "/external", "/status.json"].includes(path)) return next();
          visits.push(path);
          if (path === "/missing" || path === "/clicked") response.writeHead(404).end("missing");
          else if (path === "/redirect") response.writeHead(302, { location: outside }).end();
          else if (path === "/status.json") response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
          else next();
        });
      },
    }],
  });
  t.after(() => vite.close());
  await vite.listen();
  const serverUrl = vite.resolvedUrls.local[0];
  const home = "/";
  const config = join(output, "config.json");
  await writeFile(config, JSON.stringify({ startUrls: [home, "/help", home] }));
  const analyze = ["capture", "--server-url", serverUrl, "--output", output, "--config", config];
  const result = await exec(process.execPath, [cli, ...analyze], { cwd: fixture });
  const directory = result.stdout.trim();
  assert.match(result.stderr, /\/missing.*HTTP 404/);
  assert.match(result.stderr, /\/redirect.*HTTP 302/);
  assert.match(result.stderr, /\/status.json.*Expected an HTML screen/);
  assert.deepEqual(visits.sort(), ["/", "/details", "/help", "/missing", "/redirect", "/status.json"]);
  assert.deepEqual(externalVisits, []);

  const run = JSON.parse(await readFile(join(directory, "result.json"), "utf8"));
  assert.deepEqual(run.startUrls, [new URL(home, serverUrl).href, new URL("/help", serverUrl).href]);
  assert.deepEqual(run.screens.map((screen) => screen.pathname).sort(), ["/", "/details", "/help"]);
  assert.equal(run.screens.find((screen) => screen.pathname === "/details").instances[0].url, new URL("/details#inspection", serverUrl).href);
  const paths = new Map(run.screens.map((screen) => [screen.id, screen.pathname]));
  assert.deepEqual(run.transitions.map((transition) => ({
    source: paths.get(transition.from.screenId),
    target: paths.get(transition.to.screenId),
    trigger: transition.trigger,
  })).sort((a, b) => a.source.localeCompare(b.source)), [
    { source: "/", target: "/details", trigger: "direct-url" },
    { source: "/details", target: "/", trigger: "direct-url" },
  ]);

  visits.length = 0;
  const override = await exec(process.execPath, [cli, ...analyze, "--start-url", "/help#office", "--start-url", "/details"], { cwd: fixture });
  const overrideRun = JSON.parse(await readFile(join(override.stdout.trim(), "result.json"), "utf8"));
  assert.deepEqual(overrideRun.startUrls, [new URL("/help#office", serverUrl).href, new URL("/details", serverUrl).href]);
  assert.deepEqual(visits.sort(), ["/", "/details", "/help", "/missing", "/redirect", "/status.json"]);
  assert.deepEqual(externalVisits, []);

  await vite.close();
  const viewer = spawn(process.execPath, [cli, "view", "--result", directory], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => {
    if (viewer.exitCode === null && viewer.signalCode === null) {
      viewer.kill();
      await once(viewer, "exit");
    }
  });
  const viewerUrl = await new Promise((resolve, reject) => {
    const lines = createInterface({ input: viewer.stdout });
    lines.once("line", resolve);
    let stderr = "";
    viewer.stderr.on("data", (chunk) => { stderr += chunk; });
    viewer.once("exit", () => reject(new Error(stderr || "Viewer exited before reporting a URL")));
  });

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  page.on("requestfailed", (request) => errors.push(request.url()));
  await mkdir(evidence, { recursive: true });
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await page.goto(viewerUrl);
    for (const [title, expected] of [["Harbor Home", [35, 70, 56, 255]], ["Berth Details", [36, 68, 106, 255]], ["Harbor Help", [105, 62, 52, 255]]]) {
      const node = page.getByRole("button", { name: "Open screen " + title, exact: true });
      const pixel = await node.locator("img").evaluate(async (image) => {
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const context = canvas.getContext("2d");
        context.drawImage(image, 5, 5, 1, 1, 0, 0, 1, 1);
        return [...context.getImageData(0, 0, 1, 1).data];
      });
      assert.deepEqual(pixel, expected, title);
    }
    assert.equal(await page.getByRole("button", { name: /URL discovery ·/ }).count(), 0);
    await page.getByRole("button", { name: "URL discovery", exact: true }).click();
    const arrow = page.getByRole("button", { name: "URL discovery · Berth details", exact: true });
    const path = arrow.locator("path[marker-end]");
    await path.waitFor({ state: "attached" });
    const point = await path.evaluate((curve) => {
      const { x, y } = curve.getPointAtLength(curve.getTotalLength() * 0.5).matrixTransform(curve.getScreenCTM());
      return { x, y };
    });
    assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest(".react-flow__edge")?.getAttribute("aria-label"), point),
      "URL discovery · Berth details");
    await page.mouse.click(point.x, point.y);
    await page.getByRole("button", { name: "Information", exact: true }).click();
    await page.getByRole("img", { name: "Full capture of Berth Details" }).waitFor({ state: "visible" });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(evidence, "link-flow-" + viewport.width + ".png"), fullPage: true });
    const returnArrow = page.getByRole("button", { name: "URL discovery · Harbor home", exact: true });
    await returnArrow.press("Enter");
    await page.getByRole("button", { name: "Information", exact: true }).click();
    await page.getByRole("img", { name: "Full capture of Harbor Home" }).waitFor({ state: "visible" });
  }
  assert.deepEqual(errors, []);
});
