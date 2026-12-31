import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { watchDirect } from "../packages/cli/dist/direct-watch.js";

const hash = text => createHash("sha256").update(text).digest("hex");

async function watch(t, update, limit = 8) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "direct-watch-")));
  const root = join(base, "project"), store = join(base, "store");
  cpSync("tests/fixtures/vite-app", join(root, "src"), { recursive: true });
  mkdirSync(store, { mode: 0o700 });
  const stop = new AbortController();
  let url;
  t.mock.method(console, "error", line => { if (line.startsWith("Watch · http")) url = line.split(" ").at(-1); });
  const done = watchDirect(root, store, progress => update(root, store, progress), { signal: stop.signal, limit });
  t.after(async () => {
    stop.abort();
    await done;
    rmSync(base, { force: true, recursive: true });
  });
  for (let i = 0; !url && i < 100; i++) await Promise.race([done, delay(50)]);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[\da-f-]{36}\/$/);
  return { root, store, url, stop, done };
}

test("direct watch refreshes a live board after a burst of source edits and retains it after a failed update", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const { root, url } = await watch(t, (source, store, progress) => {
    progress?.("재사용 3 · 영향 화면 1");
    const text = readFileSync(join(source, "src/main.jsx"), "utf8");
    const html = text.includes("EDIT") ? "<h1>new</h1>" : "<h1>old</h1>";
    writeFileSync(join(store, "storyboard.html"), html);
    if (text.includes("BROKEN")) throw Error("failed");
    return hash(html);
  }, 3);
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(url);
  const frame = page.frameLocator("iframe");
  await frame.getByText("old").waitFor();
  assert.match(await page.getByRole("status").innerText(), /재사용 3 · 영향 화면 1/);
  const input = join(root, "src/main.jsx");
  writeFileSync(input, "/* EDIT 1 */");
  writeFileSync(input, "/* EDIT 2 */");
  await frame.getByText("new").waitFor();
  writeFileSync(input, "/* BROKEN */");
  await page.getByRole("status").filter({ hasText: "실패" }).waitFor();
  assert.equal(await frame.locator("h1").innerText(), "new");
  assert.equal(await (await fetch(url + "storyboard.html")).text(), "<h1>new</h1>");
  assert.equal((await (await fetch(url + "status")).json()).runs, 3);
});

test("direct watch exposes only a verified board at the local token URL and stops on abort", async t => {
  const { root, store, url, stop, done } = await watch(t, async (_, dir) => {
    const work = join(dir, "board-current");
    mkdirSync(work);
    writeFileSync(join(dir, "current"), "board-current");
    writeFileSync(join(work, "storyboard.html"), "verified");
    return hash("verified");
  });
  const response = await fetch(url + "storyboard.html");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("content-security-policy"), /sandbox allow-scripts/);
  assert.equal(await response.text(), "verified");
  for (const address of [new URL("/", url), url + "current", url + "src/main.jsx", url + "storyboard.json"])
    assert.equal((await fetch(address)).status, 404);
  assert.equal((await fetch(url, { headers: { origin: "https://example.invalid" } })).status, 403);
  assert.equal((await fetch(url, { method: "POST" })).status, 403);
  const badHost = await new Promise((resolve, reject) => {
    get(url, { headers: { host: "example.invalid" } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
  assert.equal(badHost, 403);
  writeFileSync(join(store, "board-current/storyboard.html"), "unverified");
  for (const name of ["node_modules", "build", ".cache"]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "new.jsx"), "");
  }
  await delay(1250);
  assert.equal((await (await fetch(url + "status")).json()).runs, 1);
  assert.equal(await (await fetch(url + "storyboard.html")).text(), "verified");
  stop.abort();
  await done;
  await assert.rejects(fetch(url));
});

test("direct watch rejects redirected artifacts and mismatched validation hashes", async t => {
  for (const mode of ["file", "directory", "pointer", "mismatch"]) {
    await t.test(mode, async t => {
      const { url } = await watch(t, async (root, dir) => {
        const file = join(root, "storyboard.html");
        writeFileSync(file, "private");
        if (mode === "directory") {
          symlinkSync(root, join(dir, "board-leak"));
          writeFileSync(join(dir, "current"), "board-leak");
        } else if (mode === "pointer") {
          writeFileSync(join(dir, "current"), "../project");
        } else if (mode === "file") symlinkSync(file, join(dir, "storyboard.html"));
        else writeFileSync(join(dir, "storyboard.html"), "different");
        return hash("private");
      }, 1);
      assert.equal((await (await fetch(url + "status")).json()).state, "failed");
      assert.equal((await fetch(url + "storyboard.html")).status, 404);
    });
  }
});

test("direct watch tracks only loaded local binary assets and dependencies once per edit", async t => {
  const { root, store, url } = await watch(t, async (root, store) => {
    mkdirSync(join(root, "assets"), { recursive: true });
    if (!existsSync(join(root, "assets/logo.png"))) {
      writeFileSync(join(root, "assets/logo.png"), "old");
      writeFileSync(join(root, "assets/test.woff2"), "old");
      symlinkSync(store, join(root, "assets/link"));
    }
    const file = name => ({ file: name, hash: hash("asset") });
    const resources = [
      { ...file("assets/logo.png"), status: "loaded", dependencies: [file("assets/logo.png"), file("assets/test.woff2")] },
      { ...file("assets/link/escaped.jpg"), status: "loaded" },
      { ...file("../store/assets/external.webp"), status: "loaded" },
      { ...file("assets/skipped.jpeg"), status: "failed" },
    ];
    const payload = Buffer.from(JSON.stringify({ design: { resources } })).toString("base64");
    const html = '<template id="input">' + payload + '</template>';
    writeFileSync(join(store, "storyboard.html"), html);
    return hash(html);
  });
  const count = async () => (await (await fetch(url + "status")).json()).runs;
  mkdirSync(join(store, "assets"));
  writeFileSync(join(store, "assets/external.webp"), "external");
  writeFileSync(join(store, "escaped.jpg"), "external");
  writeFileSync(join(root, "assets/skipped.jpeg"), "failed");
  writeFileSync(join(root, "assets/other.jpg"), "unused");
  await delay(1300);
  assert.equal(await count(), 1);
  for (const [name, expected] of [["logo.png", 2], ["test.woff2", 3]]) {
    writeFileSync(join(root, "assets", name), "updated");
    for (let i = 0; i < 25 && await count() < expected; i++) await delay(100);
    assert.equal(await count(), expected);
  }
  await delay(1200);
  assert.equal(await count(), 3);
});

test("direct watch notices a repaired image after a failed resource replaces a loaded one", async t => {
  const logo = "assets/logo.png";
  const { root, url } = await watch(t, async (root, store) => {
    if (!existsSync(join(root, "assets"))) {
      mkdirSync(join(root, "assets"));
      writeFileSync(join(root, logo), "initial");
    }
    const contents = existsSync(join(root, logo)) ? readFileSync(join(root, logo), "utf8") : "missing";
    const resources = [
      contents === "missing" ? { status: "failed", reason: "Unavailable or unsupported local resource" }
        : contents === "broken"
        ? { file: logo, status: "failed", reason: "Unsupported asset format" }
        : { file: logo, status: "loaded", hash: hash(contents) },
      { file: "assets/unknown.png", status: "failed", reason: "Unsupported asset format" },
    ];
    const payload = Buffer.from(JSON.stringify({ design: { resources } })).toString("base64");
    const html = '<template id="input">' + payload + '</template><h1>' + contents + '</h1>';
    writeFileSync(join(store, "storyboard.html"), html);
    return hash(html);
  });
  const count = async () => (await (await fetch(url + "status")).json()).runs;
  for (const [content, expected] of [["broken", 2], ["repaired", 3], ["missing", 4], ["restored", 5]]) {
    if (content === "missing") rmSync(join(root, logo));
    else writeFileSync(join(root, logo), content);
    for (let i = 0; i < 25 && await count() < expected; i++) await delay(100);
    assert.equal(await count(), expected);
    assert.ok((await (await fetch(url + "storyboard.html")).text()).endsWith("<h1>" + content + "</h1>"));
    if (content === "broken") {
      writeFileSync(join(root, "assets/unknown.png"), content);
      await delay(1200);
      assert.equal(await count(), expected);
    }
  }
});
