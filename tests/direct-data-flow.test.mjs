import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { render } from "../experiments/ai-source-analysis/renderer/render.mjs";
import { progress } from "../experiments/ai-source-analysis/runner/quality.mjs";

// 동일한 근거 파일을 인용하는 독립 Store와 API → Hook 경로를 함께 둔다.
function fixture() {
  const hash = "0".repeat(64);
  const ref = { sourceRefs: ["src"] };
  const ids = ["home", "next"];
  const board = {
    schemaVersion: "1.1",
    project: { id: "project", name: "Demo", width: 390, height: 844, stack: ["React"], notes: "Test" },
    metadata: {
      mode: "test", model: "fixture", revision: "test", contractHash: hash, started: "test", finished: "test",
      units: [{ id: "unit", files: ["App.jsx"], dependsOn: [], key: hash }],
      sourceHashes: { "App.jsx": hash }, componentHashes: { app: hash, card: hash, ghost: hash, label: hash, loader: hash },
      usage: { sessions: 1, inputTokens: null, outputTokens: null, readOperations: 0, sourceBytes: 0,
        returnedBytes: 0, distinctFiles: 0, retries: 0, timeouts: 0, failures: 0 },
    },
    sources: [{ id: "src", file: "App.jsx", line: 21 }],
    routes: ids.map(id => ({ ...ref, id: "r" + id, path: "/" + id, componentRef: "app" })),
    screens: ids.map(id => ({ ...ref, id, name: id, routeRef: "r" + id, componentRef: "app", status: "sample",
      states: ["s" + id], defaultStateRef: "s" + id })),
    states: ids.map(id => ({ ...ref, id: "s" + id, name: id, screenRef: id, rootRef: "box", status: "sample", condition: "ready" })),
    components: [
      { ...ref, id: "app", name: "App", children: ["card", "ghost"] },
      { ...ref, id: "loader", name: "Loader" },
      { ...ref, id: "card", name: "Card", props: ["title"] },
      { ...ref, id: "label", name: "Label", rootRef: "text" },
      { ...ref, id: "ghost", name: "Hidden" },
    ],
    dependencies: [
      { ...ref, id: "api", kind: "API", name: "GET /items", componentRefs: ["loader"], fields: ["items"] },
      { ...ref, id: "hook", kind: "Hook", name: "useCards", componentRefs: ["card"], fields: ["title"],
        upstreamRefs: ["api"], status: "inferred", reason: "Only call site known" },
      { ...ref, id: "store", kind: "Store", name: "Preferences", componentRefs: ["app"], fields: [] },
    ],
    samples: [{ ...ref, id: "items", name: "Items", dependencyRef: "hook", data: [{ title: "First" }, { title: "Second" }] }],
    elements: [
      { ...ref, id: "box", tag: "div", children: ["row", "text"] },
      { ...ref, id: "row", tag: "div", componentRef: "card", repeatRef: "items", text: "{{title}}", props: { title: "{{title}}" } },
      { ...ref, id: "text", tag: "div", text: "Label text" },
    ],
    layouts: [], actions: [], transitions: [], assets: [], styles: [],
  };
  board.routes.push({ ...ref, id: "rDraft", path: "/draft", componentRef: "app" });
  board.screens.push({ ...ref, id: "draft", name: "Draft", routeRef: "rDraft",
    componentRef: "app", states: [], status: "structure", reason: "No HTML" });
  board.metadata.progress = progress(board);
  return render(board);
}

test("data flow follows explicit dependencies, actual row instances and component links in either direction", async t => {
  const html = fixture();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("requestfailed", req => errors.push(req.url()));
  await page.setContent(html);
  await page.click("#develop");
  await page.click("#dev-flow");
  assert.equal(await page.getAttribute("#focus", "aria-pressed"), "true");
  const api = page.locator(".flowNode").filter({ has: page.locator('[data-flow-id="api"]') });
  assert.equal(await api.locator('[data-kind="Hook"]').count(), 1);
  assert.equal(await api.locator('[data-kind="Store"]').count(), 0);
  assert.match(await api.innerText(), /AI 추론/);
  await page.click('[data-flow-id="api"]');
  assert.equal(await page.locator("#flowDetails [data-flow-page]").count(), 3);
  for (const id of ["hook", "items"]) {
    await page.click('[data-flow-id="' + id + '"]');
    if (id === "hook") assert.match(await page.innerText("#flowDetails"), /Only call site known/);
    assert.equal(await page.locator("[data-layer-mark]").count(), 2);
    assert.equal(await page.locator(".flowRelated[data-sample]").count(), 2);
  }
  await page.click('[data-sample="items"][data-row="1"]');
  assert.equal(await page.getAttribute("[data-layer-mark]", "data-row"), "1");
  const detail = page.locator("#flowDetails");
  for (const value of ["Second", "선언 · title", "전달값", "App.jsx  L21", "ready"])
    assert.ok((await detail.textContent()).includes(value), value);
  await page.click('.chosen [data-key="row"][data-row="0"]');
  assert.equal(await page.getAttribute("#flowGraph [aria-current]", "data-row"), "0");
  assert.match(await detail.textContent(), /First/);
  await page.getByLabel("그래프 확대").click();
  assert.equal(await page.locator("#flowGraph").evaluate(el => el.style.zoom), "1.1");
  await page.getByRole("button", { name: "접기", exact: true }).click();
  assert.equal(await page.locator(".flowChildren[open]").count(), 0);
  await page.fill(".flowTools input", "Hidden");
  await page.click('[data-flow-id="ghost"]');
  assert.equal(await page.locator("[data-layer-mark]").count(), 0);
  assert.match(await detail.textContent(), /연결이 기록되지/);
  await page.click('.chosen [data-key="text"]');
  assert.equal(await page.getAttribute("#flowGraph [aria-current]", "data-flow-id"), "label");
  assert.equal(await detail.locator("[data-flow-page]").count(), 2);
  await detail.getByText("사용 화면", { exact: false }).click();
  await page.click('[data-flow-page="next"]');
  assert.equal(await page.getAttribute(".chosen", "data-id"), "snext");
  assert.equal(await page.getAttribute("#detail", "data-dev"), "flow");
  await page.locator('[data-flow-id="card"]').first().click();
  await detail.getByText("사용 화면", { exact: false }).click();
  await page.click('[data-flow-page="draft"]');
  assert.equal(await page.locator("[data-layer-mark]").count(), 0);
  assert.match(await detail.textContent(), /현재 상태의 HTML에 연결된 요소가 없습니다/);
  assert.match(await page.locator('#flowGraph [aria-current]').innerText(), /현재 미렌더/);
  await detail.getByText("사용 화면", { exact: false }).click();
  await page.click('[data-flow-page="home"]');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('[data-sample="items"][data-row="1"]');
  assert.match(await detail.textContent(), /Second/);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
});
