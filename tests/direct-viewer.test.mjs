import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { render } from "../experiments/ai-source-analysis/renderer/render.mjs";

// 분석기를 실행하지 않고 기존 오프라인 포맷으로 카드와 시뮬레이션을 함께 검사한다.
function documentFixture(routeOnly = false, artwork = false) {
  const hash = "0".repeat(64);
  const ref = { sourceRefs: ["src"] };
  const screen = (id, path, states) => ({
    ...ref,
    id,
    routeRef: path,
    componentRef: "app",
    name: id,
    defaultStateRef: states[0],
    states,
    status: "partial",
    reason: "Fixture",
  });
  const state = (id, screenRef, rootRef = "label") => ({
    ...ref,
    id,
    screenRef,
    rootRef,
    name: id,
    status: "partial",
    reason: "Fixture",
  });
  return render({
    schemaVersion: "1.0",
    project: { id: "project", name: "Test", width: 390, height: 844, stack: ["React"], notes: "Test" },
    metadata: {
      model: "fixture",
      revision: "test",
      mode: "test",
      contractHash: hash,
      started: "test",
      finished: "test",
      units: [{ id: "unit", files: ["App.jsx"], dependsOn: [], key: hash }],
      sourceHashes: { "App.jsx": hash },
      componentHashes: { app: hash },
      usage: {
        sessions: 1,
        inputTokens: null,
        outputTokens: null,
        readOperations: 0,
        sourceBytes: 0,
        returnedBytes: 0,
        distinctFiles: 0,
        retries: 0,
        timeouts: 0,
        failures: 0,
      },
    },
    sources: [{ id: "src", file: "App.jsx", line: 1 }],
    routes: ["home", "profile", "other"].map((id) => ({ ...ref, id, path: "/" + id, componentRef: "app" })),
    components: [{ ...ref, id: "app", name: "App" }],
    screens: [
      screen("one", "home", ["start", "sheet"]),
      screen("two", "profile", ["me"]),
      screen("three", "other", ["extra"]),
    ],
    states: [
      state("start", "one", "open"),
      state("sheet", "one"),
      state("me", "two"),
      state("extra", "three"),
    ],
    elements: [
      { ...ref, id: "open", tag: "button", text: "Open", actionRefs: ["show"], ...(artwork ? { children: ["mark"] } : {}) },
      ...(artwork ? [{
        ...ref, id: "mark", tag: "img", assetRef: "art",
        visual: { icon: "Mark", strokeWidth: 1.75 },
        computed: { style: { width: "22px", height: "22px", color: "#123456" } },
      }] : []),
      { ...ref, id: "label", tag: "div", text: "Content" },
    ],
    actions: [
      {
        ...ref,
        id: "show",
        label: "Show",
        elementRef: "open",
        trigger: "click",
        handler: "open()",
        kind: "open",
      },
    ],
    transitions: [
      { ...ref, id: "go", from: "start", ...(routeOnly ? { destinationRouteRef: "profile" } : { to: "sheet" }), actionRef: "show", status: "source", change: "Show" },
    ],
    assets: artwork ? [{
      ...ref, id: "art", name: "Mark",
      vector: {
        viewBox: "0 0 24 24", attrs: { stroke: "currentColor" },
        children: [{ tag: "rect", attrs: { width: "20", height: "20", x: "2", y: "2", "clip-path": 'path("M0 0H24V24H0Z")' } }],
      },
    }] : [],
    dependencies: [],
    layouts: [],
    samples: [],
    styles: [],
  });
}

test("offline SVG retains its source paint, card-local size and parent action", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
  const external = [];
  page.on("request", (req) => { if (/^https?:/.test(req.url())) external.push(req.url()); });
  await page.setContent(documentFixture(false, true));
  const icon = page.locator(".chosen .mount svg");
  assert.equal(await icon.getAttribute("stroke-width"), "1.75");
  assert.deepEqual(await icon.evaluate(el => [getComputedStyle(el).width, getComputedStyle(el).stroke]), ["22px", "rgb(18, 52, 86)"]);
  assert.notEqual(await page.locator("#menu svg").evaluate(el => getComputedStyle(el).color), "rgb(18, 52, 86)");
  const clip = await icon.locator("clipPath").getAttribute("id", { timeout: 1000 });
  assert.match(clip, /^board-clip-\d+$/);
  assert.equal(await icon.locator("clipPath path").getAttribute("d"), "M0 0H24V24H0Z");
  assert.equal(await icon.locator("rect").getAttribute("clip-path"), "url(#" + clip + ")");
  await icon.locator("rect").click();
  assert.equal(await page.locator(".chosen").getAttribute("data-id"), "sheet");
  assert.deepEqual(external, []);
});

test("direct viewer keeps explicit selection, releases transient states and isolates detail on another page", async (t) => {
  const html = documentFixture();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setContent(html);
  const chosen = () => page.locator(".chosen").getAttribute("data-id");
  await page.click(".chosen [data-act]");
  assert.equal(await chosen(), "sheet");
  await page.click("#fit");
  await page.click('.card[data-id="me"] .cardhead');
  assert.equal(await chosen(), "me");
  assert.equal(await page.locator(".card").count(), 3);
  await page.fill("#find", "none");
  await page.fill("#find", "");
  assert.equal(await page.locator("#pages .active").getAttribute("aria-current"), "page");
  await page.click("#focus");
  assert.equal(await page.locator(".card").count(), 1);
  assert.equal(await chosen(), "me");
  await page.click('#pages [data-page="one"]');
  assert.equal(await chosen(), "start");
  await page.click("#linked");
  assert.equal(await page.locator(".card").count(), 1);
  await page.click("#expand");
  assert.equal(await page.locator(".card").count(), 2);
  await page.waitForSelector("#edges [data-transition=go]");
  assert.deepEqual(errors, []);
});

test("a route without a destination state offers an explicit example, fits the banner and returns to its source", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true, offline: true,
  });
  page.setDefaultTimeout(4000);
  await page.setContent(documentFixture(true));
  await page.tap("#linked");
  await page.tap("#center");
  await page.tap(".chosen [data-act]");
  assert.equal(await page.locator(".chosen").getAttribute("data-id"), "start");
  assert.equal(await page.isVisible("#detail"), false);
  await page.tap("#journey .example");
  assert.equal(await page.locator(".chosen").getAttribute("data-id"), "me");
  assert.match(await page.innerText("#journey"), /조건 미반영/);
  await page.waitForFunction(() => {
    const rect = document.querySelector(".chosen").getBoundingClientRect();
    const view = document.querySelector("#viewport").getBoundingClientRect();
    return rect.top >= view.top && rect.bottom <= view.bottom;
  });
  assert.ok(await page.locator(".card[data-id=start]").evaluate(el => el.offsetLeft < document.querySelector(".chosen").offsetLeft));
  await page.tap("#journey .return");
  assert.equal(await page.locator(".chosen").getAttribute("data-id"), "start");
  assert.equal(await page.isVisible("#journey"), false);
  await page.tap("#filters");
  await page.tap('#types input[value="page"]');
  assert.equal(await page.locator(".card").count(), 1);
  await page.tap("#allFlows");
  assert.equal(await page.locator(".card").count(), 2);
});
