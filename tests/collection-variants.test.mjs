import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { coverageReport } from "@app-storyboard/core/exploration-stats";
import { analyzeProject, openViewer, startProject } from "./support/project.mjs";

const document = "query Favorites { favorites { title } }";
const collection = {
  path: "/", operationName: "Favorites",
  populated: { visible: ["article"], json: { data: { favorites: [{ title: "바다 산책" }] } } },
  empty: { visible: ["#empty"], json: { data: { favorites: [] } } },
};

async function fixture(t, config = collection) {
  const calls = [];
  const app = await startProject(t, { "index.html": `<meta charset="utf-8"><main><h1>좋아요</h1></main><script type="module">
  const response = await fetch("/graphql", {method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({query:${JSON.stringify(document)},operationName:"Favorites"})});
  const {data} = await response.json();
  document.querySelector("main").insertAdjacentHTML("beforeend", data.favorites.length ?
    "<article>"+data.favorites[0].title+"</article>" : "<p id='empty'>아직 없어요</p>");
  </script>` }, { plugins: [{ name: "count-api-calls", configureServer(server) {
    server.middlewares.use((req, res, next) => { if (req.url === "/graphql") calls.push(req.method); next(); });
  } }] });
  await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({
    network: { graphqlMocks: [{ url: "/graphql", operationName: "Favorites", document, json: collection.empty.json }] },
    collectionVariants: [config], readiness: { maxWaitMs: 850 },
  }));
  const result = await analyzeProject(app);
  assert.deepEqual(calls, []);
  return result;
}

test("captures both data variants locally and opens the corresponding frames in either viewer language", async t => {
  const { directory, manifest } = await fixture(t);
  const states = manifest.screens[0].instances[0].states;
  assert.equal(states[0].heading, "좋아요");
  assert.deepEqual(states.map(s => s.dataVariant), ["populated", "empty"]);
  assert.deepEqual(states.map(s => s.network.responses[0].collection), ["populated", "empty"]);
  assert.equal(new Set(states.map(s => s.capture.file)).size, 2);
  assert.deepEqual(manifest.collectionChecks.map(c => c.status), ["verified", "verified"]);
  const report = coverageReport(manifest);
  assert.equal(report.data.emptyOnly, 0);
  assert.equal(report.data.done, 2);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "ko-KR" });
  page.setDefaultTimeout(7000);
  await page.goto(await openViewer(t, directory));
  await page.getByRole("button", { name: /데이터 비교/ }).click();
  const comparison = page.getByRole("dialog", { name: "데이터 비교" });
  await comparison.getByRole("button", { name: "좋아요 · 항목 있음" }).waitFor();
  assert.equal(await comparison.locator("img").count(), 2);
  await comparison.getByRole("button", { name: "비교 닫기" }).click();
  await page.getByRole("button", { name: /분석 현황/ }).click();
  await page.getByRole("button", { name: "좋아요 · 빈 상태", exact: true }).click();
  await page.getByRole("button", { name: "화면 상세 닫기" }).waitFor();
  const capture = page.locator(".capture-detail .capture-image img");
  assert.ok((await capture.getAttribute("src")).endsWith(states[1].capture.file));
  await page.getByRole("combobox", { name: "언어" }).selectOption("en");
  await page.getByRole("button", { name: "Close screen details" }).waitFor();
  await page.reload();
  await page.getByRole("button", { name: /Analysis progress/ }).click();
  await page.getByRole("button", { name: "좋아요 · Populated", exact: true }).click();
  await page.getByRole("button", { name: "Close screen details" }).waitFor();
  assert.ok((await capture.getAttribute("src")).endsWith(states[0].capture.file));
});

test("a missing item assertion keeps the populated state unverified", async t => {
  const { directory, manifest } = await fixture(t, { ...collection, populated: { ...collection.populated, visible: [".not-present"] } });
  assert.equal(manifest.collectionChecks[0].status, "incomplete");
  assert.equal(coverageReport(manifest).partial, true);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "en-US" });
  await page.goto(new URL("/?lang=ko&compare=/", await openViewer(t, directory)).href);
  const comparison = page.getByRole("dialog", { name: "데이터 비교" });
  await comparison.getByText(/보이지 않는 요소.*not-present/).waitFor({ timeout: 5000 });
  assert.equal(await comparison.locator("img").count(), 1);
});

test("collection variants reject duplicate documents and require a distinct marker per state", async () => {
  const { collectionProfiles } = await import("../packages/cli/dist/config.js");
  const server = new URL("http://127.0.0.1:5173/");
  const first = { ...collection, path: "/?a=1&b=2" };
  const second = { ...collection, path: "/?b=2&a=1" };
  const options = { server, startUrls: [server, new URL(first.path, server), new URL(second.path, server)],
    network: { graphqlMocks: [{ operationName: "Favorites", document, url: "/graphql" }] } };
  assert.throws(() => collectionProfiles([first, second], options), /unique local start URL/);
  assert.throws(() => collectionProfiles([{ ...collection, empty: { ...collection.empty, visible: ["article"] } }], options),
    /distinct visible/);
  assert.throws(() => collectionProfiles([{ ...collection, operationName: "Unregistered" }], options), /Register one GraphQL mock/);
});

test("collection variants reject reversed responses even when both DOM checks pass", async t => {
  const { manifest } = await fixture(t, { ...collection, populated: collection.empty, empty: collection.populated });
  assert.deepEqual(manifest.collectionChecks.map(row => row.status), ["incomplete", "incomplete"]);
  assert.deepEqual(coverageReport(manifest).frames, { done: 0, total: 2 });
  assert.deepEqual(coverageReport(manifest).data, { done: 0, total: 2, emptyOnly: 0 });
});

test("collection variants count an empty screen despite a failed populated check and unrelated background reads", async t => {
  const { manifest } = await fixture(t, { ...collection, populated: { ...collection.populated, visible: [".not-present"] } });
  const states = manifest.screens[0].instances[0].states;
  states.find(s => s.dataVariant === "empty").network.responses.push({ operation: "Other", collection: "populated" });
  assert.deepEqual(coverageReport(manifest).data, { done: 1, total: 2, emptyOnly: 1 });
});

test("collection variants support a common heading and distinct positive markers", async t => {
  const { manifest } = await fixture(t, { ...collection,
    populated: { ...collection.populated, visible: ["h1", "article"] },
    empty: { ...collection.empty, visible: ["h1", "#empty"] },
  });
  assert.deepEqual(coverageReport(manifest).data, { done: 2, total: 2, emptyOnly: 0 });
  assert.deepEqual(coverageReport(manifest).frames, { done: 2, total: 2 });
});

test("collection variants cannot bypass an auth gate or forward mutations", async t => {
  const calls = [];
  const app = await startProject(t, { "index.html": `<main><h1>Sign in</h1></main><script type="module">
    const send = query => fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }) });
    const {data} = await (await send(${JSON.stringify(document)})).json();
    await send("mutation Write { change }").catch(() => {});
    document.querySelector("main").insertAdjacentHTML("beforeend", data.favorites.length ?
      "<article>Example</article>" : "<p id='empty'>Empty</p>");
  </script>` }, { plugins: [{ name: "local-only", configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (req.url !== "/graphql") return next();
      calls.push(req.method);
      res.writeHead(400).end();
    });
  } }] });
  await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({
    network: { graphqlMocks: [{ url: "/graphql", operationName: "Favorites", document, json: collection.empty.json }] },
    collectionVariants: [collection], readiness: { screens: [{ path: "/", authGate: "h1" }] },
  }));
  const { manifest } = await analyzeProject(app);
  assert.deepEqual(calls, []);
  assert.deepEqual(manifest.collectionChecks.map(row => row.status), ["incomplete", "incomplete"]);
  assert.deepEqual(coverageReport(manifest).frames, { done: 0, total: 2 });
  for (const state of manifest.screens[0].instances[0].states) {
    assert.equal(state.access, "login-required");
    assert.equal(state.readiness.status, "condition-unmet");
    assert.ok(state.network.blocked.some(row => row.operation === "Write" && /mutations/.test(row.reason)));
  }
});

const mixedCollection = {
  ...collection,
  populated: { ...collection.populated, json: { data: { favorites: [{ title: "강릉 여행" }], recommendations: [1] } } },
  empty: { ...collection.empty, json: { data: { favorites: [], recommendations: [1] } } },
};

async function collectionApp(t, settings = {}, extra = "") {
  const query = "query Favorites { favorites { title } recommendations }";
  const app = await startProject(t, { "index.html": `<meta charset="utf-8"><main><h1>좋아요</h1></main><script type="module">
    const response = await fetch("/graphql", {method:"POST", headers:{"content-type":"application/json"},
      body:JSON.stringify({query:${JSON.stringify(query)}})});
    const {data} = await response.json();
    ${extra}
    document.querySelector("main").insertAdjacentHTML("beforeend", data.favorites.length ?
      "<article>"+data.favorites[0].title+"</article>" : "<p id='empty'>아직 없어요</p>");
  </script>` });
  await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({
    network: { graphqlMocks: [{ url: "/graphql", operationName: "Favorites", document: query, json: mixedCollection.empty.json }] },
    collectionVariants: [mixedCollection], ...settings,
  }));
  return app;
}

test("collection variants keep shared entry assertions, required reads and blocked read rules on empty pages", async t => {
  const app = await collectionApp(t, { readiness: { maxWaitMs: 700, screens: [
    { path: "/", visible: ["#common-shell"], requiredGraphql: ["Profile"], failOnBlockedData: true },
  ] } }, 'await fetch("/unregistered").catch(() => {});');
  const { manifest } = await analyzeProject(app);
  const failure = manifest.collectionChecks.find(check => check.variant === "empty").failure;
  assert.match(failure, /common-shell/);
  assert.match(failure, /Profile/);
  assert.match(failure, /unregistered/);
  assert.equal(coverageReport(manifest).frames.done, 0);
});

test("collection variants detect the changing array independently of other populated arrays", async t => {
  const { manifest } = await analyzeProject(await collectionApp(t));
  const states = manifest.screens[0].instances[0].states;
  assert.deepEqual(states.map(s => s.network.responses[0].collection), ["populated", "empty"]);
  assert.equal(coverageReport(manifest).data.done, 2);
});

test("collection variants reject ambiguous changing arrays unless a matching data path is specified", async () => {
  const { collectionProfiles } = await import("../packages/cli/dist/config.js");
  const server = new URL("http://127.0.0.1:5173/");
  const options = { server, startUrls: [server], network: { graphqlMocks: [{ operationName: "Favorites", document, url: "/graphql" }] } };
  const pair = structuredClone(mixedCollection);
  pair.empty.json.data.recommendations = [];
  assert.throws(() => collectionProfiles([pair], options), /collectionPath/);
  assert.throws(() => collectionProfiles([{ ...pair, collectionPath: ["absent"] }], options), /collectionPath/);
  assert.equal(collectionProfiles([{ ...pair, collectionPath: ["favorites"] }], options).length, 2);
});

test("collection variants report both missing states when maxNodes prevents the initial visit", async t => {
  const app = await collectionApp(t, { startUrls: ["/other", "/"], maxNodes: 1 });
  const { manifest } = await analyzeProject(app);
  assert.equal(manifest.collectionChecks.length, 2);
  for (const check of manifest.collectionChecks) {
    assert.equal(check.status, "unattempted");
    assert.match(check.failure, /maxNodes/);
  }
});

test("collection variants only run for the requested --start-url subset", async t => {
  const app = await collectionApp(t, { startUrls: ["/", "/other"],
    collectionVariants: [mixedCollection, { ...mixedCollection, path: "/other" }] });
  const { manifest } = await analyzeProject(app, "--start-url", "/other");
  assert.deepEqual(manifest.collectionChecks.map(row => row.path), ["/other", "/other"]);
  assert.equal(coverageReport(manifest).data.done, 2);
});
