// 동결된 로컬 증거에서 실행한다. 기존 CLI의 화면 비교와 별개인 12경로 검사다.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { render } from "../../experiments/ai-source-analysis/renderer/render.mjs";
import { matchesRows, observeRows } from "./todomvc-rows.mjs";

const [fixture, output] = process.argv.slice(2);
if (!fixture || !output) throw Error("Expected frozen QA directory and new output directory");
async function read(file, digest) {
  const bytes = await readFile(join(fixture, file));
  if (digest) assert.equal(createHash("sha256").update(bytes).digest("hex"), digest, file);
  return file.endsWith(".json") ? JSON.parse(bytes) : bytes;
}
const truth = await read("truth.json", "9242dfeb537a87c3e78fd70f8921648e0bdf8671c816cc9e05e99a4281c04b74");
const oracle = await read("original.json", "e6ee2df796f9cf767251095b574f7cbb2221813f58cebea900a93364a51ff2a1");
const app = await read("reviewed.html", "7276eacd9a88fa3d4f2416881ed6db85e50be8cf2fe8dd231b81057ea7748df6");
const board = render(await read("storyboard.json"), { map: await read("map.json") });
const aliases = new Map([["Use Redux", "Plan walk"], ["Second", "Read book"], ["Updated", "Visit park"]]);
await mkdir(output);
await writeFile(join(output, "storyboard.html"), board);
const browser = await chromium.launch();
const records = [];

async function perform(root, action, names) {
  if (action.startsWith("enter") || action.includes("Enter")) {
    const add = action.startsWith("enter");
    const field = root.locator(add ? "header input" : "li input[type=text]");
    const text = add ? "Second" : action.startsWith("empty") ? "" : "Updated";
    await field.fill(names.get(text) ?? text);
    await field.press("Enter");
  } else if (action === "toggle first") await root.locator("li input[type=checkbox]").first().click();
  else if (action === "toggle all") await root.locator("section > span > label").click();
  else if (action.startsWith("double")) await root.locator("li label").first().dblclick();
  else await root.getByText(action, { exact: true }).first().click();
}

async function record(root, width, expected, names) {
  const snapshot = await root.evaluate(el => ({
    value: el.querySelector("header input")?.value,
    footer: el.querySelector("footer span")?.textContent,
    tab: el.querySelector("footer .selected,footer [data-key$=On]")?.textContent,
    clear: !!el.querySelector("footer > button"),
    master: !!el.querySelector("section input[type=checkbox]"),
    edit: el.querySelector("li input[type=text]")?.value,
    // 기존 관측 결과도 같은 시점에 보존한다.
    rows: [...el.querySelectorAll("li label")].map(label => label.textContent),
    completed: [...el.querySelectorAll("li input[type=checkbox]")].map(box => box.checked),
    height: el.matches(".mount") ? el.offsetHeight : innerHeight,
    width: el.matches(".mount") ? el.offsetWidth : innerWidth,
  }));
  const containers = await root.evaluate(observeRows);
  const shared = snapshot.width === width && snapshot.value === expected.value &&
    snapshot.footer === expected.footer && snapshot.tab === expected.tab && snapshot.clear === expected.clear &&
    snapshot.edit === (names.get(expected.edit) ?? expected.edit) && !(expected.footer == null && snapshot.master);
  const legacy = names.size > 0 && shared && snapshot.rows.length === expected.rows.length && expected.rows.every(([text, state], k) =>
    names.get(text) === snapshot.rows[k] && snapshot.completed[k] === state.includes("completed"));
  const sameFrame = snapshot.height === (width === 390 ? 844 : 900);
  return { ...snapshot, containers, ...(names.size ? { legacy } : {}),
    pass: shared && sameFrame && matchesRows(expected, containers, names) };
}

async function replay(width, original) {
  for (const [index, path] of truth.paths.entries()) {
    const url = "https://benchmark.invalid/";
    const context = await browser.newContext({
      viewport: { width: original ? width : 1440, height: original && width === 390 ? 844 : 900 },
      offline: true, serviceWorkers: "block", acceptDownloads: false,
      reducedMotion: "reduce", timezoneId: "UTC", locale: "en-US",
    });
    const errors = [];
    await context.route("**/*", route => {
      if (route.request().url() !== url) {
        errors.push("external request");
        return route.abort();
      }
      const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
      return route.fulfill({ body: original ? app : board, contentType: "text/html; charset=utf-8",
        headers: original ? {"Content-Security-Policy": policy} : {} });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(1500);
    page.on("pageerror", e => errors.push(e.message));
    const root = page.locator(original ? ".todoapp" : ".chosen .mount").first();
    const names = original ? new Map() : aliases;
    const i = index + 1;
    const ref = oracle.find(row => row.width === width && row.i === i);
    assert.equal(ref.s.length, path.length);
    const row = { width, original, i, s: [] };
    records.push(row);
    try {
      await page.goto(url);
      if (!original) {
        await page.click("#board");
        await page.selectOption("#device", width === 390 ? "mobile" : "desktop");
      }
      for (const [j, expected] of ref.s.entries()) {
        if (j) {
          await perform(root, path[j-1], names);
          const jump = page.locator('button.jump:has-text("상태 시뮬레이션")');
          if (!original && await jump.count() === 1) await jump.click();
        }
        // fill 또는 별도 focus 호출 전에 편집 진입을 기록한다.
        await page.waitForTimeout(80);
        row.s.push(await record(root, width, expected, names));
        if (i >= 9 && i <= 11 && j) await page.screenshot({
          path: join(output, [original ? "app" : "board", width, i, j].join("-") + ".png"),
        });
      }
    } catch (err) {
      row.error = err.message.slice(0, 400);
    }
    if (errors.length) row.error = errors.splice(0).join(", ");
    row.pass = !row.error && row.s.length === ref.s.length && row.s.every(step => step.pass);
    if (!original) row.legacy = !row.error && row.s.length === ref.s.length && row.s.every(step => step.legacy);
    await context.close();
  }
}

try {
  for (const width of [390,1440]) {
    await replay(width,true);
    await replay(width,false);
    const atWidth = records.filter(row => row.width === width);
    const source = atWidth.filter(row => row.original);
    const result = atWidth.filter(row => !row.original);
    console.log(width, { original: source.filter(r => r.pass).length, legacy: result.filter(r => r.legacy).length,
      paired: result.filter((r,i) => r.pass && source[i].pass).length });
  }
} finally {
  await browser.close();
  await writeFile(join(output, "observations.json"), JSON.stringify(records,null,2));
}
if (records.some(r => !r.pass)) process.exitCode = 1;
