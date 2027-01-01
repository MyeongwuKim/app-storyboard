import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compareBrowser } from "../packages/cli/dist/benchmark-browser.js";

test("paired visual checks detect a missing dock, changed card, and wrong destination independently of viewer zoom", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "paired-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reference = join(dir, "original.html");
  const board = join(dir, "board.html");
  const css = "<style>body{margin:0}.card{height:60px;background:blue}nav{height:20px;background:grey}</style>";
  const content = '<div class="card"></div><button onclick="this.id=\'done\'">show</button><nav></nav>';
  await writeFile(reference, css + content);
  const wrap = (html) =>
    css +
    '<div style="transform:scale(.5)"><main style="width:320px;height:480px;background:white">' +
    html +
    "</main></div>";
  const item = {
    id: "a",
    width: 320,
    height: 480,
    viewer: { width: 640, height: 640 },
    root: "main",
    reference,
    steps: [{ source: "button", sourceExpect: "#done", board: "button", expect: "#done" }],
    elements: [
      { id: "card", board: ".card", source: ".card" },
      { id: "dock", board: "nav", source: "nav" },
    ],
  };
  await writeFile(board, wrap(content));
  const [same] = await compareBrowser(board, [item], dir);
  assert.equal(same.status, "measured", same.reason);
  assert.equal(same.metrics.pixelRatio, 0);
  assert.equal(same.metrics.geometry, 0);
  assert.equal(same.metrics.actionErrors, 0);
  await writeFile(
    board,
    wrap(
      content
        .replace("done", "other")
        .replace("<nav></nav>", "")
        .replace('class="card"', 'class="card" style="background:red;height:25px"'),
    ),
  );
  const [different] = await compareBrowser(board, [item], dir);
  assert.equal(different.status, "measured", different.reason);
  for (const key of ["geometry", "style", "missing", "actionErrors"]) assert.equal(different.metrics[key], 1, key);
  assert.ok(different.metrics.pixelRatio > 0);
  assert.equal(different.images.length, 3);
  for (const file of different.images) assert.ok((await stat(join(dir, file))).size > 0);
});

test("unavailable references are distinct from viewport changes and are never resized", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "size-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reference = join(dir, "original.html");
  const board = join(dir, "board.html");
  const blocked = join(dir, "outside.html");
  await writeFile(blocked, '<img src="https://blocked.invalid/image">');
  await writeFile(reference, "<aside>Example</aside>");
  await writeFile(board, '<main style="width:640px;height:480px"><aside>Example</aside></main>');
  const item = {
    id: "a",
    width: 320,
    height: 480,
    root: "main",
    reference,
    elements: [{ id: "n", board: "aside" }],
  };
  const [unavailable, changed] = await compareBrowser(
    board,
    [{ ...item, id: "blocked", reference: blocked }, item],
    dir,
  );
  assert.equal(unavailable.status, "unverified");
  assert.equal(changed.status, "measured", changed.reason);
  assert.equal(changed.metrics.viewport, 1);
  assert.equal(changed.images.length, 2);
  assert.ok(!("pixelRatio" in changed.metrics));
});
