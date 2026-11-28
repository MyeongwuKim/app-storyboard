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
  assert.match(await failed.textContent(), /Capture unavailable.*HTTP 404/);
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
