import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { render } from "../experiments/ai-source-analysis/renderer/render.mjs";

// 대표 카드에는 공통 탭, 접힌 상태에는 상세 이동이 있는 최소 분석본이다.
function fixture() {
  const hash = "0".repeat(64);
  const ref = { sourceRefs: ["src"] };
  const ids = ["home", "item", "account"];
  const steps = [["start", "sheet"], ["sheet", "detail"], ["start", "profile"]];
  return render({
    schemaVersion: "1.0",
    project: { id: "project", name: "Demo", width: 390, height: 844, stack: ["React"], notes: "Test" },
    metadata: {
      mode: "test", model: "fixture", revision: "test", contractHash: hash, started: "test", finished: "test",
      units: [{ id: "unit", files: ["App.jsx"], dependsOn: [], key: hash }],
      sourceHashes: { "App.jsx": hash }, componentHashes: { app: hash },
      usage: { sessions: 1, inputTokens: null, outputTokens: null, readOperations: 0,
        returnedBytes: 0, sourceBytes: 0, distinctFiles: 0, retries: 0, failures: 0, timeouts: 0 },
    },
    sources: [{ id: "src", file: "App.jsx", line: 1 }],
    components: [{ ...ref, id: "app", name: "App" }],
    routes: ids.map(id => ({ ...ref, id: "r" + id, path: "/" + id, componentRef: "app" })),
    screens: [["start", "sheet"], ["detail"], ["profile"]].map((states, i) => ({
      ...ref, id: ids[i], name: ids[i], routeRef: "r" + ids[i], componentRef: "app",
      status: "sample", states, defaultStateRef: states[0],
    })),
    states: [["start","home","row"], ["sheet","home","btn1"], ["detail","item","btn2"], ["profile","account","text"]]
      .map(([id, screenRef, rootRef]) => ({ ...ref, id, name: id, screenRef, rootRef, status: "sample", condition: "ready" })),
    elements: [
      { ...ref, id: "row", tag: "div", children: ["btn0", "btn2"] },
      { ...ref, id: "text", tag: "div", text: "Content" },
      ...steps.map(([, to], i) => ({ ...ref, id: "btn" + i, tag: "button", actionRefs: ["a" + i], text: to })),
    ],
    actions: steps.map(([, to], i) => ({ ...ref, id: "a" + i, label: to, trigger: "click",
      handler: "show()", elementRef: "btn" + i, kind: i ? "navigation" : "open" })),
    transitions: steps.map(([from, to], i) => ({ ...ref, id: "t" + i, actionRef: "a" + i, from: i === 2 ? ["start", "detail"] : from, to, status: "source", change: to })),
    assets: [], dependencies: [], samples: [], layouts: [], styles: [],
  });
}

test("linked view removes stale tab edges and exposes the actual collapsed origin", async t => {
  const html = fixture();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  page.setDefaultTimeout(4000);
  await page.setContent(html);
  await page.click("#board");
  await page.waitForSelector('g.edge[data-dest="profile"]');
  await page.evaluate(() => { document.querySelector("#depth").value = "2" });
  const ghost = await page.evaluate(() => {
    document.querySelector("#linked").click();
    return [...document.querySelectorAll("g.edge")].map(g => g.dataset.dest)
      .filter(id => !document.querySelector('.card[data-id="' + id + '"]'));
  });
  assert.deepEqual(ghost, []);
  const edge = page.locator('g.edge[data-src="start"][data-dest="detail"]');
  assert.equal(await edge.getAttribute("data-from"), "sheet");
  assert.equal(await edge.getAttribute("data-to"), "detail");
  await edge.press("Enter");
  await page.selectOption("#depth", "1");
  await page.click('[data-reveal-state="sheet"]');
  assert.match(await page.innerText("#notice"), /연결 깊이 밖/);
  await page.selectOption("#depth", "2");
  await page.click('[data-reveal-state="sheet"]');
  await page.waitForSelector('.card[data-id="sheet"] .origin');
  await page.waitForSelector('g.edge[data-src="sheet"][data-dest="detail"]');
  await page.click("#filters");
  await page.click("#allFlows");
  await page.click("#applyFilters");
  await page.click('.card[data-id="profile"] .cardhead');
  assert.equal(await page.locator(".card.chosen").getAttribute("data-id"), "profile");
});
