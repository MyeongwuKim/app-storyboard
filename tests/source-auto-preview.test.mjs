import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { sourcePreviewPlans, renderSourcePreviews } from "../packages/cli/dist/source-preview.js";

async function fixture(t, lines) {
  const root = await mkdtemp(resolve(".app-storyboard/preview-typed-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  await writeFile(resolve(root, "main.tsx"), lines.join("\n"));
  await writeFile(resolve(root, "index.html"), '<script type="module" src="/main.tsx"></script>');
  const components = lines.flatMap((s,i) => {
    const name = s.match(/^export function (\w+)/)?.[1];
    return name ? [{name,id:name,source:{file:"main.tsx",line:i+1,column:1},calls:[],inputs:[]}] : [];
  });
  const board = {graph:{components}, pages:[{id:"/feed",path:"/feed",roots:["Feed"],layouts:[]}],
    images:[], facts:[], notes:[], actions:[]};
  return {root, board};
}

test("a typed read hook can populate and empty a page in its original layout without running the API", async t => {
  const {root,board} = await fixture(t, [
    "import React from 'react'; import {Outlet} from 'react-router'",
    "type Row = { id: number; completed: boolean; label: string }",
    "function useItemsQuery(): {data: Row[], isLoading: boolean} { throw Error('must not call service') }",
    "export function Layout(){return <div><header>Feed</header><Outlet/></div>}",
    "export function Feed(){const {data,isLoading}=useItemsQuery(); if(isLoading)throw Error('loading'); return data.length?<main>{data.map(row=><button key={row.id}>{row.completed?'done':'open'} {row.label}</button>)}</main>:<h2>No items</h2>}",
  ]);
  board.pages[0].layouts.push("Layout");
  const before = await readFile(resolve(root, "main.tsx"),"utf8");
  const plans = sourcePreviewPlans(board,root,root).filter(c=>c.image.page==="/feed");
  assert.equal(plans.length,2);
  assert.match(plans[0].image.variant,/useItemsQuery/);
  await renderSourcePreviews(board,root,root,resolve(root,".app-storyboard"),2);
  const pages = board.images.filter(i=>i.page==="/feed");
  assert.equal(pages.length,2);
  for (const image of pages) {
    assert.ok(image.file, image.reason);
    assert.equal(image.status,"example");
  }
  assert.match(pages[1].variant,/빈/);
  assert.equal(await readFile(resolve(root, "main.tsx"),"utf8"),before);
});

test("a page reused by two routes records both attempts and missing wrappers prevent a full-page claim", async t => {
  const {root,board} = await fixture(t, [
    "import React from 'react'",
    "export function Feed(){return <article><h1>Feed</h1><button>Search</button></article>}",
  ]);
  board.pages[0].layouts.push("MissingLayout");
  board.pages.push({id:"/feed/:id",path:"/feed/:id",roots:["Feed"],layouts:[]});
  await renderSourcePreviews(board,root,root,resolve(root,".app-storyboard"),1);
  const image = board.images.find(i=>i.page==="/feed");
  assert.equal(image.status,"partial");
  assert.match(image.reason,/레이아웃/);
  assert.equal(board.images.find(i=>i.page==="/feed/:id").status,"unattempted");
});

test("typed descendant lists populate in the page but privilege and authentication branches remain untouched", async t => {
  const {root,board} = await fixture(t, [
    "import React from 'react'",
    "function useRows(): {data: {name:string, completed:boolean}[]} {throw Error('no service')}",
    "function usePermissions(): {data: {isAdmin:boolean}[]} {throw Error('real privilege branch')}",
    "export function Feed(){return <article><Rows/></article>}",
    "export function Rows(){const {data}=useRows();return <div>{data.map(r=><p>{r.completed?'done':'open'} {r.name}</p>)}</div>}",
    "export function Gate(){const {data}=usePermissions(); return <div>{data[0].isAdmin?'yes':'no'}</div>}",
  ]);
  board.graph.components[0].calls = [{name:"Rows", childId:"Rows", source:{line:4,column:40,file:"main.tsx"}}];
  board.pages.push({id:"/gate",path:"/gate",roots:["Gate"],layouts:[]});
  const plans = sourcePreviewPlans(board,root,root);
  assert.equal(plans.filter(c=>c.image.page==="/feed").length,2);
  assert.equal(plans.find(c=>c.image.page==="/gate").image.kind,"preview");
});

test("a local TypeScript prefix alias survives isolated Vite without loading project config", async t => {
  const {root,board} = await fixture(t, [
    "import React from 'react'; import {Label} from '@/shared/Label'",
    "export function Feed(){return <main><Label/></main>}",
  ]);
  await writeFile(resolve(root,"tsconfig.json"),JSON.stringify({compilerOptions:{paths:{"@/shared/*":["./views/*"]}}}));
  const {mkdir} = await import("node:fs/promises");
  await mkdir(resolve(root,"views"));
  await writeFile(resolve(root,"views/Label.tsx"),"export function Label(){return <h1>Feed title</h1>}");
  await writeFile(resolve(root,"vite.config.ts"),"throw Error('never load project config')");
  await renderSourcePreviews(board,root,root,resolve(root,".app-storyboard"),1);
  assert.ok(board.images[0].file,board.images[0].reason);
});

test("redirect guards are prerequisites, while an isolated data-router layout can still present its body",async t=>{
  const {root,board}=await fixture(t,[
    "import React from 'react'; import {Navigate,Outlet,ScrollRestoration} from 'react-router'",
    "export function Guard(){if(!globalThis.session)return <Navigate to='/signin'/>;return <Outlet/>}",
    "export function Layout(){return <div><header>News</header><ScrollRestoration/><Outlet/></div>}",
    "export function Feed(){return <main><h1>Updates</h1><button>Read later</button></main>}",
  ]);
  board.pages[0].layouts.push("Guard","Layout");
  const page=sourcePreviewPlans(board,root,root).find(c=>c.image.page==="/feed");
  assert.equal(page.layouts.length,1);
  assert.equal(page.plan.router.mode,"data");
  await renderSourcePreviews(board,root,root,resolve(root,".app-storyboard"),1);
  assert.equal(board.images[0].status,"partial");
  assert.ok(board.images[0].file);
});
