import assert from "node:assert/strict";
import { test } from "node:test";
import { diffBoards } from "../experiments/ai-source-analysis/renderer/delta.mjs";

// 레이아웃과 CSS를 공유하지만 목록·데이터·전환은 첫 화면에서만 쓰는 두 화면.
function fixture() {
  const ref = { sourceRefs: ["jsx"] }, hash = "0".repeat(64);
  const names = ["list", "about"];
  return {
    metadata: { sourceHashes: { "App.jsx": hash, "base.css": hash } },
    sources: [{ id: "jsx", file: "App.jsx", line: 1 }, { id: "sheet", file: "base.css", line: 1 }],
    routes: names.map(id => ({ ...ref, id: id + "Route", path: "/" + id, componentRef: id + "Page" })),
    screens: names.map(id => ({ ...ref, id, name: id, routeRef: id + "Route", componentRef: id + "Page",
      layoutRef: "shell", states: [id + "State"], defaultStateRef: id + "State", status: "sample" })),
    layouts: [{ ...ref, id: "shell", name: "Shell", rootRef: "outer" }],
    components: [
      { ...ref, id: "shellPage", name: "Shell", children: ["listPage", "aboutPage"] },
      { ...ref, id: "listPage", name: "List", children: ["row"] },
      { ...ref, id: "aboutPage", name: "About" },
      { ...ref, id: "row", name: "Row", props: ["item"], rootRef: "button" },
    ],
    states: names.map(id => ({ ...ref, id: id + "State", name: "Default", screenRef: id,
      rootRef: id + "Root", status: "sample" })),
    elements: [
      { ...ref, id: "outer", tag: "div", componentRef: "shellPage", children: ["slot"], computed: { digest: hash } },
      { ...ref, id: "slot", tag: "slot" },
      { ...ref, id: "aboutRoot", tag: "p", text: "About" },
      { ...ref, id: "listRoot", tag: "div", children: ["button"] },
      { id: "button", sourceRefs: ["jsx", "sheet"], tag: "button", repeatRef: "items", componentRef: "row",
        props: { item: "{{title}}" }, actionRefs: ["open"], visual: { classes: "card", sheets: ["sheet"] },
        computed: { style: { color: "black" }, digest: hash } },
    ],
    dependencies: [
      { ...ref, id: "api", name: "GET /items", kind: "API", fields: ["title"], componentRefs: [] },
      { ...ref, id: "hook", name: "useItems", kind: "Hook", fields: ["title"], componentRefs: ["row"], upstreamRefs: ["api"] },
    ],
    samples: [{ ...ref, id: "items", name: "Items", dependencyRef: "hook", data: [{ title: "One" }] }],
    actions: [{ ...ref, id: "open", label: "Open", elementRef: "button", handler: "show", kind: "navigate", trigger: "click" }],
    transitions: [{ ...ref, id: "go", from: "listState", to: "aboutState", actionRef: "open", change: "Show", status: "source" }],
    design: { resources: [{ kind: "sheet", importer: "App.jsx", file: "base.css", hash, status: "loaded" }], fonts: [] },
    assets: [], styles: [],
  };
}

test("line offsets, analysis metadata, record order and regenerated IDs leave equivalent pages unchanged", () => {
  const a = fixture(), b = fixture();
  b.sources[0].line++;
  b.metadata.usage = { sessions: 2 };
  b.metadata.finished = "later";
  b.elements.reverse();
  b.components[2].children = [];
  b.elements[0].children = [];
  const renamed = JSON.parse(JSON.stringify(b), (_, value) =>
    typeof value === "string" && ["list", "listRoute", "listState", "row", "button", "open", "go"].includes(value)
      ? "new-" + value : value);
  renamed.screens[0].name = "list";
  renamed.routes[0].path = "/list";
  renamed.elements[0].tag = "button";
  const result = diffBoards(a, renamed);
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.pages.map(p => [p.before, p.after, p.kind]), [["list", "new-list", "same"], ["about", "about", "same"]]);
});

test("sample edits remain separate from source and UI changes", () => {
  const a = fixture(), b = fixture();
  b.samples[0].data[0].title = "Changed";
  b.elements[4].repeatRef = b.samples[0].id = "newItems";
  b.samples[0].name = "New examples";
  const result = diffBoards(a, b);
  assert.deepEqual(result.files, []);
  assert.deepEqual(result.changes.map(c => c.category), ["sample"]);
  assert.equal(result.pages[0].kind, "same");
  assert.deepEqual(result.pages[0].changes[0].afterElements, ["button"]);
  assert.deepEqual(result.pages[1].changes, []);
});

test("component props, data, controls and outgoing actions affect only the owning page", () => {
  const a = fixture(), b = fixture();
  b.components[3].props.push("theme");
  b.components[1].children = [];
  b.elements[4].props.theme = "contrast";
  b.dependencies[0].fields.push("key");
  b.actions[0].handler = "select";
  b.transitions[0].to = "listState";
  b.states[0].controls = { open: true };
  b.routes[0].path = "/inventory";
  const { pages, changes } = diffBoards(a, b);
  assert.deepEqual(pages.map(p => p.kind), ["modified", "same"]);
  assert.deepEqual(pages[0].changes, changes);
  assert.deepEqual(changes.map(c => c.category).sort(), ["action", "component", "data", "props", "props", "route", "state", "transition"]);
  assert.deepEqual(changes.find(c => c.category === "transition").afterElements, ["button"]);
  assert.deepEqual(changes.find(c => c.category === "action").beforeRefs, ["jsx"]);
  assert.ok(changes.some(c => c.label.includes("+theme")));
  assert.ok(changes.some(c => c.label.includes("/list → /inventory")));
});

test("a stylesheet hash is global, actual classes and computed styles are page-specific", () => {
  const a = fixture(), b = fixture();
  const hash = "f".repeat(64);
  b.design.resources[0].hash = hash;
  b.elements[0].computed.digest = hash;
  b.elements[4].computed.digest = hash;
  b.metadata.sourceHashes["base.css"] = hash;
  b.metadata.sourceHashes["new.jsx"] = hash;
  delete b.metadata.sourceHashes["App.jsx"];
  const result = diffBoards(a, b);
  assert.deepEqual(result.files, [
    { file: "App.jsx", kind: "removed" }, { file: "base.css", kind: "modified" }, { file: "new.jsx", kind: "added" },
  ]);
  assert.equal(result.changes.length, 1);
  assert.match(result.changes[0].label, /base\.css/);
  assert.deepEqual(result.pages.map(p => p.kind), ["same", "same"]);
  for (const edit of [e => e.visual.classes = "new", e => e.computed.style.color = "blue"]) {
    const current = structuredClone(b);
    edit(current.elements[4]);
    const { pages } = diffBoards(a, current);
    assert.deepEqual(pages.map(p => p.kind), ["modified", "same"]);
    assert.equal(pages[0].changes[0].category, "design");
    assert.deepEqual(pages[0].changes[0].beforeElements, ["button"]);
  }
});

test("changed asset hashes, CSS records and added overlays retain the owning elements", () => {
  const a = fixture();
  a.assets.push({ id: "asset", name: "Icon", sourceRefs: ["jsx"], data: "data:image/png;base64,AA==" });
  a.design.resources.push({ kind: "icon", file: "icon.png", assetRef: "asset", hash: "0".repeat(64), status: "loaded", importer: "App.jsx" });
  a.styles.push({ id: "style", css: { color: "black" }, sourceRefs: ["sheet"] });
  a.elements[4].assetRef = "asset";
  a.elements[4].styleRefs = ["style"];
  const b = structuredClone(a);
  b.design.resources[1].hash = "b".repeat(64);
  b.styles[0].css.color = "blue";
  b.elements.push({ id: "modal", tag: "div", sourceRefs: ["jsx"] });
  b.states[0].overlayRef = "modal";
  const { pages, changes } = diffBoards(a, b);
  assert.deepEqual(pages.map(p => p.kind), ["modified", "same"]);
  const design = changes.filter(c => c.category === "design");
  assert.equal(design.length, 2);
  assert.ok(design.every(c => c.afterElements.includes("button")));
  assert.deepEqual(changes.find(c => c.kind === "added").afterElements, ["modal"]);
  assert.deepEqual(diffBoards(b, a).changes.find(c => c.kind === "removed").beforeElements, ["modal"]);
});

test("added and removed pages expose only the corresponding screen ID", () => {
  const a = fixture(), b = fixture();
  b.screens.pop();
  b.states.pop();
  b.routes.pop();
  a.transitions = b.transitions = [];
  const removed = diffBoards(a, b).pages.find(p => p.kind === "removed");
  assert.equal(removed.before, "about");
  assert.equal(removed.after, undefined);
  const added = diffBoards(b, a).pages.find(p => p.kind === "added");
  assert.equal(added.after, "about");
  assert.equal(added.before, undefined);
});

test("a shared layout change appears on both pages and once in the global list", () => {
  const a = fixture(), b = fixture();
  b.elements[0].computed.style = { padding: "2px" };
  const { pages, changes } = diffBoards(a, b);
  assert.equal(changes.length, 1);
  assert.deepEqual(pages.map(p => p.kind), ["modified", "modified"]);
  assert.ok(pages.every(p => p.changes.length === 1 && p.changes[0].afterElements[0] === "outer"));
});

test("ambiguous equivalent element IDs are not matched by order", () => {
  const a = fixture(), b = fixture();
  for (const [board, ids] of [[a, ["first", "second"]], [b, ["third", "fourth"]]]) {
    board.elements[2].children = ids;
    board.elements.push(...ids.map(id => ({ id, tag: "span", sourceRefs: ["jsx"] })));
  }
  const { pages } = diffBoards(a, b);
  assert.equal(pages[0].kind, "same");
  assert.deepEqual(pages[1].changes.map(c => c.kind).sort(), ["added", "added", "modified", "removed", "removed"]);
});
