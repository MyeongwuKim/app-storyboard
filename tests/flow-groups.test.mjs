import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

test("keeps uncoupled capture states and source-backed children with their parent flow", async () => {
  const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL("../packages/viewer/src/flow-graph.ts", import.meta.url))],
    bundle: true, format: "esm", platform: "node", write: false });
  const { buildBoard, frameId, layoutBoard } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
  const origin = "http://127.0.0.1:5173";
  const endpoint = (id, stateId = "initial") => ({ screenId: id, instanceId: id, stateId });
  function screen(id, pathname, hasFailedState = false) {
    const url = origin + pathname;
    const initial = { id: "initial", url, capture: { width: 390, height: 844 } };
    const failed = { ...initial, id: "failed", readiness: { status: "condition-unmet" } };
    return { id, title: id, pathname, instances: [{ id, url, initialStateId: "initial", states: hasFailedState ? [initial, failed] : [initial] }] };
  }
  const run = {
    startUrl: origin + "/home",
    navigation: { roots: [{ url: origin + "/home", label: "Home" }, { url: origin + "/me", label: "My page" }] },
    screens: [screen("home", "/home", true), screen("me", "/me"), screen("account", "/me/account"), screen("detail", "/detail")],
    discovery: { targets: [
      { id: "me", endpoint: endpoint("me") },
      { id: "account", endpoint: endpoint("account"), parentId: "me" },
      { id: "account-dialog", title: "Account dialog", kind: "overlay", parentId: "account" },
      { id: "detail", endpoint: endpoint("detail"), parentId: "me" },
      { id: "login", title: "Login", kind: "route", path: "/login" },
    ] },
    transitions: [{ from: endpoint("home"), to: endpoint("detail"), trigger: "scenario-click", label: "Open detail" }],
  };
  const board = buildBoard(run);
  const owner = (id) => board.groups.find(({ ids }) => ids.includes(id))?.title;
  assert.equal(owner(frameId(endpoint("home", "failed"))), "Home");
  assert.equal(owner(frameId(endpoint("account"))), "My page");
  assert.equal(owner("discovery:account-dialog"), "My page");
  assert.equal(owner(frameId(endpoint("detail"))), "Home");
  assert.equal(owner("discovery:login"), "Unclassified");
  assert.deepEqual(board.transitions.map(({ label }) => label), ["Open detail"]);
  const defaultLayout = layoutBoard(board, new Set(), false);
  assert.deepEqual(defaultLayout.candidates, []);
  assert.ok(defaultLayout.positions.has(frameId(endpoint("home"))));
  assert.ok(!defaultLayout.positions.has(frameId(endpoint("home", "failed"))));
  const withCandidates = layoutBoard(board, new Set(), false, true);
  assert.equal(withCandidates.sections.find(({ title }) => title === "Unclassified")?.ids[0], "discovery:login");
  assert.ok(withCandidates.positions.has("discovery:account-dialog"));
  assert.ok(withCandidates.positions.has(frameId(endpoint("home", "failed"))));
});

test("places screens by entry paths while retaining overlapping feature tags and shared destinations", async () => {
  const { outputFiles } = await build({ stdin: {
    contents: 'export { buildBoard, frameId } from "./flow-graph.ts"; export { buildOverview, layoutOverview } from "./overview.ts";',
    resolveDir: fileURLToPath(new URL("../packages/viewer/src/", import.meta.url)),
  }, bundle: true, format: "esm", platform: "node", write: false });
  const { buildBoard, frameId, buildOverview, layoutOverview } = await import(
    "data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
  const origin = "http://127.0.0.1:5173";
  const endpoint = (id) => ({ screenId: id, instanceId: id, stateId: "initial" });
  const routes = [
    { id: "dashboard", path: "/dashboard", parentId: null },
    { id: "activity", path: "/dashboard/activity", parentId: "dashboard" },
    { id: "account", path: "/account", parentId: null },
    { id: "archive", path: "/archive", parentId: "account" },
    { id: "export", path: "/export", parentId: "account" },
    { id: "settings", path: "/account/settings", parentId: "account" },
    { id: "security", path: "/account/security", parentId: "account" },
    { id: "orphan", path: "/external-record", parentId: "unknown" },
    { id: "cycle-a", path: "/cycle/a", parentId: "cycle-b" },
    { id: "cycle-b", path: "/cycle/b", parentId: "cycle-a" },
  ];
  const run = {
    startUrl: origin + "/dashboard",
    navigation: { roots: routes.filter(({ parentId }) => !parentId).map(({ id, path }) => ({ url: origin + path, label: id })) },
    screens: routes.map(({ id, path }) => ({ id, title: id, pathname: path, instances: [{
      id, url: origin + path, initialStateId: "initial", states: [{
        id: "initial", url: origin + path, capture: { width: 390, height: 844 },
        elements: id === "account" ? [{ href: origin + "/account/settings", name: "Settings" }] :
          id === "dashboard" ? [{ href: origin + "/archive", name: "Recent documents" }] : [],
      }],
    }] })),
    discovery: { targets: [...routes.map((route) => ({ ...route, kind: "route", endpoint: endpoint(route.id) })),
      { id: "archive-alias", kind: "route", path: "/archive", parentId: "activity" }], structure: {
      screens: { "archive-alias": { duplicateOf: "archive" } }, features: [], overview: { features: [
        { name: "Work", targets: ["activity", "dashboard", "archive"] },
        { name: "Documents", targets: ["archive", "export"] },
        { name: "Profile", targets: ["account", "settings", "security"] },
      ] },
      transitions: [
        { id: "open-archive", from: "account", to: "archive", role: "primary", label: "Open archive" },
        { id: "open-from-activity", from: "activity", to: "archive-alias", role: "primary", label: "Open from activity" },
        { id: "archive-parent", from: "account", to: "export", role: "hierarchy", label: "Contains" },
        { id: "switch-tab", from: "dashboard", to: "account", role: "primary", navigationKind: "tab-switch", label: "Account tab" },
        { id: "return-to-archive", from: "export", to: "archive", role: "primary", surface: "screen",
          navigationKind: "return", label: "Resume document list" },
      ],
    } },
    transitions: [
      { from: endpoint("archive"), to: endpoint("export"), trigger: "element-click", label: "Export a document" },
      { from: endpoint("export"), to: endpoint("archive"), trigger: "element-click", label: "Resume document list", transitionId: "return-to-archive" },
      { from: endpoint("dashboard"), to: endpoint("archive"), trigger: "direct-url", href: origin + "/archive" },
      { from: endpoint("account"), to: endpoint("settings"), trigger: "direct-url", href: origin + "/account/settings" },
    ],
  };
  const id = (value) => frameId(endpoint(value));
  const board = buildBoard(run);
  const overview = buildOverview(board, run.discovery, run);
  const layout = layoutOverview(board, overview, "");

  assert.equal(overview.parents.get(id("archive")), id("account"));
  assert.equal(overview.parents.get(id("export")), id("archive"));
  assert.equal(overview.parents.get(id("settings")), id("account"));
  assert.equal(overview.parents.get(id("account")), undefined);
  assert.deepEqual([...overview.roots], [id("dashboard"), id("account")]);
  assert.deepEqual(layout.tabs.map(({ title }) => title), ["dashboard", "account", "Unassigned screens"]);
  const account = layout.tabs.find(({ id }) => id === "/account");
  assert.deepEqual(new Set(account.ids), new Set(["account", "archive", "export", "settings", "security"].map(id)));
  assert.ok(layout.positions.get(id("archive")).x > layout.positions.get(id("account")).x);
  assert.equal(overview.parents.get(id("orphan")), undefined);
  assert.equal([id("cycle-a"), id("cycle-b")].filter((node) => overview.parents.has(node)).length, 1);
  assert.deepEqual(overview.featureNames.get(id("archive")), ["Work", "Documents"]);
  assert.deepEqual(new Set(layoutOverview(board, overview, "documents").frames.map(({ id }) => id)),
    new Set(["account", "archive", "export"].map(id)));
  assert.deepEqual(new Set(layoutOverview(board, overview, "", "Documents").frames.map(({ id }) => id)),
    new Set(["account", "archive", "export"].map(id)));
  const archive = layout.connections.find(({ from, to }) => from === id("account") && to === id("archive"));
  assert.ok(archive && !archive.observed && !layout.contextualEdges.has(archive.id));
  assert.equal(layout.frames.filter(({ id: frame }) => frame === id("archive")).length, 1);
  for (const label of ["Open from activity", "Recent documents"]) {
    const alternative = layout.connections.find((edge) => edge.label === label);
    assert.ok(alternative?.to === id("archive") && layout.contextualEdges.has(alternative.id));
  }
  assert.ok(layout.connections.some(({ from, to, label }) => from === id("account") && to === id("settings") && label === "Settings"));
  const security = layout.connections.find(({ from, to }) => from === id("account") && to === id("security"));
  assert.ok(security?.label === "Subpage" && !security.observed && layout.contextualEdges.has(security.id));
  assert.ok(layout.contextualEdges.has("source:switch-tab"));
});

test("groups real tab roots, transitive states, shared destinations, and unresolved candidates", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({
      viewport: "mobile",
      startUrls: ["/", "/unexplained"],
      navigation: { externalEntries: ["/standalone"] },
      maxStateDepth: 0,
      scenarios: [{ name: "Find an entry", startUrl: "/", steps: [
        { selector: "#search", label: "Open search", expect: { visible: ["#step"] } },
        { selector: "#step", label: "Open receipt", expect: { url: "/receipt", text: ["Receipt"] } },
      ] }],
    }),
    "main.tsx": `import React, { useState } from "react";
import { createRoot } from "react-dom/client";
const path = location.pathname;
const content = {
  "/": "Dashboard",
  "/plan": "Plan view",
  "/community": "Community view",
  "/account": "Account view",
  "/receipt": "Receipt",
  "/common": "Common help",
  "/standalone": "Independent entry",
  "/unexplained": "Undetermined entry",
};
function App() {
  const [open, setOpen] = useState(false);
  return <><main><h1>{content[path]}</h1>
    {path === "/" && <><button id="search" onClick={() => setOpen(true)}>Search</button><a href="/common">Help from home</a><a href="/gone">Retired screen</a></>}
    {path === "/plan" && <a href="/common">Help from plan</a>}
    {open && <section role="dialog"><h2>Search panel</h2><a id="step" href="/receipt">Receipt</a></section>}
  </main>{!["/standalone", "/unexplained"].includes(path) && <nav style={{position:"fixed",bottom:0}}>
    <a href="/">Discover</a> <a href="/plan">Plans</a> <a href="/community">Community</a> <a href="/account">Account</a>
  </nav>}</>;
}
createRoot(document.getElementById("root")).render(<App />);`,
  }, { plugins: [storyboard(), { name: "missing-fixture-screen", configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (req.url === "/gone") res.writeHead(404).end();
      else next();
    });
  } }] });
  const run = await analyzeProject(app);
  assert.deepEqual(run.manifest.navigation.roots.map(({ label }) => label), ["Discover", "Plans", "Community", "Account"]);
  assert(run.manifest.transitions.some(({ relationship }) => relationship === "primary-navigation"));
  assert.match(run.manifest.candidates.find(({ url }) => url.endsWith("/gone")).reason, /HTTP 404/);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(await openViewer(t, run.directory));
  await page.locator(".screen-frame").first().waitFor();
  const actual = await page.locator(".screen-frame").evaluateAll((frames) =>
    Object.fromEntries(frames.map((frame) => [frame.querySelector(".frame-title").textContent, frame.dataset.section])));
  assert.deepEqual(actual, {
    Dashboard: "Discover", "Plan view": "Plans", "Community view": "Community", "Account view": "Account",
    Receipt: "Discover", "Common help": "Shared/Common", "Independent entry": "External", "Undetermined entry": "Unclassified",
    "Search panel": "Discover",
  });
  const failed = page.locator(".candidate-frame").filter({ hasText: "Retired screen" });
  assert.equal(await failed.getAttribute("data-section"), "Discover");
  assert.match(await failed.textContent(), /Capture unavailable/);
  assert.doesNotMatch(await failed.textContent(), /HTTP 404/);
  await failed.getByRole("button").click();
  const details = page.getByLabel("Screen details");
  await details.getByText("Failure details", { exact: true }).click();
  await details.getByText(/HTTP 404/).waitFor();
  await details.getByRole("button", { name: "Close screen details" }).click();
  for (const name of ["Discover", "Plans", "Community", "Account", "Shared/Common", "External", "Unclassified"]) {
    await page.getByRole("region", { name, exact: true }).waitFor({ state: "attached" });
  }
  assert.equal(await page.locator(".screen-frame").filter({ hasText: "Common help" }).count(), 1);
  const flow = await page.locator('.screen-frame[data-section="Discover"]').evaluateAll((frames) =>
    Object.fromEntries(frames.map((frame) => [frame.querySelector(".frame-title").textContent, frame.getBoundingClientRect().x])));
  assert(flow["Receipt"] > flow["Search panel"] && flow["Search panel"] > flow["Dashboard"]);
  const select = page.getByRole("combobox", { name: "Jump to section" });
  await select.selectOption({ label: "Discover" });
  await page.locator(".edge-label").filter({ hasText: "Open search" }).click();
  await page.getByLabel("Screen details").getByRole("heading", { name: "Search panel" }).waitFor();
});
