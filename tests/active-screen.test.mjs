import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { capturePage } from "@app-storyboard/core/capture-page";
import { networkSettingsSchema, readinessSettingsSchema } from "@app-storyboard/core/result";
import { startProject } from "./support/project.mjs";

async function captureFixture(t, html) {
  const app = await startProject(t, { "index.html": '<!doctype html><meta charset="utf-8">' + html });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  return (screens = [], path = "/", actions = []) => capturePage(browser, new URL(path, app.url), app.project,
    networkSettingsSchema.parse({}), { width: 390, height: 844 },
    readinessSettingsSchema.parse({ maxWaitMs: 450, stableForMs: 30, screens }), actions);
}

test("captures only the active route while a mounted home and older routes stay inert", async (t) => {
  const capture = await captureFixture(t, `
    <main>
      <section inert><h1>오늘</h1><button>계획</button><progress></progress>
        <nav><a href="/home">홈</a></nav><div aria-rowcount="100"></div></section>
      <section aria-hidden="true"><h1>로그인이 필요해요</h1><button>이전</button></section>
      <section style="opacity:0"><h1>닫힘</h1><button>숨김</button></section>
      <section><header><h1>알림 설정</h1></header><button data-app-storyboard-source="active">시간 설정</button></section>
    </main>`);
  const frame = await capture([{ path: "/", text: ["알림 설정"], hidden: ["progress"] }]);
  assert.equal(frame.ok, true);
  assert.equal(frame.heading, "알림 설정");
  assert.equal(frame.readiness.status, "ready", frame.readiness.reasons.join(" "));
  assert.equal(frame.access, undefined);
  assert.equal(frame.partialCollection, false);
  assert.deepEqual(frame.links, []);
  assert.deepEqual(frame.elements.map(({ id, name, token }) => [id, name, token]), [["element-5", "시간 설정", "active"]]);
});

test("uses a modal's accessible title and excludes background actions, content and activity", async (t) => {
  const capture = await captureFixture(t, `
    <nav><a href="/home">Home</a></nav>
    <main><h1>오늘</h1><button>닫기</button><progress></progress></main>
    <section role="dialog" aria-modal="true" aria-label="날짜 선택">
      <button onclick="this.parentElement.remove(); document.querySelector('progress').remove()">닫기</button>
    </section>
    <section role="dialog" aria-modal="true" aria-hidden="true"><h2>이전 달</h2></section>`);
  const modal = await capture();
  assert.equal(modal.ok, true);
  assert.equal(modal.heading, "날짜 선택");
  assert.equal(modal.overlay, "dialog");
  assert.equal(modal.readiness.status, "ready");
  assert.deepEqual(modal.elements.map(e => e.id), ["element-3"]);
  assert.deepEqual(modal.navigation.links, []);
  const missing = await capture([{ path: "/", text: ["오늘"] }]);
  assert.ok(missing.readiness.reasons.includes("Text is not visible: 오늘"));
  const closed = await capture([], "/", [{ selector: 'button:text-is("닫기")', label: "Close", expect: { text: ["오늘"] } }]);
  assert.equal(closed.ok, true, closed.error?.message);
  assert.equal(closed.readiness.status, "ready");
  assert.equal(closed.lastActionElementId, "element-3");
  assert.equal(closed.heading, "오늘");
});

test("matches hash router readiness and required reads without treating regular anchors as routes", async (t) => {
  const capture = await captureFixture(t, '<main><h1>활동 기록</h1><aside inert>기록 없음</aside></main>');
  for (const path of ["/stats", "#/stats", "/#/stats"]) {
    const frame = await capture([{ path: "/", text: ["홈"] }, { path, text: ["기록 없음"], requiredGraphql: ["Stats"] }],
      "/#/stats?month=12");
    assert.equal(frame.ok, true);
    assert.equal(frame.readiness.status, "condition-unmet", path);
    assert.ok(frame.readiness.reasons.includes("Text is not visible: 기록 없음"), path);
    assert.ok(frame.readiness.reasons.includes("Required GraphQL read unavailable: Stats"), path);
  }
  const anchor = await capture([{ path: "/", text: ["활동 기록"] }, { path: "/stats", text: ["기록 없음"] }], "/#stats");
  assert.equal(anchor.readiness.status, "ready");
});

test("evaluates the clicked help dialog separately from the already verified route", async (t) => {
  const capture = await captureFixture(t, `
    <main><h1>내 여행</h1><button onclick="document.querySelector('dialog').showModal()">도움말</button></main>
    <dialog><h2>내 여행 사용법</h2></dialog>`);
  const screens = [{ path: "/", visible: ["main button"], text: ["내 여행"] }];
  const openHelp = (text) => capture(screens, "/", [{ selector: "main button", label: "도움말 열기", expect: { text: [text] } }]);
  const help = await openHelp("내 여행 사용법");
  assert.equal(help.ok, true);
  assert.equal(help.readiness.status, "ready", help.readiness.reasons.join(" "));
  assert.equal(help.heading, "내 여행 사용법");
  const wrong = await openHelp("내 여행");
  assert.equal(wrong.readiness.status, "condition-unmet");
  assert.ok(wrong.readiness.reasons.includes("Text is not visible: 내 여행"));
});

test("does not recover a masked heading from a modal's accessible name", async (t) => {
  const capture = await captureFixture(t, `
    <section aria-modal="true" role="dialog" aria-label="Private title">
      <h2 data-storyboard-private>Private title</h2>
      <button>Close</button>
    </section>`);
  const modal = await capture();
  assert.equal(modal.ok, true);
  assert.equal(modal.heading, undefined);
  assert.equal(modal.overlay, "dialog");
});

test("waits for a delayed active control and reports the configured selector for repair", async (t) => {
  const capture = await captureFixture(t, `
    <main><h1>Screen</h1><button id="open" inert onclick="this.innerText='Opened'">Open</button></main>
    <script>setTimeout(() => document.getElementById("open").inert = false, 350)</script>`);
  const click = (selector) => capture([], "/", [{ selector, label: "Open", expect: { text: ["Opened"] } }]);
  const delayed = await click("#open");
  assert.equal(delayed.ok, true, delayed.error?.message);
  assert.equal(delayed.readiness.status, "ready");
  const missing = await click("#removed");
  assert.equal(missing.ok, false);
  assert.equal(missing.cause, "selector");
  assert.match(missing.error.message, /#removed/);
});

test("distinguishes a switched field without treating focus or animation classes as selection", async t => {
  const capture = await captureFixture(t, `
    <div><button class="border-blue-500 bg-blue-50" id="a">Arrival</button>
    <button class="border-gray-200 bg-white" id="b">Completion</button></div>
    <script>
      a.onclick = () => { a.classList.add("focused", "animate-pulse"); a.classList.replace("bg-blue-50", "bg-black"); };
      b.onclick = () => { [a.className, b.className] = [b.className, a.className] };
    </script>`);
  const initial = await capture();
  const click = selector => ({ selector, label: selector, expect: { text: ["Completion"] } });
  const focus = await capture([], "/", [click("#a")]);
  const switched = await capture([], "/", [click("#b")]);
  const restored = await capture([], "/", [click("#b"), click("#b")]);
  for (const frame of [initial, focus, switched, restored]) assert.ok(frame.ok, frame.error?.message);
  assert.equal(initial.fingerprint, focus.fingerprint);
  assert.notEqual(initial.fingerprint, switched.fingerprint);
  assert.equal(initial.fingerprint, restored.fingerprint);
});

test("an error page with a configured progress metric still blocks real loading indicators", async t => {
  const metric = '<div class="metric" role="progressbar" aria-valuetext="Unknown"></div>';
  const capture = await captureFixture(t, '<main>Retry' + metric + '</main>');
  const rule = [{ path: "/", progressMetric: ".metric", text: ["Retry"] }];
  assert.equal((await capture()).readiness.status, "condition-unmet");
  assert.equal((await capture(rule)).readiness.status, "ready");
  const busy = await captureFixture(t, '<main>Retry' + metric + '<div class="metric" aria-busy="true">Loading</div></main>');
  assert.equal((await busy(rule)).readiness.status, "condition-unmet");
});

test("a polite result heading distinguishes suggestions while status announcements remain transient", async t => {
  const capture = await captureFixture(t, `
    <div aria-live="polite"><h3 id="result">First</h3></div>
    <div role="status" aria-live="polite"><h3 id="notice">Idle</h3></div>
    <button onclick="document.querySelector('#notice').textContent='Updated'">Announce</button>
    <button onclick="document.querySelector('#result').textContent='Second'">Next</button>`);
  const initial = await capture();
  const click = label => capture([], "/", [{ selector: 'button:text-is("' + label + '")', label, expect: { visible: ["#result"] } }]);
  const notice = await click("Announce"), changed = await click("Next");
  for (const frame of [initial, notice, changed]) assert.ok(frame.ok, frame.error?.message);
  assert.equal(initial.fingerprint, notice.fingerprint);
  assert.notEqual(initial.fingerprint, changed.fingerprint);
});
