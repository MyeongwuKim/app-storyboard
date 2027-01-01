import { test } from "node:test";
import assert from "node:assert/strict";
import { score, compare } from "../packages/cli/dist/benchmark-score.js";

test("a wrong destination misses the required outcome and adds a false one; unrelated branches remain outside the sample", () => {
  const r = score(
    [
      ["home", "open", "profile"],
      ["home", "open", "profile"],
      ["home", "open", "wrong"],
      ["menu", "tab", "other"],
    ],
    {
      expected: [
        ["home", "open", "profile"],
        ["home", "open", "popup"],
      ],
      scope: [["home", "open"]],
    },
  );
  assert.deepEqual([r.tp, r.fp, r.fn, r.outside], [1, 2, 1, 1]);
  assert.equal(r.f1, 0.4);
  assert.equal(score([], { expected: [] }).precision, null);
  assert.throws(() => score([], { expected: [["x"]], scope: [["y"]] }));
});

test("a better pixel result cannot hide a lost action or a missing measurement", () => {
  const before = { key: "same", losses: { pixel: 0.1, action: 0, geometry: 0 } };
  const after = { key: "same", losses: { pixel: 0.05, action: 1 } };
  assert.equal(compare(before, after).status, "regression");
  assert.equal(compare(before, { ...after, key: "other" }).status, "incomparable");
  assert.equal(compare(before, after).changes[2].status, "unverified");
});

test("a desktop fallback is not positive evidence for a mobile app", async () => {
  const { facts } = await import("../packages/cli/dist/benchmark-score.js");
  const result = facts({
    project: { width: 1440, height: 900 },
    screens: [],
    states: [],
    components: [],
    elements: [],
    transitions: [],
    actions: [],
    routes: [],
  });
  assert.deepEqual(result.rows.viewport, [["1440", "900"]]);
  assert.deepEqual(result.rows.device, []);
});

test("compare blocks conflicting source hashes even if the declared commit matches", () => {
  const run = { key: "same", losses: { a: 0 }, sourceHashes: { "src/App.tsx": "1" } };
  assert.equal(compare(run, { ...run, sourceHashes: { "src/App.tsx": "2" } }).status, "incomparable");
});

test("restored elements have no previous style measurement", () => {
  const before = { key: "x", losses: { missing: 1 } };
  const after = { key: "x", losses: { missing: 0, "probe/brand/font-size": 1 } };
  const result = compare(before, after);
  assert.equal(result.changes[1].status, "unverified");
  assert.equal(result.changes[0].status, "improved");
});

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

test("offline CLI compares saved evidence and rejects mixed inputs, unsafe references and clobbering", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "bench-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = (name) => join(cwd, name);
  const cli = join(process.cwd(), "packages/cli/bin/app-storyboard.js");
  const run = (...args) =>
    execFileSync(process.execPath, [cli, "benchmark", ...args], {
      cwd,
      stdio: "pipe",
      env: { ...process.env, APP_STORYBOARD_MAX_AI_CALLS: "0" },
    });
  const hash = createHash("sha256").update("sample").digest("hex");
  const ref = { sourceRefs: ["src"] };
  const board = {
    schemaVersion: "1.0",
    project: { id: "p", name: "<img onerror=bad>", stack: ["React"], width: 390, height: 844, notes: "test" },
    metadata: {
      mode: "test",
      model: "fixture",
      revision: "local",
      contractHash: hash,
      started: "test",
      finished: "test",
      units: [{ id: "unit", files: ["App.jsx"], dependsOn: [], key: hash }],
      sourceHashes: { "App.jsx": hash },
      componentHashes: { app: hash },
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
    routes: [{ ...ref, id: "r", path: "/", componentRef: "app" }],
    components: [{ ...ref, id: "app", name: "App" }],
    screens: [
      {
        ...ref,
        id: "home",
        routeRef: "r",
        componentRef: "app",
        name: "Home",
        states: ["start"],
        defaultStateRef: "start",
        status: "sample",
      },
    ],
    states: [{ ...ref, id: "start", name: "Start", screenRef: "home", rootRef: "root", status: "sample" }],
    elements: [{ ...ref, id: "root", tag: "main", text: "example" }],
    layouts: [],
    styles: [],
    assets: [],
    samples: [],
    dependencies: [],
    actions: [],
    transitions: [],
  };
  const save = (name, x) => writeFileSync(file(name), JSON.stringify(x));
  writeFileSync(file("App.jsx"), "sample");
  save("board.json", board);
  save("truth.json", {
    sourceCommit: "local",
    conditions: "demo",
    sourceRefs: ["App.jsx:1"],
    samples: { screens: { expected: [["/"]] } },
  });
  const check = (folder, ...more) =>
    run("--board", "board.json", "--project", ".", "--truth", "truth.json", "--output", folder, "--gate", ...more);
  check("before");
  assert.equal(JSON.parse(run("--show", "before/report.json")).summary.sourceChecked, true);
  assert.doesNotMatch(readFileSync(file("before/index.html"), "utf8"), /<img onerror/);
  assert.throws(() => check("before"), /EEXIST/);
  save("cases.json", [{ id: "a", reference: "before/board.html" }]);
  assert.throws(() => check("unsafe", "--cases", "cases.json"), /trusted-html/);
  save("cases.json", [{ id: "a", reference: "../private.png" }]);
  assert.throws(() => check("outside", "--cases", "cases.json"), /inside benchmark/);
  board.routes[0].path = "/wrong";
  save("board.json", board);
  assert.throws(() => check("after", "--baseline", "before/report.json"));
  assert.equal(JSON.parse(run("--show", "after/report.json")).comparison.status, "regression");
  writeFileSync(file("App.jsx"), "other");
  assert.throws(() => check("mixed", "--baseline", "before/report.json"));
  assert.equal(JSON.parse(run("--show", "mixed/report.json")).comparison.status, "incomparable");
});
