import test from "node:test";
import assert from "node:assert/strict";
import { startProject, analyzeProject } from "./support/project.mjs";
import { coverageReport } from "@app-storyboard/core/exploration-stats";

test("hash paths keep their screen identity, query and links without treating anchors as routes", async t => {
  const app = await startProject(t, { "index.html": `<h1>Board</h1>
    <a href="#/settings">Settings</a><a href="#section">Section</a>
    <script>if(location.hash==='#/settings')document.querySelector('h1').textContent='Settings'</script>` });
  const { manifest } = await analyzeProject(app, "--start-url", "/#/calendar?month=3", "--start-url", "/#/later");
  assert.deepEqual(manifest.startUrls.map(url => new URL(url).hash), ["#/calendar?month=3", "#/later"]);
  assert.deepEqual(manifest.screens.map(screen => screen.pathname).sort(), ["/calendar", "/later", "/settings"]);
  assert.equal(manifest.transitions.filter(edge => edge.trigger === "direct-url").length, 2);
});

test("raw coverage includes missing source routes once and separates dynamic addresses", async t => {
  const app = await startProject(t, {
    "index.html": '<div id="app"></div><script type="module" src="/router.tsx"></script>',
    "router.tsx": `import React from "react"; import {createRoot} from "react-dom/client"; import {HashRouter, Routes, Route, Navigate} from "react-router";
      createRoot(document.getElementById("app")).render(<HashRouter><Routes>
        <Route path="/" element={<Navigate to="/inbox" />} />
        <Route path="/inbox" element={<h1>Inbox</h1>} />
        <Route path="/item/:id" element={<h1>Item</h1>} />
        <Route path="/later" element={<h1>Later</h1>} />
        <Route path="/report/:id" element={<h1>Report</h1>} />
      </Routes></HashRouter>);`,
  });
  const { manifest } = await analyzeProject(app, "--start-url", "/#/inbox", "--start-url", "/#/item/18", "--start-url", "/#/item/29");
  const report = coverageReport(manifest);
  assert.deepEqual(report.primary, { label: "Screens", done: 2, total: 4 });
  assert.equal(report.percent, 50);
  assert.equal(report.partial, true);
  assert.equal(manifest.screens.find(s => s.pathname === "/item/:id").instances.length, 2);
  assert.deepEqual(report.routes.missing.sort(), ["/later", "/report/:id"]);
  assert.equal(manifest.exploration.completion, "partial");
});

test("a scoped hash tab cannot switch to a different document behind the same route", async t => {
  const app = await startProject(t, {
    "index.html": '<h1>Settings</h1><a href="/other.html#/settings">Other</a><a href="#/settings/info">Info</a>',
    "other.html": "<h1>Other document</h1>",
  });
  const { captureStoryboard } = await import("@app-storyboard/core/capture");
  const { resolveCaptureOptions, resolveProjectSettings } = await import("../packages/cli/dist/config.js");
  const flags = { project: app.project, "start-url": ["/#/settings"] };
  const settings = await resolveProjectSettings(flags, app.project);
  const options = resolveCaptureOptions(flags, app.project, settings, app.url);
  const result = await captureStoryboard({ ...options, scopePaths: ["/settings"] });
  const { readFile } = await import("node:fs/promises");
  const run = JSON.parse(await readFile(result.directory + "/result.json", "utf8"));
  assert.deepEqual(run.screens.map(s => s.pathname).sort(), ["/settings", "/settings/info"]);
  assert.ok(run.screens.every(s => s.instances.every(i => i.states.every(state => new URL(state.url).pathname === "/"))));
});

test("entry comparisons preserve filters, origins and the actual document on hash routes", async () => {
  const { matchesEntry, documentUrl } = await import("@app-storyboard/core/router-location");
  const expected = new URL("http://localhost/app/#/days?a=1&b=2");
  assert.ok(matchesEntry(expected, new URL("#/days?b=2&date=today&a=1", expected)));
  for (const other of ["#/days?b=2", "#/days?a=1&a=2&b=2", "#/days?a=2&b=2", "#/detail?a=1&b=2",
    "/another/#/days?a=1&b=2", "http://example.invalid/app/#/days?a=1&b=2"]) {
    assert.equal(matchesEntry(expected, new URL(other, expected)), false);
  }
  assert.equal(documentUrl(new URL("#/days?b=2&a=1#focus", expected)).href, expected.href);
  assert.equal(documentUrl(new URL("#//example.invalid", expected)).href, "http://localhost/app/");
});

test("coverage matches optional and splat routes by specificity and never counts a literal placeholder", () => {
  const paths = ["/:section/:id", "/users/:id?", "/files/*", "/item/:id", "/users/new"];
  const addresses = ["/users/42", "/files/a/b", "/item/:id", "/users/new"];
  const screens = addresses.map((pathname, id) => {
    const url = "http://localhost/#" + pathname;
    return { id, pathname, instances: [{ url, initialStateId: "entry", states: [{ id: "entry", url }] }] };
  });
  const report = coverageReport({ screens, routeInventory: { paths, hash: true }, transitions: [] });
  assert.deepEqual(report.routes.missing, ["/:section/:id", "/item/:id"]);
  assert.equal(report.routes.done, 3);
  assert.equal(report.primary.done, 3);
});

test("a browser router preserves its document screen when a fragment resembles a route", async t => {
  const app = await startProject(t, {
    "index.html": '<div id="app"></div><script type="module" src="/router.tsx"></script>',
    "router.tsx": `import React from "react"; import {createRoot} from "react-dom/client"; import { BrowserRouter, Routes, Route } from "react-router";
      createRoot(document.getElementById("app")).render(<BrowserRouter><Routes>
        <Route path="/home" element={<h1>Home</h1>} />
        <Route path="/profile" element={<h1>Profile</h1>} />
      </Routes></BrowserRouter>);`,
  });
  const { writeFile } = await import("node:fs/promises");
  await writeFile(app.project + "/readiness.json", JSON.stringify({ readiness: {
    maxWaitMs: 800, screens: [{ path: "/home", text: ["Home"] }, { path: "/profile", text: ["Profile"] }],
  } }));
  const { manifest } = await analyzeProject(app, "--config", "readiness.json", "--start-url", "/home#/profile", "--start-url", "/home");
  assert.equal(coverageReport(manifest).primary.done, 1);
  assert.deepEqual(manifest.screens.map(s => s.pathname), ["/home"]);
  assert.deepEqual(coverageReport(manifest).routes.missing, ["/profile"]);
});

test("the viewer combines guest and test routes only for the same app and inventory", async t => {
  const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openViewer } = await import("./support/project.mjs");
  const base = await mkdtemp(join(tmpdir(), "route-sessions-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const date = new Date().toISOString();
  const viewport = { width: 390, height: 844 };
  async function save(path, session, projectPath, access) {
    const dir = join(base, path);
    await mkdir(dir);
    const url = "http://localhost/#" + path;
    const capture = { ...viewport, kind: "viewport", file: "captures/page.png", capturedAt: date };
    const manifest = { schemaVersion: 1, session, projectPath, viewport, startedAt: date, finishedAt: date, startUrl: url,
      routeInventory: { paths: ["/a", "/b", "/c", "/d"], hash: true },
      screens: [{ id: "s", pathname: path, title: path, instances: [{ id: "i", url, initialStateId: "x",
        states: [{ id: "x", url, capture, access }] }] }] };
    await writeFile(join(dir, "result.json"), JSON.stringify(manifest));
    return dir;
  }
  const runs = await Promise.all([save("/a", "guest", "/one"), save("/b", "storage-state", "/one"),
    save("/c", "guest", "/one", "login-required"), save("/d", "storage-state", "/two")]);
  const viewer = await openViewer(t, ...runs);
  const sessions = await (await fetch(viewer + "/runs.json")).json();
  assert.deepEqual(sessions[0].combined, { total: 4, done: 2, remaining: ["/c", "/d"] });
  assert.deepEqual(sessions[0].combined, sessions[1].combined);
  assert.equal(sessions[3].combined, undefined);
});

test("a single observed page cannot establish a whole-app percentage or mask a failed entry with an empty variant", () => {
  const url = "http://localhost/";
  const states = [{ id: "initial", url }, { id: "other", url, dataVariant: "empty" }];
  const run = { screens: [{ id: "home", pathname: "/", instances: [{ url, initialStateId: "initial", states }] }],
    routeInventory: { paths: [], hash: false }, transitions: [] };
  assert.equal(coverageReport(run).percent, null);
  run.routeInventory.paths.push("/");
  states[0].readiness = { status: "condition-unmet" };
  assert.equal(coverageReport(run).percent, 0);
  assert.deepEqual(coverageReport(run).routes.remaining, ["/"]);
  run.candidates = [{ url: "http://localhost/missing?filter=one" }, { url: "http://localhost/missing?filter=two" }];
  assert.equal(coverageReport(run).primary.total, 2);
});
