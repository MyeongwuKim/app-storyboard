import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { coverageReport } from "@app-storyboard/core/exploration-stats";
import { analyzeProject, openViewer, startProject } from "./support/project.mjs";

// PNG 왼쪽의 색상 띠를 읽어 저장된 이미지와 요소 좌표가 실제로 일치하는지 검사한다.
async function captureRows(t, body, {signedIn = false} = {}) {
  const app = await startProject(t, {
    "index.html": `<!doctype html><style>
      html,body {margin:0;height:100%;overflow:hidden}
      button {display:block;width:100%;border:0;height:56px}
    </style>${body}`,
    "app-storyboard.config.json": JSON.stringify({viewport: "mobile"}),
  });
  const args = [];
  if (signedIn) {
    const session = join(app.project, "session.json");
    await writeFile(session, JSON.stringify({cookies: [], origins: [
      {origin: new URL(app.url).origin, localStorage: [{name: "fixture", value: "member"}]},
    ]}));
    args.push("--storage-state", session);
  }
  const {directory, manifest} = await analyzeProject(app, ...args);
  if (signedIn) assert.equal(manifest.session, "storage-state");
  const state = manifest.screens[0].instances[0].states[0];
  assert.equal(state.capture.height, 844);
  assert.equal(state.fullCapture?.kind, "full-page");
  assert.equal(state.fullCapture.scrollRegions, 1);
  assert.equal(state.scrollCaptureIssue, undefined);
  assert.deepEqual(coverageReport(manifest).scroll, {done: 1, total: 1});
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const png = await readFile(join(directory, state.fullCapture.file));
  const rows = await page.evaluate(async data => {
    const image = new Image();
    image.src = "data:image/png;base64," + data;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    context.drawImage(image, -20, 0);
    const pixels = context.getImageData(0, 0, 1, canvas.height).data;
    return Array.from({length: canvas.height}, (_, y) =>
      (pixels[4*y] << 16) | (pixels[4*y+1] << 8) | pixels[4*y+2]);
  }, png.toString("base64"));
  assert.equal(rows.length, state.fullCapture.height);
  return {state, rows, page, directory};
}

test("captures both ends of a scrolled mobile list, preserving masks and the fixed footer", async t => {
  const {state, rows, page, directory} = await captureRows(t, `
    <header style="height:50px">
      <button style="position:fixed;top:0;height:50px;background:#008898">Saved routes</button>
    </header>
    <main style="height:calc(100vh - 106px);overflow-y:auto">
      <button style="background:#126121">First place</button>
      <div style="height:164px">Route details</div>
      <button style="height:40px">Behind header</button>
      <button>Partly visible</button>
      <div style="height:944px"></div>
      <button data-storyboard-private style="background:#cb1036">Private fixture</button>
      <button style="background:#306cab">Last place</button>
    </main>
    <footer style="position:fixed;bottom:0;width:100%"><button style="background:#880088">Map</button></footer>
    <script>document.querySelector("main").scrollTop = 270;</script>`);
  const first = state.elements.find(e => e.name === "First place");
  const last = state.elements.find(e => e.name === "Last place");
  const header = state.elements.find(e => e.name === "Saved routes");
  const footer = state.elements.find(e => e.name === "Map");
  const hidden = state.elements.find(e => e.name === "Behind header");
  const clipped = state.elements.find(e => e.name === "Partly visible");
  assert.equal(hidden.bounds.y, 0);
  assert.equal(hidden.viewportClip, null);
  assert.equal(hidden.fullBounds.y, 270);
  assert.equal(clipped.viewportClip.y, 50);
  assert.equal(clipped.viewportClip.height, 46);
  assert.equal(header.fullBounds.y, rows.indexOf(0x008898));
  assert.equal(header.fullBounds.y, 0);
  assert.equal(footer.bounds.y, 788);
  assert.equal(footer.fullBounds.y, rows.indexOf(0x880088));
  assert.equal(footer.fullBounds.y + footer.fullBounds.height, rows.length);
  assert.equal(first.bounds.y, -220);
  assert.equal(last.bounds.y, 1096);
  assert.ok(last.fullBounds.y > state.capture.height);
  assert.equal(rows[Math.floor(first.fullBounds.y + first.fullBounds.height / 2)], 0x126121);
  assert.equal(rows[Math.floor(last.fullBounds.y + last.fullBounds.height / 2)], 0x306cab);
  assert.equal(rows.filter(color => color === 0x880088).length, 56);
  assert.equal(rows.at(-1), 0x880088);
  assert.equal(rows.includes(0xcb1036), false);
  assert.equal(rows[Math.floor(last.fullBounds.y - 28)], 0xd8d8e2);
  assert.ok(!JSON.stringify(state).includes("Private fixture"));

  await t.test("opens the full list from the card and targets its last place from a mobile link", async t => {
    const viewer = await openViewer(t, directory);
    page.setDefaultTimeout(5000);
    await page.setViewportSize({width: 1440, height: 900});
    await page.goto(viewer + "/?lang=en");
    await page.getByRole("button", {name: /^Open full page · /}).click();
    await page.getByRole("button", {name: "Full page", exact: true, pressed: true}).waitFor();
    await page.setViewportSize({width: 390, height: 844});
    await page.goto(viewer + "/?lang=ko&frame=screen-1&panel=full");
    await page.getByRole("button", {name: "전체 페이지", exact: true, pressed: true}).waitFor();
    await page.getByRole("button", {name: "요소", exact: true}).click();
    await page.getByRole("button", {name: "현재 화면", exact: true}).click();
    const covered = page.getByRole("button", {name: "이미지에서 선택 · Behind header"});
    assert.equal(await covered.count(), 0);
    await page.getByRole("button", {name: "전체 페이지", exact: true}).click();
    assert.equal(await covered.count(), 1);
    const image = page.getByRole("img", {name: /전체 캡처$/});
    await image.evaluate(element => element.decode());
    assert.equal(await image.evaluate(element => element.naturalHeight), rows.length);
    const target = page.getByRole("button", {name: "이미지에서 선택 · Last place"});
    await target.click();
    assert.equal(await target.getAttribute("aria-pressed"), "true");
    const hotspot = await target.boundingBox();
    const displayed = await image.boundingBox();
    assert.ok(Math.abs(hotspot.y - displayed.y - last.fullBounds.y * displayed.height / rows.length) < 2);
  });
});

test("masks account text that appears only after the signed-in list is scrolled", async t => {
  const {state, rows} = await captureRows(t, `
    <main style="height:100%;overflow-y:auto">
      <div style="height:1370px">Account preferences</div>
      <div role="status" style="height:48px;background:#c12031;text-align:center">Loading</div>
      <div style="height:36px;background:#1133dd">End</div>
    </main>
    <script>
      const list = document.querySelector("main");
      list.addEventListener("scroll", () => {
        if (list.scrollTop > 0 && localStorage.getItem("fixture") === "member") {
          document.querySelector("[role=status]").textContent = "test.member@example.test";
        }
      });
    </script>`, {signedIn:true});
  assert.equal(rows.indexOf(0x1133dd), 1418);
  assert.equal(rows.includes(0xc12031), false);
  assert.equal(rows.filter(color => color === 0xd8d8e2).length, 48);
  assert.equal(rows[1394], 0xd8d8e2);
  assert.ok(!JSON.stringify(state).includes("test.member@example.test"));
});

test("captures the last paragraph in a text-only modal without extending the background list", async t => {
  const {state, rows} = await captureRows(t, `
    <main style="height:100%;overflow:auto">
      <div style="height:3500px">Background</div>
      <button style="background:#c01010">Hidden place</button>
    </main>
    <section role="dialog" aria-modal="true" aria-label="Privacy" style="position:fixed;inset:auto 0 0;background:white">
      <h2>Privacy</h2>
      <article style="height:320px;overflow-y:auto">
        <div style="height:1100px">Start of terms</div>
        <p style="height:60px;margin:0;background:#00abce;text-align:center">End of terms</p>
      </article>
    </section>`);
  assert.equal(state.elements.length, 0);
  assert.ok(rows.indexOf(0x00abce) > state.capture.height);
  assert.equal(rows.filter(color => color === 0x00abce).length, 60);
  assert.equal(rows.includes(0xc01010), false);
});

test("keeps the viewport and reports a gap when scrolling changes the list or exceeds the capture limit", async t => {
  for (const [reason, size] of [["unstable", 1600], ["limit", 18000]]) {
    const app = await startProject(t, {
      "index.html": `<!doctype html><style>body{margin:0}main{height:100vh;overflow-y:auto}</style>
        <main><div style="height:${size}px">First page</div><button>Last</button></main>
        <script>document.querySelector("main").addEventListener("scroll", event => {
          if (event.target.scrollTop) event.target.firstElementChild.textContent = "Another page";
        });</script>`,
      "app-storyboard.config.json": JSON.stringify({viewport:"mobile"}),
    });
    const {manifest} = await analyzeProject(app);
    const frame = manifest.screens[0].instances[0].states[0];
    assert.equal(frame.capture.height, 844);
    assert.equal(frame.fullCapture, undefined);
    assert.equal(frame.scrollCaptureIssue, reason);
    assert.equal(frame.elements[0].fullBounds, undefined);
    const report = coverageReport(manifest);
    assert.deepEqual(report.scroll, {done:0, total:1});
    assert.equal(report.partial, true);
  }
});

test("reports adjacent content and a footer covering the end of the list instead of stitching them twice", async t => {
  for (const other of [
    '<aside style="position:absolute;right:0;top:0;width:100px">Separate panel</aside>',
    '<footer style="position:fixed;bottom:0;width:100%;height:50px;background:white">Overlay</footer>',
  ]) {
    const app = await startProject(t, {
      "index.html": `<!doctype html><style>body{margin:0}main{width:290px;height:100vh;overflow:auto}</style>
        <main><div style="height:1300px">First</div><button>Last</button></main>${other}`,
      "app-storyboard.config.json": JSON.stringify({viewport:"mobile"}),
    });
    const {manifest} = await analyzeProject(app);
    const state = manifest.screens[0].instances[0].states[0];
    assert.equal(state.scrollCaptureIssue, "unsupported");
    assert.equal(state.fullCapture, undefined);
    assert.deepEqual(coverageReport(manifest).scroll, {done:0, total:1});
  }
});

test("keeps an external tooltip once when it moves with its list", async t => {
  const {rows} = await captureRows(t, `
    <main style="height:100vh;overflow:auto"><div style="height:1450px">Settings</div></main>
    <aside role="tooltip" style="position:fixed;top:200px;width:100%;height:70px;background:#14756c;text-align:center">
      Notification schedule
    </aside>
    <script>document.querySelector("main").addEventListener("scroll", event => {
      document.querySelector("aside").style.top = (200 - event.target.scrollTop) + "px";
    });</script>`);
  assert.equal(rows.indexOf(0x14756c), 200);
  assert.equal(rows.filter(color => color === 0x14756c).length, 70);
});
