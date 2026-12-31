import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { sourcePreviewPlans, renderSourcePreviews } from "../packages/cli/dist/source-preview.js";

async function fixture(t, code) {
  const root = await mkdtemp(resolve(".app-storyboard/preview-sample-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(resolve(root, "main.tsx"), code);
  await writeFile(resolve(root, "index.html"), '<script type="module" src="/main.tsx"></script>');
  await writeFile(resolve(root, "site.css"), "article { color: purple; }");
  const source = { file: "main.tsx", line: 2, column: 1 };
  const board = { graph: { components: [{ id: "list", name: "List", source, calls: [], inputs: [] }] },
    pages: [{ id: "/", path: "/", roots: ["list"], layouts: [] }], facts: [], images: [], notes: [] };
  return { root, board };
}

test("original list preview uses two typed alternatives and a separate empty input", async t => {
  const { root, board } = await fixture(t, `import React from 'react'; import './site.css'
export function List({rows, onPick}: {rows: ({kind:"photo", label:string}|{kind:"count", count:number})[], onPick:()=>void}) {
  return rows.length ? <main>{rows.map(r=><article>{r.kind==="photo" ? r.label : r.count}</article>)}</main> : <p>No items</p>
}`);
  const [full, empty] = sourcePreviewPlans(board, root, root);
  const { rows } = JSON.parse(full.plan.propsJson);
  assert.deepEqual(rows.map(r => r.kind), ["photo", "count"]);
  assert.equal(typeof rows[0].label, "string");
  assert.equal(typeof rows[1].count, "number");
  assert.deepEqual(JSON.parse(empty.plan.propsJson).rows, []);
  assert.deepEqual(full.plan.callbacks, ["onPick"]);
  assert.deepEqual(full.plan.styles, ["site.css"]);
  await renderSourcePreviews(board, root, root, resolve(root, ".app-storyboard"), 2);
  assert.equal(board.images.length, 2);
  for (const image of board.images) {
    assert.equal(image.kind, "example");
    assert.ok(image.file, image.reason);
    const png = await readFile(resolve(root, ".app-storyboard", image.file));
    assert.equal(png.readUInt32BE(16), 390);
  }
});

test("unresolved objects are not invented and blocked reads cannot establish a preview", async t => {
  const { root, board } = await fixture(t, `import React from 'react'
export function List({rows}: {rows: unknown[]}) { return <p>{rows.length}</p> }`);
  assert.equal(sourcePreviewPlans(board, root, root).length, 0);
  await writeFile(resolve(root, "main.tsx"), `import React from 'react'
export function List() { React.useEffect(()=>{fetch("/api/items").catch(()=>{})}, []); return <main>Placeholder</main> }`);
  await renderSourcePreviews(board, root, root, resolve(root, ".app-storyboard"), 1);
  assert.equal(board.images.at(-1)?.file, undefined);
  assert.match(board.images.at(-1)?.reason ?? "", /요청/);
});

test("the JSX parent wraps repeated samples with the original layout and declared variants", async t => {
  const text = `import React from 'react'
export function List() { return <Grid className="grid grid-cols-2">{rows.map(r=><Item row={r} mode="card"/>)}</Grid> }
export function Grid({children, className}: {children: React.ReactNode, className:string}) {return <section className={className}>{children}</section>}
export function Item({row, mode}: {row:{name:string},mode?:"card"|"detail"}) {return <p>{row.name}</p>}`;
  const { board, root } = await fixture(t, text);
  const page = board.graph.components[0];
  for (const [n,name] of ["Grid","Item"].entries()) {
    const source = {file:"main.tsx",line:n+3,column:1};
    board.graph.components.push({id:name,name,source,calls:[],inputs:[]});
    page.calls.push({name,childId:name,source:{...source,line:2,column:text.split("\n")[1].indexOf("<"+name)+1}});
  }
  const [candidate] = sourcePreviewPlans(board, root, root);
  assert.equal(candidate.image.title, "Item");
  assert.equal(candidate.plan.providers[0].exportName, "Grid");
  assert.equal(JSON.parse(candidate.plan.providers[0].propsJson).className, "grid grid-cols-2");
  assert.equal(JSON.parse(candidate.plan.propsJson).mode, "card");
  assert.notEqual(JSON.parse(candidate.plan.propsJson).row.name, JSON.parse(candidate.second).row.name);
});

test("additional row variants use a separate sample instead of a long synthetic list", async t => {
  const { board, root } = await fixture(t, `import React from 'react'
export function List({rows}:{rows: ({kind:"photo"}|{kind:"video"}|{kind:"note"})[]}) {
  return <main>{rows.map(item=><span>{item.kind}</span>)}</main>
}`);
  const lists = sourcePreviewPlans(board, root, root).map(c=>JSON.parse(c.plan.propsJson).rows);
  assert.ok(lists.every(list=>list.length<=2));
  assert.deepEqual(lists.flat().map(item=>item.kind), ["photo", "video", "note"]);
  assert.ok(lists.some(list=>!list.length));
});
