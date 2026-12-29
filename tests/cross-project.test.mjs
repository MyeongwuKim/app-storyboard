import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

test("reopens offline captures from independent TSX BrowserRouter and JSX projects", async (t) => {
  const fixture = fileURLToPath(new URL("./fixtures/workbench/", import.meta.url));
  const names = ["index.html", "main.tsx", "screen.css", "inspection.ts", "vite.config.ts"];
  const routerApp = await startProject(t, Object.fromEntries(await Promise.all(names.map(async (name) =>
    [name, await readFile(join(fixture, name), "utf8")]))), { useConfig: true, server: { hmr: true } });
  const plainApp = await startProject(t, {
    "index.html": html.replace("/main.tsx", "/ui.jsx"),
    "ui.jsx": `import React from "react"; import { createRoot } from "react-dom/client";
createRoot(document.getElementById("root")).render(location.pathname === "/account"
  ? <h1>Account</h1> : <main><a href="/account">Account</a><button>Offline source</button></main>);`,
  });
  const router = await analyzeProject(routerApp);
  const plain = await analyzeProject(plainApp);
  const grouped = router.manifest.screens.find(({ pathname }) => pathname === "/places/:id");
  assert.deepEqual(grouped.instances.map(({ params }) => params.id), ["42", "73"]);
  assert.ok(router.manifest.transitions.some(({ from, to }) => from.screenId !== to.screenId));
  assert.ok(router.manifest.transitions.some(({ trigger }) => trigger === "element-click"),
    JSON.stringify(router.manifest.screens[0].instances[0].states[0].elements.map(({ name, reason, skip }) => ({ name, reason, skip }))));
  assert.deepEqual(plain.manifest.screens.map(({ pathname }) => pathname), ["/", "/account"]);
  assert.ok(plain.manifest.screens.every(({ routing }) => routing.status === "unknown"));
  assert.equal(plain.manifest.transitions.length, 1);
  await Promise.all([routerApp.vite.close(), plainApp.vite.close()]);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(await openViewer(t, router.directory));
  await page.getByRole("button", { name: "Open screen /places/:id · /places/73", exact: true }).click();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  await page.getByRole("button", { name: "Elements", exact: true }).click();
  await page.getByRole("button", { name: "Inspect berth", exact: true }).click();
  await page.getByRole("button", { name: "Show logic" }).click();
  await page.getByText("recordInspection → inspectBerth", { exact: true }).click();
  await page.getByText(/Call site · inspection.ts:10:/).waitFor();
  const evidence = fileURLToPath(new URL("../.app-storyboard/evidence/", import.meta.url));
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: join(evidence, "mvp-source-and-flow.png"), fullPage: true });

  await page.goto(await openViewer(t, plain.directory));
  await page.getByRole("button", { name: "Open screen /", exact: true }).click();
  await page.getByRole("button", { name: "Information", exact: true }).click();
  await page.getByRole("button", { name: "Elements", exact: true }).click();
  await page.getByRole("button", { name: "Offline source", exact: true }).click();
  await page.getByRole("button", { name: "Show logic" }).click();
  await page.getByText("Element is not instrumented.", { exact: true }).waitFor();
  await page.getByRole("img", { name: "Full capture of /", exact: true }).evaluate((element) => element.decode());
});
