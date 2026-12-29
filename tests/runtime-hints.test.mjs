import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, symlinkSync, linkSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runtimeHints } from "../packages/core/dist/runtime-hints.js";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "local-action-hints-")),
    root = join(dir, "project"),
    app = join(root, "apps", "web");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(app, { recursive: true });
  function put(file, source) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
    return path;
  }
  return { root, app, put, dir };
}
const url = (path = "/") => new URL(path, "http://localhost:5173");
test("Playwright and Cypress literals are local ordering hints and never loaded as code", (t) => {
  const { root, app, put, dir } = fixture(t),
    side = join(dir, "executed");
  put(
    "e2e/home.spec.mjs",
    `
 import {test} from "@playwright/test";
 import {writeFileSync} from "node:fs";
 writeFileSync(${JSON.stringify(side)},"ran");
 test("a",async({page})=>{
   await page.goto("/#/" + unknown);
   await page.goto("/#/home");
   await page.getByRole("button",{name:"내 여행", exact:true}).click();
 });
 test("b",async({page})=>{
   await page.getByRole("tab",{name:"영화"}).click();
 });
 `,
  );
  put(
    "apps/web/cypress/e2e/nav.cy.ts",
    `
 it("c",()=>{cy.visit("/profile");cy.contains("a","Details").click();});
 it("d",()=>{cy.visit("/prefs");cy.findByRole("switch",{name:"Sound"}).click();});`,
  );
  const hints = runtimeHints(root, app);
  assert.deepEqual(hints.stats, { files: 2, actions: 4, recorded: 0 });
  assert.equal(existsSync(side), false);
  assert(hints.matches("button", "내 여행", url("/#/home?date=example")));
  assert(!hints.matches("button", "내 여행", url("/other")));
  assert(!hints.matches("link", "내 여행", url("/#/home")));
  assert(!hints.matches("button", "내", url("/#/home")));
  assert(hints.matches("tab", "영화", url("/another")));
  assert(hints.matches("link", "Details", url("/profile")));
  assert(hints.matches("switch", "Sound", url("/prefs")));
  assert(!JSON.stringify(hints).includes("Details"));
});
test("dynamic and sensitive input, external navigation and untrusted selectors do not become hints", (t) => {
  const { root, app, put } = fixture(t);
  put(
    "e2e/inert.spec.ts",
    `
 import {test} from "@playwright/test";
 test("unsafe",async({page})=>{
  await page.getByRole("button",{name:/Continue/}).click();
  await page.getByRole("button",{name:"Secret " + value}).click();
  await page.getByRole("button",{name:"Open",...other}).click();
  await page.getByRole("button",{name:"Continue"}).click({force:true});
  await page.getByRole("button",{name:"user@invalid.test"}).click();
  await page.getByRole("button",{name:"비밀번호 변경"}).click();
  await page.getByRole("button",{name:"Delete"}).click();
  await page.getByRole("button",{name:"Unclicked"}).isVisible();
  await page.getByRole("textbox",{name:"Search"}).fill("private");
  await page.goto("https://outside.invalid");await page.getByRole("button",{name:"Other"}).click();
  await page.goto("/login");await page.getByRole("button",{name:"Next"}).click();
  await page.goto("/path?token=value");await page.getByRole("button",{name:"Next"}).click();
 });
 // page.getByRole("button",{name:"Text"}).click();
 `,
  );
  put("e2e/ignored.spec.js", "const unused = \"page.getByRole('button',{name:'Open'}).click()\";");
  put("node_modules/e2e/unsafe.spec.js", 'page.getByRole("button",{name:"Open"}).click()');
  assert.equal(runtimeHints(root, app).stats.actions, 0);
});
test("explicit recordings work without discovery and accept only literal local controls", (t) => {
  const { root, app, put } = fixture(t);
  const good = { role: "button", name: "Show options", route: "/prefs" };
  put("e2e/a.spec.ts", 'test("a",async({page})=>page.getByRole("button",{name:"Tests"}).click())');
  const path = put(
    "clips/demo.json",
    JSON.stringify({
      actions: [
        good,
        { ...good, route: "//outside.invalid" },
        { ...good, route: "/auth" },
        { ...good, route: "/x?token=123" },
        { ...good, name: "123456" },
        { ...good, value: "session" },
        { ...good, role: "textbox" },
        { ...good, action: "fill" },
      ],
    }),
  );
  for (const file of [path, "clips/demo.json"]) {
    const h = runtimeHints(root, app, file, false);
    assert.deepEqual(h.stats, { files: 0, actions: 0, recorded: 1 });
    assert(h.matches("button", "Show options", url("/prefs")));
    assert(!h.matches("button", "Show options", url("/prefs/other")));
    assert(!h.matches("button", "Tests", url("/prefs")));
    assert.deepEqual(Object.keys(h).sort(), ["matches", "stats"]);
  }
  assert.equal(runtimeHints(root, app, undefined, false).stats.recorded, 0);
});
test("recording paths and discovery never follow links or read outside the project", (t) => {
  const { root, app, put, dir } = fixture(t);
  const json = JSON.stringify({ actions: [{ role: "button", name: "Read", route: "/" }] });
  const outside = put("../outside.json", json);
  symlinkSync(outside, join(root, "link.json"));
  linkSync(outside, join(root, "hard.json"));
  symlinkSync(dir, join(root, "outside"));
  put("../other.spec.ts", 'test("a",async({page})=>page.getByRole("button",{name:"Untrusted"}).click())');
  symlinkSync(dir, join(root, "e2e"));
  put("too-large.json", " ".repeat(1024 * 1024) + json);
  put("invalid.json", "{");
  assert.equal(runtimeHints(root, app).stats.actions, 0);
  for (const file of [
    "../outside.json",
    outside,
    "link.json",
    "hard.json",
    "outside/outside.json",
    "too-large.json",
    "invalid.json",
    "missing.json",
  ]) {
    assert.throws(
      () => runtimeHints(root, app, file),
      (e) => /recording/i.test(e.message) && !e.message.includes(root),
    );
  }
});

test("skip inactive tests, never reuse a route after a dynamic query and ignore arbitrary record payloads", (t) => {
  const { root, app, put } = fixture(t);
  put(
    "e2e/cases.spec.ts",
    `
 import {test} from "@playwright/test";
 test.skip("unavailable",async({page})=>{await page.getByRole("button",{name:"Inactive"}).click()});
 test("active",async({page})=>{
   await page.goto("/old");
   await page.goto("/results?selected=" + choice);
   await page.getByRole("button",{name:"Filters"}).click();
   await page.goto("/settings");
   await page.getByRole("button",{name:"Open"}).click();
 });
 `,
  );
  const hints = runtimeHints(root, app);
  assert(!hints.matches("button", "Inactive", url()));
  assert(hints.matches("button", "Filters", url("/search")));
  assert(!hints.matches("button", "Open", url("/old")));
  assert(hints.matches("button", "Open", url("/settings")));
  const wrong = put("playback.json", JSON.stringify({ cookies: [], actions: [] }));
  assert.throws(() => runtimeHints(root, app, wrong), /recording/i);
});
