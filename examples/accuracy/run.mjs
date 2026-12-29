// 고정한 사례를 실제 앱에서 실행하고, 준비된 두 시점에 엔진이 구별한 상태와 JSX 위치만 저장한다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { summarize } from "./score.mjs";
import { checkScreenLinks } from "../check-screen-links.mjs";

const [, , app, phase, folder] = process.argv;
assert(["daylo", "routeone"].includes(app) && /^[\w-]+$/.test(phase) && folder,
  "node examples/accuracy/run.mjs daylo|routeone freeze|before|after OUTPUT");
const { cases, run } = await import("./" + app + ".mjs");
const root = resolve("..", app === "daylo" ? "focus-hybrid" : "routeone");
const web = join(root, app === "daylo" ? "apps/web-ui" : "apps/web");
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], {encoding:"utf8"}).trim();
const digest = files => {
  const hash = createHash("sha256");
  for (const file of files.sort()) hash.update(file.split("/").pop()).update(readFileSync(file));
  return hash.digest("hex");
};
const file = name => join(folder, app + "-" + name + ".json");
const save = (name, data) => writeFileSync(file(name), JSON.stringify(data, null, 2) + "\n", {flag:"wx"});
assert.equal(git(root, "status", "--short"), "", "Use a clean app revision");
assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
assert(cases.length >= 50);
const keyed = cases.map(c => {
  assert(["holdout", "dev"].includes(c.group));
  for (const key of ["from","target","file","line","pre","action","expected","to","kind","id"]) assert(c[key], key);
  const line = readFileSync(join(root, c.file), "utf8").split("\n")[c.line - 1];
  const tags = [...line.matchAll(/<(button|a|NavLink|Link|input|textarea|select)\b/g)];
  assert.equal(tags.length, 1, c.id);
  return {...c, column:tags[0].index + 1};
});
mkdirSync(folder, {recursive:true});
const fixtures = readdirSync("examples").filter(f => f.startsWith(app === "daylo" ? "daylo-" : "masil-") &&
  f.endsWith("fixtures.mjs")).map(f => "examples/" + f);
const truth = { app, revision: git(root, "rev-parse", "HEAD"), node: process.version,
  inputs: digest([...fixtures, "examples/accuracy/" + app + ".mjs", "examples/accuracy/score.mjs",
    "examples/accuracy/run.mjs", "packages/vite-plugin/dist/index.js", "package-lock.json"]),
  cases:keyed };
if (phase === "freeze") {
  save("truth", truth);
  console.log(app, cases.length, "frozen");
  process.exit(0);
}
assert.deepEqual(JSON.parse(readFileSync(file("truth"))), JSON.parse(JSON.stringify(truth)));
const dist = phase === "before" ? join(folder, "original") : "packages/core/dist";
const core = name => import(pathToFileURL(resolve(dist, name + ".js")));
const { captureElements, elementSelector } = await core("capture-elements");
const { stateFingerprint } = await core("state-fingerprint");
const { documentUrl, routeLocation } = await core("router-location");
const { createElementAnalyzer } = await core("analyze-elements");
const analyze = createElementAnalyzer(root, (path, base) => new URL(path, base), web);
const mask = 'input[type="password"],input[type="email"],input[autocomplete="username"],a[href^="mailto:"],a[href^="tel:"],[data-storyboard-private]';
const engine = digest(readdirSync(dist).filter(f => f.endsWith(".js")).map(f => join(dist, f)));
const rows = keyed.map(c => ({...c, status:"unexecuted", reason:"not reached"}));
const paths = new Set();
const location = page => {
  const url = routeLocation(new URL(page.url()));
  return url.pathname + url.search;
};
const meta = {};
// Playwright의 visible은 투명도 0도 허용한다. 짧은 진입 애니메이션이 끝난 뒤 양쪽 프레임을 읽는다.
async function settle(page) {
  await page.evaluate(async () => {
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    const pending = document.getAnimations().filter(a =>
      a.playState === "running" && a.effect?.getComputedTiming().endTime <= 1000);
    await Promise.race([Promise.allSettled(pending.map(a => a.finished)), new Promise(done => setTimeout(done, 1100))]);
  });
}
async function visit(page, {id, locator}, execute) {
  const row = rows.find(r => r.id === id);
  assert.equal(row.status, "unexecuted");
  assert.equal(location(page), row.from);
  meta.browser = page.context().browser().version();
  meta.viewport = page.viewportSize();
  await settle(page);
  const before = documentUrl(new URL(page.url())).href;
  // DOM 순번으로 실제 조작 대상을 식별한다. 정답표의 파일명이나 텍스트로 분석 결과를 검색하지 않는다.
  const index = await locator.evaluate((el, selector) => [...document.querySelectorAll(selector)].indexOf(el), elementSelector);
  const elements = await captureElements(page, mask);
  const control = elements.find(e => e.id === "element-" + (index + 1));
  const start = await stateFingerprint(page);
  row.status = "indeterminate";
  row.reason = "outcome assertion failed";
  await execute();
  await settle(page);
  const end = await stateFingerprint(page);
  const address = location(page);
  const distinct = start !== end || before !== documentUrl(new URL(page.url())).href;
  const item = control && analyze([control], new URL(before), true)[0];
  const source = item?.source;
  paths.add(row.from.split("?")[0]);
  paths.add(address.split("?")[0]);
  Object.assign(row, {status:"checked", reason:undefined, address, distinct,
    element:Boolean(item), source:source ? source.file + ":" + source.line + ":" + source.column : null,
    result:"URL and DOM assertions passed"});
}
visit.failed = (spec, error) => {
  const row = rows.find(r => r.id === spec.id);
  row.reason = (row.status === "unexecuted" ? "setup" : "outcome") + " " + error.name;
  console.error(spec.id, row.reason);
  process.exitCode = 1;
};
visit.route = async (page, path) => {
  assert.equal(location(page), path);
  paths.add(path.split("?")[0]);
};
try {
  await run(visit);
} catch (error) {
  console.error("Stopped at", rows.find(r => r.status !== "checked")?.id, error.name);
  process.exitCode = 1;
}
// 지정 이동은 별도의 원본 CLI 결과에서 검사한다. 여기서는 실제 확인된 경로 집합만 대조한다.
const { paths: required, missingPaths } = checkScreenLinks(app, "2026-12-27", [{
  screens:[{instances:[{states:[...paths].map(path => ({id:path, url:"http://localhost" + path}))}]}], transitions:[],
}]);
const by = key => Object.fromEntries(Object.entries(Object.groupBy(rows, r => r[key])).map(([k,v]) => [k,summarize(v)]));
const report = { app, phase, revision:truth.revision, inputs:truth.inputs, engine, head:git(".", "rev-parse","HEAD"),
  ...meta, cache:"fresh browser, fresh analyzer", required, missingPaths, total:summarize(rows), group:by("group"), kind:by("kind"), rows };
save(phase, report);
console.log(app, phase, report.group.dev, missingPaths);
