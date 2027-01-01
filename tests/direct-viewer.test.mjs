import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium } from "playwright";
import { render } from "../experiments/ai-source-analysis/renderer/render.mjs";

// 분석기를 실행하지 않고 기존 오프라인 포맷으로 카드와 시뮬레이션을 함께 검사한다.
function documentFixture(routeOnly = false, artwork = false, navigation = false, branch = "", explorer = {}) {
  const hash = "0".repeat(64);
  const ref = { sourceRefs: ["src"] };
  const screen = (id, path, states) => ({
    ...ref,
    id,
    routeRef: path,
    componentRef: "app",
    name: id,
    defaultStateRef: states[0],
    states,
    status: "partial",
    reason: "Fixture",
  });
  const state = (id, screenRef, rootRef = "label") => ({
    ...ref,
    id,
    screenRef,
    rootRef,
    name: id,
    status: "partial",
    reason: "Fixture",
  });
  const board = {
    schemaVersion: "1.0",
    project: { id: "project", name: "Test", width: 390, height: 844, stack: ["React"], notes: "Test" },
    metadata: {
      model: "fixture",
      revision: "test",
      mode: "test",
      contractHash: hash,
      started: "test",
      finished: "test",
      units: [{ id: "unit", files: ["App.jsx"], dependsOn: [], key: hash }],
      sourceHashes: { "App.jsx": hash },
      componentHashes: { app: hash, note: hash },
      usage: {
        sessions: 1,
        inputTokens: null,
        outputTokens: null,
        readOperations: 0,
        sourceBytes: 0,
        returnedBytes: 0,
        distinctFiles: 0,
        retries: 0,
        timeouts: 0,
        failures: 0,
      },
    },
    sources: [{ id: "src", file: "App.jsx", line: 1 }],
    routes: ["home", "profile", "other"].map((id) => ({ ...ref, id, path: "/" + id, componentRef: "app", ...(branch === "guard" && id === "profile" ? { condition: "auth" } : {}) })),
    components: [{ ...ref, id: "app", name: "App" }, { ...ref, id: "note", name: "NoteText" }],
    screens: [
      screen("one", "home", ["start", "sheet"]),
      screen("two", "profile", ["me"]),
      screen("three", branch === "ambiguous" ? "profile" : "other", ["extra"]),
    ],
    states: [
      state("start", "one", "open"),
      state("sheet", "one"),
      state("me", "two", "section"),
      state("extra", "three"),
    ],
    elements: [
      { ...ref, id: "open", tag: "button", text: "Open", actionRefs: ["show"], ...(artwork ? { children: ["mark"] } : {}) },
      ...(artwork ? [{
        ...ref, id: "mark", tag: "img", assetRef: "art",
        visual: { icon: "Mark", strokeWidth: 1.75 },
        computed: { style: { width: "22px", height: "22px", color: "#123456" } },
      }] : []),
      { ...ref, id: "section", tag: "section", style: { lineHeight: "22px" }, children: ["heading", "label"] },
      { ...ref, id: "heading", tag: "h1", text: "Portfolio", style: { fontSize: "48px", ...(branch === "zero" ? { lineHeight: "0px" } : {}) } },
      { ...ref, id: "label", tag: "div", text: "Content", componentRef: "note" },
    ],
    actions: [
      {
        ...ref,
        id: "show",
        label: "Show",
        elementRef: "open",
        trigger: "click",
        handler: "open()",
        kind: navigation ? "navigation" : "open",
      },
    ],
    transitions: [
      { ...ref, id: "go", from: "start", ...(routeOnly ? { destinationRouteRef: "profile" } : { to: "sheet" }), ...(branch === "query" ? { preserveQuery: true } : {}), actionRef: "show", status: "source", change: "Show" },
    ],
    assets: artwork ? [{
      ...ref, id: "art", name: "Mark",
      vector: {
        viewBox: "0 0 24 24", attrs: { stroke: "currentColor" },
        children: [{ tag: "rect", attrs: { width: "20", height: "20", x: "2", y: "2", "clip-path": 'path("M0 0H24V24H0Z")' } }],
      },
    }] : [],
    dependencies: [],
    layouts: [],
    samples: [],
    styles: [],
  };
  if (branch === "missing") {
    delete board.elements[0].text;
    board.elements[0].children = ["glyph"];
    board.elements.push(
      { ...ref, id: "glyph", tag: "i", visual: { classes: "icon-outline" } },
      { ...ref, id: "portrait", tag: "img", attrs: { alt: "Guest" }, style: { width: "32px", height: "32px", borderRadius: "50%" } },
    );
    board.states[1].rootRef = "portrait";
  }
  if (branch === "fragment" || branch === "document") {
    board.states[0].rootRef = "article";
    board.elements[0].props = { href: "#section-title" };
    board.elements.push(
      { ...ref, id: "article", tag: "div", style: { height: "400px", overflowY: "auto" }, children: ["open", "space", "target"] },
      { ...ref, id: "space", tag: "div", style: { height: "700px" } },
      { ...ref, id: "target", tag: "h2", text: "Section", props: { id: "section-title" } }
    );
    if (branch === "document") {
      const article = board.elements.find(e => e.id === "article");
      delete article.style;
      article.children.unshift("off", "on");
      board.elements.find(e => e.id === "space").style.height = "1500px";
      for (const id of ["on", "off"]) board.elements.push({
        ...ref, id, tag: "input", attrs: { type: "checkbox" }, props: { checked: String(id === "on") }
      });
    }
    board.actions[0].kind = "anchor";
    board.transitions[0].to = "start";
  }
  if (branch === "disabled") board.elements[0].disabled = true;
  if (branch === "controls") {
    board.states[0].controls = {open: false, filter: "all", search: ""};
    board.states[1].controls = {open: true, filter: "new", search: "draft"};
  }
  if (branch === 'devices') {
    Object.assign(board.project, {width:1440,height:900,devices:{
      type:'hybrid', supported:['mobile','desktop'], default:'mobile', confidence:'high',
      evidence:['WebView and desktop layout'], viewports:{mobile:{width:390,height:844},desktop:{width:1440,height:900}}
    }})
    board.states[1].availableOn = ['mobile']
    board.elements[0].variants = {mobile:{classes:'compact',children:['label'],style:{paddingLeft:'16px'}}}
  }
  if (typeof branch === 'function') branch(board);
  return render(board, explorer);
}

test("service groups use real targets and AI journeys distinguish examples from confirmed states", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const width of [1440,390]) {
    const p = await browser.newPage({offline:true,viewport:{width,height:width === 390 ? 844 : 900},hasTouch:width===390});
    p.setDefaultTimeout(2200);
    const map = {
      purpose:"<b>Test</b>", groups:[{name:"Feed",screenRefs:["one"]},{name:"User",screenRefs:["two"]}],
      journeys:[{goal:"Visit profile",transitionRefs:["go","gone"]}]
    };
    await p.setContent(documentFixture(true,false,true,"",{map}));
    const open = async () => {
      await p.click("#develop");
      await p.click("#dev-map");
    };
    await open();
    assert.match(await p.innerText("#facts"), /<b>Test<\/b>/);
    assert.ok(await p.locator("#facts").evaluate(el => el.scrollWidth <= el.clientWidth));
    await p.click(".serviceJourney summary");
    await p.waitForSelector(".serviceJourney .stepEvidence");
    assert.match(await p.innerText("#facts"), /미연결/);
    assert.match(await p.innerText("#facts"), /경로만/);
    await p.click(".serviceJourney .stepEvidence");
    assert.match(await p.innerText("#facts"), /App.jsx/);
    await open();
    await p.click(".serviceEdge summary");
    await p.click(".serviceEdge .stepTarget");
    assert.equal(await p.locator(".chosen").first().getAttribute("data-id"),"me");
    await p.close();
  }
});

test("legacy maps do not invent goals or links for disconnected states", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage({offline:true});
  p.setDefaultTimeout(2200);
  await p.setContent(documentFixture());
  await p.click("#develop");
  await p.click("#dev-map");
  assert.equal(await p.locator(".servicePage").count(),3);
  assert.equal(await p.locator(".serviceJourney,.serviceEdge").count(),0);
  await p.click(".servicePage");
  assert.equal(await p.locator(".chosen").first().getAttribute("data-id"),"start");
});

test("offline SVG retains its source paint, card-local size and parent action", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
  const external = [];
  page.on("request", (req) => { if (/^https?:/.test(req.url())) external.push(req.url()); });
  await page.setContent(documentFixture(false, true));
  const icon = page.locator(".chosen .mount svg");
  assert.equal(await icon.getAttribute("stroke-width"), "1.75");
  assert.deepEqual(await icon.evaluate(el => [getComputedStyle(el).width, getComputedStyle(el).stroke]), ["22px", "rgb(18, 52, 86)"]);
  assert.notEqual(await page.locator("#menu svg").evaluate(el => getComputedStyle(el).color), "rgb(18, 52, 86)");
  const clip = await icon.locator("clipPath").getAttribute("id", { timeout: 1000 });
  assert.match(clip, /^board-clip-\d+$/);
  assert.equal(await icon.locator("clipPath path").getAttribute("d"), "M0 0H24V24H0Z");
  assert.equal(await icon.locator("rect").getAttribute("clip-path"), "url(#" + clip + ")");
  await icon.locator("rect").click();
  assert.equal(await page.locator(".chosen").getAttribute("data-id"), "sheet");
  assert.deepEqual(external, []);
});

test("direct viewer keeps explicit selection, releases transient states and isolates detail on another page", async (t) => {
  const html = documentFixture();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setContent(html);
  const chosen = () => page.locator(".chosen").getAttribute("data-id");
  await page.click(".chosen [data-act]");
  assert.equal(await chosen(), "sheet");
  await page.click("#fit");
  await page.click('.card[data-id="me"] .cardhead');
  assert.equal(await chosen(), "me");
  assert.equal(await page.locator(".card").count(), 3);
  await page.fill("#find", "none");
  await page.fill("#find", "");
  assert.equal(await page.locator("#pages .active").getAttribute("aria-current"), "page");
  await page.click("#focus");
  assert.equal(await page.locator(".card").count(), 1);
  assert.equal(await chosen(), "me");
  await page.click('#pages [data-page="one"]');
  assert.equal(await chosen(), "start");
  await page.click("#linked");
  assert.equal(await page.locator(".card").count(), 1);
  await page.click("#expand");
  assert.equal(await page.locator(".card").count(), 2);
  await page.waitForSelector("#edges [data-transition=go]");
  assert.deepEqual(errors, []);
});

test("a route without a destination state offers an explicit example, fits the banner and returns to its source", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true, offline: true,
  });
  page.setDefaultTimeout(4000);
  await page.setContent(documentFixture(true));
  await page.tap("#linked");
  await page.tap("#center");
  await page.tap(".chosen [data-act]");
  assert.equal(await page.locator(".chosen").getAttribute("data-id"), "start");
  assert.equal(await page.isVisible("#detail"), false);
  await page.tap("#journey .example");
  assert.equal(await page.locator(".chosen").getAttribute("data-id"), "me");
  assert.match(await page.innerText("#journey"), /조건 미반영/);
  await page.waitForFunction(() => {
    const rect = document.querySelector(".chosen").getBoundingClientRect();
    const view = document.querySelector("#viewport").getBoundingClientRect();
    return rect.top >= view.top && rect.bottom <= view.bottom;
  });
  assert.ok(await page.locator(".card[data-id=start]").evaluate(el => el.offsetLeft < document.querySelector(".chosen").offsetLeft));
  await page.tap("#journey .return");
  assert.equal(await page.locator(".chosen").getAttribute("data-id"), "start");
  assert.equal(await page.isVisible("#journey"), false);
  await page.tap("#filters");
  await page.tap('#types input[value="page"]');
  assert.equal(await page.locator(".card").count(), 1);
  await page.tap("#allFlows");
  assert.equal(await page.locator(".card").count(), 2);
});

test("a source navigation opens the labelled default example and keeps selection across four views", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
  page.setDefaultTimeout(3000);
  await page.setContent(documentFixture(true, false, true));
  await page.click(".chosen [data-act]");
  assert.equal(await page.locator(".chosen").getAttribute("data-id"), "me");
  assert.match(await page.innerText("#journey"), /기본 예시/);
  for (const mode of ["structure", "linked", "focus", "board"]) {
    await page.click("#" + mode);
    assert.equal(await page.locator(".chosen").getAttribute("data-id"), "me");
    assert.equal(await page.locator("#pages [aria-current=page]").getAttribute("data-page"), "two");
    if (mode === "structure") assert.equal(await page.locator(".card .mount").count(), 3);
    if (mode === "focus") {
      assert.equal(await page.isVisible("#layerTree"), true);
      await page.click('[data-component-id="app"]');
      assert.equal(await page.locator("[data-layer-mark]").count(), 0);
      await page.click(".chosen [data-key=label]");
      assert.equal(await page.locator('[data-component-id="note"]').getAttribute("aria-current"), "true");
    }
  }
  await page.click("#journey .return");
  assert.equal(await page.locator(".chosen").getAttribute("data-id"), "start");
  await page.click("#info");
  assert.match(await page.innerText("#facts"), /원본 런타임/);
});

test("sitemap fold buttons toggle repeatedly and the active state survives a mode switch", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
  page.setDefaultTimeout(3000);
  await page.setContent(documentFixture());
  await page.click("#structure");
  for (const count of [4, 3]) {
    await page.click(".site-links [aria-expanded]");
    assert.equal(await page.locator(".card").count(), count);
  }
  await page.click("#pages .tree-states summary");
  await page.click('[data-state-id="sheet"]');
  await page.click("#linked");
  assert.equal(await page.locator(".chosen").getAttribute("data-id"), "sheet");
  await page.click("#stateOnly");
  assert.equal(await page.locator(".card").count(), 2);
});

test("a guard change, a preserved query or an ambiguous target cannot silently open a default state", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const branch of ["guard", "query", "ambiguous"]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
    page.setDefaultTimeout(3000);
    await page.setContent(documentFixture(true, false, true, branch));
    await page.click(".chosen [data-act]");
    assert.equal(await page.locator(".chosen").getAttribute("data-id"), "start", branch);
    assert.equal(await page.isVisible("#journey .example"), branch !== "ambiguous");
    await page.close();
  }
});

test("source thumbnails intersect their windows and search includes components in alternate states", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
  await page.setContent(documentFixture());
  await page.click("#structure");
  assert.equal(await page.locator(".thumbnail .mount").evaluateAll(els => els.filter(el => {
    const outer = el.parentElement.getBoundingClientRect();
    const inner = el.getBoundingClientRect();
    return inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1 &&
      inner.left >= outer.left - 1 && inner.right <= outer.right + 1 && inner.height > 20;
  }).length), 3);
  await page.fill("#find", "NoteText");
  assert.equal(await page.locator("[data-page]").count(), 3);
});

test("unreset headings with a larger font than the inherited line box leave space before the next block", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
  for (const branch of ["inherited", "zero"]) {
    await page.setContent(documentFixture(false, false, false, branch));
    await page.click('[data-page="two"]');
    const gap = await page.locator(".chosen h1").evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return el.nextElementSibling.getBoundingClientRect().top - range.getBoundingClientRect().bottom;
    });
    assert.ok(gap >= 0, branch + " title overlaps its sibling by " + (-gap));
  }
});

test("fragment simulation uses an exact inert target within its own card and leaves the viewer URL alone", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, offline: true });
  await page.setContent(documentFixture(false, false, false, "fragment"));
  await page.click("#fit");
  for (let i = 0; i < 6; i++) await page.click("#minus");
  await page.click(".chosen [data-act]");
  assert.ok(await page.locator(".chosen [data-key=article]").evaluate(el => el.scrollTop > 300));
  assert.equal(await page.locator("#section-title").count(), 0);
  assert.equal(page.url(), "about:blank");
});

test("document fragments scroll the screen viewport without changing the outer document", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage({offline:true});
  await p.setContent(documentFixture(false,false,false,"document"));
  await p.click(".chosen [data-act]");
  const visible = await p.locator(".chosen .mount").evaluate(el => {
    const section = el.querySelector('[data-key="target"]').getBoundingClientRect();
    return el.scrollTop > 300 && section.top >= el.getBoundingClientRect().top && section.bottom <= el.getBoundingClientRect().bottom + 1;
  });
  assert.ok(visible);
  assert.equal(p.url(), "about:blank");
});

test("read-only checkboxes reflect concrete boolean props on reconstructed screens", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage({offline:true});
  await p.setContent(documentFixture(false,false,false,"document"));
  assert.deepEqual(await p.locator(".chosen input").evaluateAll(inputs => inputs.map(el => el.checked)),[false,true]);
});

test("state controls select only documented examples and show two non-executable previews", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage({offline:true});
  await p.setContent(documentFixture(false,false,false,"controls"));
  await p.click("#develop");
  await p.click("#dev-sim");
  await p.check('[data-control="open"]');
  assert.equal(await p.getAttribute(".chosen","data-id"), "sheet");
  await p.click("#simCompare");
  assert.equal(await p.locator("#simDialog [data-preview-id] .mount").count(),2);
  assert.equal(await p.locator("#simDialog [data-preview-id=start] h3").innerText(),"start");
  assert.equal(await p.locator("#simDialog [data-preview-id=start] .mount").innerText(),"Open");
  const diff = await p.locator(".simWindow").first().evaluate(el => {
    const box = el.getBoundingClientRect(), child = el.firstElementChild.getBoundingClientRect();
    return Math.abs(box.x + box.width/2 - child.x - child.width/2);
  });
  assert.ok(diff < 2);
  await p.click("#simClose");
  await p.setViewportSize({width:820,height:780});
  assert.ok(await p.locator("#viewport").evaluate(el => el.offsetHeight > 180));
  assert.ok(await p.locator("#detail").evaluate(el => el.getBoundingClientRect().bottom <= innerHeight + 1));
  await p.click("#simReset");
  assert.equal(await p.getAttribute(".chosen","data-id"), "start");
  await p.fill('[data-control="search"]',"not present");
  await p.press('[data-control="search"]',"Enter");
  assert.equal(await p.getAttribute(".chosen","data-id"), "start");
  await p.fill('[data-control="search"]',"draft");
  await p.press('[data-control="search"]',"Enter");
  assert.equal(await p.getAttribute(".chosen","data-id"), "sheet");
});

test("a disabled action does not simulate even when the state can be previewed", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage({offline:true});
  await p.setContent(documentFixture(false,false,false,"disabled"));
  assert.equal(await p.locator(".chosen [data-act]").isDisabled(),true);
  await p.click("#develop");
  await p.click("#dev-sim");
  const b = p.locator("#facts .devPane button").filter({hasText:"→"}).first();
  assert.equal(await b.isDisabled(),true);
});

test("project questions cite saved evidence offline and open the selected flow", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage({offline:true});
  p.setDefaultTimeout(2400);
  await p.setContent(documentFixture());
  await p.click("#develop");
  await p.click("#dev-ask");
  await p.fill("#askText","이 버튼을 누르면 어디로 이동해?");
  await p.click("#askLocal");
  assert.equal(await p.isDisabled("#askAI"),true);
  assert.match(await p.locator(".askFact .code").first().innerText(), /L1/);
  await p.click(".askFact button");
  assert.equal(await p.getAttribute("#linked","aria-pressed"), "true");
});

test("missing photos retain their layout, alt and failed asset evidence offline", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ offline:true });
  await page.setContent(documentFixture(false, false, false, "missing"));
  const action = page.locator(".chosen .mount button");
  assert.equal(await action.getAttribute("aria-label"), "Show");
  assert.equal(await action.locator("i").getAttribute("data-missing-label"), "Show");
  await action.click();
  assert.equal(await page.locator(".chosen").getAttribute("data-id"), "sheet");
  const portrait = page.locator(".chosen .mount img");
  assert.deepEqual(await portrait.evaluate(el => [
    el.alt, el.naturalWidth, el.getAttribute("src"), getComputedStyle(el).width,
    getComputedStyle(el).height, el.title, getComputedStyle(el).backgroundImage.includes("repeating-linear-gradient"),
  ]), ["Guest", 0, null, "32px", "32px", "이미지 미확인 · Guest", true]);
});

test("device selection replaces responsive children, preserves page and simulated transitions", async t => {
  const browser=await chromium.launch()
  t.after(()=>browser.close())
  const p=await browser.newPage({offline:true,viewport:{width:1440,height:900}})
  await p.setContent(documentFixture(false,false,false,'devices'))
  const size=()=>p.locator('.chosen .mount').first().evaluate(el=>[el.offsetWidth,el.offsetHeight])
  assert.deepEqual(await size(),[390,844])
  const label=p.locator('.chosen [data-key=open] [data-key=label]')
  assert.equal(await label.count(),1)
  await p.selectOption('#device','desktop')
  assert.deepEqual(await size(),[1440,900])
  assert.equal(await label.count(),0)
  await p.selectOption('#device','mobile')
  await label.click()
  assert.equal(await p.locator('.chosen').getAttribute('data-id'),'sheet')
  await p.selectOption('#device','desktop')
  assert.match(await p.locator('.chosen .mount').innerText(),/지원하지 않는 상태/)
  await p.selectOption('#device','mobile')
  assert.equal(await p.locator('.chosen').getAttribute('data-id'),'sheet')
})

test("editing follows only the matching draft, then Enter or blur, with explicit cancel", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage({offline:true});
  p.setDefaultTimeout(2000);
  const html = documentFixture(false,false,false,b => {
    const sourceRefs = ["src"];
    b.actions[0].trigger = "doubleClick";
    b.screens[0].states.push("draft","saved");
    for (const id of ["sheet","draft","saved"]) {
      const st = {...b.states[1], id, rootRef:id+"Root"};
      if (id === "sheet") b.states[1] = st;
      else b.states.push(st);
      const el = {id:st.rootRef,sourceRefs,tag:"input",componentRef:"note",attrs:{value:id==="sheet"?"old":"fresh"},actionRefs:[]};
      if (id==="sheet") el.props={autoFocus:"true"};
      if (id==="saved") el.props={readOnly:"true"};
      b.elements.push(el);
      const link = (trigger,to) => {
        const key = id+el.actionRefs.length;
        el.actionRefs.push(key);
        b.actions.push({...b.actions[0],id:key,elementRef:el.id,trigger});
        b.transitions.push({...b.transitions[0],id:key+"Go",from:id,actionRef:key,to});
      };
      if(id==="sheet") link("onChange","draft");
      if(id==="draft") {
        link("change","sheet");
        link("keydown Enter","saved");
        link("blur","saved");
        link("keyup Escape","start");
      }
      if(id==="saved") link("change","start");
    }
  });
  const input=p.locator(".chosen input");
  for(const method of ["Enter","blur","Escape"]){
    await p.goto("about:blank");
    await p.setContent(html);
    await p.click("#board");
    await p.locator(".chosen .mount button").dblclick();
    assert.equal(await input.inputValue(),"old");
    assert.equal(await input.evaluate(el => document.activeElement === el),true);
    await input.fill("other");
    await input.press("Enter");
    assert.equal(await p.locator(".chosen").getAttribute("data-id"),"sheet");
    await input.fill("fresh");
    if(method==="blur") await input.blur();
    else await input.press(method);
    assert.equal(await p.locator(".chosen").getAttribute("data-id"),method==="Escape"?"start":"saved");
    if(method!=="Escape") assert.equal(await input.isEditable(),false);
  }
});
test("labels target controls in their own screen and decorations are not content spans",async t=>{
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const p=await browser.newPage({offline:true});
  p.setDefaultTimeout(2300);
  await p.setContent(documentFixture(false,false,false,b=>{
    const sourceRefs=["src"];
    b.states[0].rootRef="group";
    b.elements.push(
      {id:"group",sourceRefs,tag:"footer",children:["checkLabel","open","count"],computed:{style:{},before:{style:{position:"absolute"},text:""}}},
      {id:"checkLabel",sourceRefs,tag:"label",props:{htmlFor:"switch"},text:"Toggle"},
      {id:"count",sourceRefs,tag:"span",text:"Count"}
    );
    delete b.elements[0].text;
    Object.assign(b.elements[0],{tag:"input",attrs:{type:"checkbox"},props:{id:"switch"}});
    b.actions[0].trigger="change";
    b.transitions[0].condition="user accepts";
  }));
  await p.click("#board");
  assert.equal(await p.locator(".chosen footer span").first().textContent(),"Count");
  assert.equal(await p.locator(".chosen label").evaluate(el=>el.control?.dataset.key),"open");
  await p.locator(".chosen label").click();
  await p.locator("button.jump").filter({hasText:"상태 시뮬레이션"}).click();
  assert.equal(await p.locator(".chosen").getAttribute("data-id"),"sheet");
  assert.equal(await p.locator("button.jump").filter({hasText:"상태 시뮬레이션"}).count(),0);
});

test("a locked picker can open on click without making the text editable",async t=>{
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const p=await browser.newPage({offline:true});
  p.setDefaultTimeout(1800);
  await p.setContent(documentFixture(false,false,false,b=>{
    delete b.elements[0].text;
    Object.assign(b.elements[0],{tag:"input",attrs:{value:"Pick"},props:{readOnly:"true"}});
  }));
  await p.click("#board");
  assert.equal(await p.locator(".chosen input").isEditable(),false);
  await p.click(".chosen input");
  assert.equal(await p.locator(".chosen").getAttribute("data-id"),"sheet");
});

test("a matching value does not approve a guarded change or survive further typing",async t=>{
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const p=await browser.newPage({offline:true});
  p.setDefaultTimeout(1800);
  await p.setContent(documentFixture(false,false,false,b=>{
    for(const el of b.elements.filter(x=>["label","open"].includes(x.id))){
      delete el.text;
      Object.assign(el,{componentRef:"note",tag:"input",attrs:{value:el.id==="label"?"a":""}});
    }
    b.actions[0].trigger="input";
    b.transitions[0].condition="permitted";
  }));
  await p.click("#board");
  await p.fill(".chosen input","a");
  assert.equal(await p.locator(".chosen").getAttribute("data-id"),"start");
  assert.equal(await p.locator("button.jump").count(),1);
  await p.fill(".chosen input","ab");
  assert.equal(await p.locator("button.jump").count(),0);
});

test("recorded textarea, select and radio values use their stored state without submission",async t=>{
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const p=await browser.newPage({offline:true});
  p.setDefaultTimeout(2000);
  for (const tag of ["textarea","select","input"]) {
    await p.goto("about:blank");
    await p.setContent(documentFixture(false,false,false,b=>{
      for(const el of b.elements.filter(x=>["label","open"].includes(x.id))){
        delete el.text;
        const selected=el.id==="label";
        el.tag=tag;
        el.componentRef="note";
        if (tag==="input") {
          el.attrs={type:"radio"};
          el.props={checked:String(selected)};
        } else el.attrs={value:selected?"blue":"red"};
        if (tag==="select") el.children=["red","blue"];
      }
      if(tag==="select")for(const id of ["red","blue"])b.elements.push({id,tag:"option",sourceRefs:["src"],text:id,attrs:{value:id}});
      b.actions[0].trigger="change";
    }));
    await p.click("#board");
    const control=p.locator(".chosen .mount "+tag);
    if(tag==="input") await control.click();
    else if(tag==="select") await control.selectOption("blue");
    else await control.fill("blue");
    assert.equal(await p.locator(".chosen").getAttribute("data-id"),"sheet");
    if(tag==="input") assert(await control.isChecked());
    else assert.equal(await control.inputValue(),"blue");
  }
});

test("query qualifiers replay the recorded example, back requires an observed push", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const guarded of [false, true]) {
    const p = await browser.newPage({offline:true});
    p.setDefaultTimeout(2400);
    await p.setContent(documentFixture(false,false,true,b => {
      const go = b.transitions[0];
      Object.assign(go,{to:"me",destinationRouteRef:"profile",query:{sort:"new"},
        condition:guarded ? "permission required" : "optional sort key",
        navigation:guarded ? {mode:"push"} : {mode:"push",when:"query-only"}});
      b.elements[1].actionRefs = ["back"];
      b.actions.push({...b.actions[0],id:"back",kind:"history",elementRef:"section"});
      for (const to of ["start","extra"]) b.transitions.push({
        id:"return."+to,sourceRefs:go.sourceRefs,from:"me",actionRef:"back",status:"source",
        to,change:"Back",condition:"previous entry "+to,navigation:{mode:"back",when:"previous-state"}});
    }));
    await p.click(".chosen button[data-key=open]");
    const id = () => p.locator(".chosen").getAttribute("data-id");
    assert.equal(await id(),guarded ? "start" : "me");
    if (guarded) continue;
    await p.click(".chosen [data-key=section]");
    assert.equal(await id(),"start");
    await p.click('[data-page="two"]');
    await p.click(".chosen [data-key=section]");
    assert.equal(await id(),"me");
    assert.ok(await p.isVisible("#facts"));
  }
});

test("plain stylesheet documents retain native block spacing while explicit source overrides win", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  const metrics = el => {
    const style = getComputedStyle(el);
    return [style.lineHeight, style.marginTop, el.offsetHeight];
  };
  await page.setContent('<!doctype html><html lang="ko"><div style="font:16px sans-serif"><h1>Portfolio</h1></div>');
  const expected = await page.locator("h1").evaluate(metrics);
  await page.setContent(documentFixture(false, false, false, board => {
    const section = board.elements.find(e => e.id === "section");
    delete section.style;
    section.tag = "div";
    section.visual = { sheets: ["src"] };
    section.computed = { style: { fontFamily: "sans-serif" } };
    delete board.elements.find(e => e.id === "heading").style;
    Object.assign(board.elements.find(e => e.id === "label"), { tag: "p", style: { marginTop: "3px" } });
  }));
  await page.click('[data-page="two"]');
  assert.deepEqual(await page.locator(".chosen h1").evaluate(metrics), expected);
  assert.equal((await page.locator(".chosen p").evaluate(metrics))[1], "3px");
});

test("a bound example must identify a parameter of the actual destination", () => {
  assert.throws(() => documentFixture(false,false,true,b => {
    b.routes[1].path = "/profiles/[id]";
    Object.assign(b.transitions[0],{to:"me",destinationRouteRef:"profile",
      binding:{sampleRef:"users",key:"id",value:"1"},params:{other:"{{id}}"},
      navigation:{mode:"push",when:"bound-row"}});
  }), /Missing route row/);
});

test("a foreground overlay without a layer remains clickable above sticky page chrome", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const p = await browser.newPage({offline:true,hasTouch:true,viewport:{width:390,height:844}});
  await p.setContent(documentFixture(false,false,false,b => {
    Object.assign(b.states[1],{rootRef:"section",overlayRef:"dismiss"});
    b.elements[2].style = {position:"sticky",top:"0",zIndex:"40",height:"120px",margin:"0"};
    b.elements.push({id:"dismiss",sourceRefs:["src"],tag:"button",text:"Dismiss",actionRefs:["hide"],
      style:{position:"absolute",top:"4px",left:"8px",width:"80px",height:"40px"}});
    b.actions.push({...b.actions[0],id:"hide",elementRef:"dismiss",kind:"close"});
    b.transitions.push({...b.transitions[0],id:"back",from:"sheet",to:"start",actionRef:"hide"});
  }));
  await p.tap(".chosen [data-key=open]",{timeout:2400});
  await p.tap(".chosen [data-key=dismiss]",{timeout:1800});
  assert.equal(await p.locator(".chosen").getAttribute("data-id"),"start");
});
