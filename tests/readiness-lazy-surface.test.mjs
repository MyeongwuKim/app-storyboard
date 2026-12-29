import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { waitForReadiness } from "../packages/core/dist/readiness.js";
import { readinessSettingsSchema } from "@app-storyboard/core/result";

test("a status-only route fallback cannot certify navigation chrome as a loaded screen", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<nav><a href="/">Home</a></nav>
    <main><div role="status"><svg></svg><p>Opening</p></div></main>`);
  const settings = readinessSettingsSchema.parse({stableForMs: 80, maxWaitMs: 800});
  const check = (...args) => waitForReadiness(page, settings, [], Date.now()+3000, ...args);
  const shell = await check();
  assert.equal(shell.status, "condition-unmet");
  assert.equal(shell.timedOut, true);
  assert.equal((await check(undefined, undefined, true)).status, "ready");
  await page.evaluate(() => document.querySelector("main").insertAdjacentHTML("beforeend",
    '<h1>Results</h1><button>Inspect</button>'));
  assert.equal((await check()).status, "ready");
});

test("first paint waits for a local lazy module within the navigation budget", async t => {
  const { startProject } = await import("./support/project.mjs");
  const { capturePage } = await import("@app-storyboard/core/capture-page");
  const { networkSettingsSchema } = await import("@app-storyboard/core/result");
  const app = await startProject(t, {
    "index.html": `<main role="status">Opening</main>
      <script>addEventListener("load", () => import("/late.js"))</script>`,
    "late.js": 'document.body.innerHTML = "<main><h1>Ready</h1></main>"',
  }, { plugins: [{ name: "cold-transform", configureServer(server) {
    server.middlewares.use((req, _res, next) =>
      req.url === "/late.js" ? setTimeout(next, 1950) : next());
  } }] });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const capture = (screens = []) => capturePage(browser, new URL(app.url), app.project,
    networkSettingsSchema.parse({}), {width:390,height:844}, readinessSettingsSchema.parse({screens}), []);
  const frame = await capture();
  assert.ok(frame.ok);
  assert.equal(frame.readiness.status, "ready");
  assert.equal(frame.heading, "Ready");
  const bounded = await capture([{path:"/", maxWaitMs:300}]);
  assert.ok(bounded.ok);
  assert.equal(bounded.readiness.timedOut, true);
});
