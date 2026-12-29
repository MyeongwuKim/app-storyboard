import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { stateFingerprint } from "../packages/core/dist/state-fingerprint.js";
import { startProject, analyzeProject } from "./support/project.mjs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

test("editing a task changes the visible action's availability even when its caption and URL stay fixed", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<input oninput="document.querySelector(\'button\').disabled=!this.value.trim()"><button disabled>Apply</button>');
  const input = page.locator("input");
  const initial = await stateFingerprint(page);
  await input.fill("walk");
  const enabled = await stateFingerprint(page);
  assert.notEqual(enabled, initial);
  await input.fill("read");
  assert.equal(await stateFingerprint(page), enabled);
  await input.clear();
  assert.equal(await stateFingerprint(page), initial);
});

// 실제 시나리오의 상태 저장과 출발 프레임 재생까지 검사한다.
test("a wizard records a click that only unlocks the next step", async t => {
  const app = await startProject(t, { "index.html": `<main><h1>Review</h1>
    <button id="unlock" onclick="document.querySelector('fieldset').disabled=false">Confirm</button>
    <fieldset disabled><button id="next">Continue</button></fieldset></main>` });
  await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({
    scenarios: [{ name: "Review", startUrl: "/", steps: [
      { label: "Confirm", selector: "#unlock", expect: { visible: ["#next:enabled"] } },
    ] }],
  }));
  const { manifest } = await analyzeProject(app);
  const clicks = manifest.transitions.filter(t => t.trigger === "scenario-click");
  assert.equal(clicks.length, 1);
  assert.notEqual(clicks[0].from.stateId, clicks[0].to.stateId);
});

test("live announcements stay transient while their control can become unavailable", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<button aria-live="polite">Apply</button><div aria-busy="true"><button>Wait</button></div>');
  const button = page.locator("button").first();
  const initial = await stateFingerprint(page);
  await page.locator("button").last().evaluate(el => el.disabled = true);
  await button.evaluate(el => { el.textContent = "Progress"; el.setAttribute("aria-disabled", "false"); });
  assert.equal(await stateFingerprint(page), initial);
  await button.evaluate(el => el.setAttribute("aria-disabled", "true"));
  assert.notEqual(await stateFingerprint(page), initial);
  await button.evaluate(el => el.removeAttribute("aria-disabled"));
  assert.equal(await stateFingerprint(page), initial);
});
