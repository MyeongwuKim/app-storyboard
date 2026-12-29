import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveFrontend } from "../packages/cli/dist/frontend.js";
import { sourceCommand } from "../packages/cli/dist/source-command.js";

test("source discovers an unlisted React app and renders by default without executing its Vite config", async t => {
  const root = await mkdtemp(resolve(".app-storyboard/unlisted-"));
  t.after(() => rm(root, { recursive:true, force:true }));
  const web = resolve(root,"services/ui");
  await mkdir(web,{ recursive:true });
  await writeFile(resolve(web,"package.json"), JSON.stringify({ dependencies:{ react:"*", vite:"*" }}));
  await writeFile(resolve(web,"vite.config.js"),'throw Error("must not run")');
  await writeFile(resolve(web,"index.html"),'<script type="module" src="/main.tsx"></script>');
  await writeFile(resolve(web,"main.tsx"),`import React from "react";
import {Routes,Route} from "react-router-dom";
import { Board } from "./Board";
export default function App(){return <Routes><Route path="/board" element={<Board/>}/></Routes>}`);
  await writeFile(resolve(web,"Board.tsx"),"export function Board(){return <main><h1>My messages</h1><button>New message</button></main>}");
  assert.equal((await resolveFrontend(root)).directory,web);
  await sourceCommand(["--project",root,"--no-view","--no-ai"],root);
  const out = resolve(root,".app-storyboard");
  const dir = (await readdir(out)).find(f=>f.startsWith("source-"));
  const board=JSON.parse(await readFile(resolve(out,dir,"result.json"),"utf8"));
  assert.ok(board.images.some(i=>i.page==="/board" && i.file && i.status),JSON.stringify(board.images));
});
