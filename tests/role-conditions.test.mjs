import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { coverageReport } from "@app-storyboard/core/exploration-stats";
import { captureScope } from "@app-storyboard/core/capture-session";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

test("changing the test role invalidates reused frames even if local storage is unchanged", () => {
  const options = { projectPath: "/test", appDirectory: "/test/web", server: new URL("http://localhost:5173"),
    network: {}, viewport: { width: 390, height: 844 }, readiness: {} };
  const storage = { cookies: [], origins: [] };
  assert.notEqual(captureScope({ ...options, sessionRole: "USER" }, storage),
    captureScope({ ...options, sessionRole: "OWNER" }, storage));
});

test("a role gate stays out of route coverage until a separate session renders its content", async t => {
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React from "react"; import { createRoot } from "react-dom/client";
      import { BrowserRouter, Routes, Route } from "react-router";
      const user = {role: localStorage.getItem("role")};
      const allowed = user.role === "OWNER";
      const view = <main><h1>Review</h1>{allowed && <button onClick={() => navigate("/review")}>Queue</button>}
        <p className="denied" hidden={allowed}>Restricted</p></main>;
      createRoot(document.getElementById("root")).render(
        <BrowserRouter><Routes><Route path="/review" element={view} /></Routes></BrowserRouter>);`,
  });
  async function capture(role) {
    const origin = new URL(app.url).origin;
    await writeFile(join(app.project, "test.json"), JSON.stringify({ cookies: [], origins: [
      { origin, localStorage: [{ name: "role", value: role }] },
    ] }));
    await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({
      storageState: "test.json", sessionRole: role, startUrl: "/review", explore: false,
      readiness: { screens: [{ path: "/review", visible: ["h1"], roleGate: ".denied" }] },
    }));
    return analyzeProject(app);
  }
  const user = await capture("USER");
  const state = user.manifest.screens[0].instances[0].states[0];
  assert.equal(state.access, "role-required");
  assert.equal(user.manifest.sessionRole, "USER");
  assert.equal(coverageReport(user.manifest).routes.done, 0);
  assert.ok(user.manifest.diagnostics.some(item => item.code === "role-required"));
  const owner = await capture("OWNER");
  assert.equal(owner.manifest.screens[0].instances[0].states[0].access, undefined);
  assert.equal(coverageReport(owner.manifest).routes.done, 1);
  const url = await openViewer(t, user.directory, owner.directory);
  const list = await (await fetch(url + "/runs.json")).json();
  assert.deepEqual(list.map(run => [run.sessionRole, run.combined.done, run.combined.total]), [["USER", 1, 1], ["OWNER", 1, 1]]);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(url + "/?lang=ko");
  const picker = page.getByRole("combobox", { name: "캡처 세션" });
  assert.match(await picker.locator("option:checked").textContent(), /일반 회원/);
  await page.getByText("권한 필요", { exact: true }).first().waitFor();
  await picker.selectOption("2");
  await page.locator('img[src^="/runs/2/"]').first().waitFor();
  assert.match(await picker.locator("option:checked").textContent(), /운영자/);
  assert.equal(await page.getByText("권한 필요", { exact: true }).count(), 0);
});
