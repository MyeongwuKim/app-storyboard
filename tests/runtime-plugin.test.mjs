import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";
import { storyboard } from "@app-storyboard/vite-plugin";
import { encodeSourceId, sourceAttribute, sourceFingerprint } from "@app-storyboard/core/source-id";
import { html, startProject } from "./support/project.mjs";

const source = `import React from "react";
import {createRoot} from "react-dom/client";
function handle(value){document.title=value; return 41}
function Relay({onChoose}) {
  return <button onClick={()=>onChoose('private-value')}>Relay</button>;
}
function Nested({onSlotSelect}) {
  return <button onClick={()=>onSlotSelect("selected")}>Nested</button>;
}
function Test(){
  function open(next){document.title=next; return 42}
  return <main>
    <Relay onChoose={handle}/>
    <Nested onSlotSelect={open}/>
    <button onClick={e=>{e.stopPropagation(); document.title="Block"}}>Block</button>
    <button onClick={()=>document.title="Other"}>Other</button>
  </main>
}
createRoot(document.getElementById("root")).render(<Test/>);`;
const token = fragment => encodeSourceId("main.tsx", source.indexOf(fragment), sourceFingerprint(source));

test("runtime is explicit, preserves original JSX IDs and skips SSR and dependencies", () => {
  const root = process.cwd();
  for (const runtime of [undefined, false, true]) {
    const plugin = storyboard(root, {runtime});
    plugin.configResolved({root});
    assert.equal(plugin.apply, "serve");
    assert.equal(plugin.transform(source,join(root,"main.tsx"),{ssr:true}),undefined);
    assert.equal(plugin.transform(source,join(root,"node_modules/pkg/main.tsx")),undefined);
    const {code}=plugin.transform(source,join(root,"main.tsx"));
    assert.ok(code.includes(token("<button")));
    assert.equal(code.includes(token("function open")),runtime===true);
    assert.equal(code.includes("virtual:app-storyboard-runtime"),runtime===true);
  }
});

test("production output contains no runtime or source marks even with runtime enabled", async t => {
  const project=await mkdtemp(join(process.cwd(),".runtime-project-"));
  t.after(()=>rm(project,{recursive:true,force:true}));
  await writeFile(join(project,"main.tsx"),source);
  await writeFile(join(project,"index.html"),html);
  const result=await build({root:project,configFile:false,logLevel:"silent",plugins:[storyboard(undefined,{runtime:true})],
    build:{write:false,minify:false}});
  const code=result.output.map(o=>o.code??o.source).join("");
  assert.match(code,/private-value/);
  assert.doesNotMatch(code,/__sbRuntime|virtual:app-storyboard-runtime|data-app-storyboard-source/);
});

test("only trusted matching click execution exposes entry and a source-only direct callee", async t => {
  const {url}=await startProject(t,{"index.html":html,"main.tsx":source},{plugins:[storyboard(undefined,{runtime:true})]});
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.route("**/*",r=>new URL(r.request().url()).origin===new URL(url).origin?r.continue():r.abort());
  await page.goto(url);
  const button=name=>page.getByRole("button",{name});
  await button("Relay").waitFor({timeout:5000});
  const arm=name=>button(name).evaluate((el,attr)=>window.__sbRuntime.arm(el.getAttribute(attr)),sourceAttribute);
  const read=()=>page.evaluate(()=>window.__sbRuntime.read());
  await arm("Relay");
  await button("Relay").evaluate(el=>el.click());
  assert.deepEqual(await read(),{entered:false});
  await arm("Relay");
  await button("Other").click();
  assert.deepEqual(await read(),{entered:false});
  await arm("Relay");
  await button("Relay").click();
  assert.equal(await page.title(),"private-value");
  assert.deepEqual(await read(),{entered:true,callee:token("function handle")});
  await arm("Nested");
  await button("Nested").click();
  assert.equal(await page.title(),"selected");
  assert.deepEqual(await read(),{entered:true,callee:token("function open")});
  await arm("Block");
  await button("Block").click();
  assert.equal(await page.title(),"Block");
  assert.deepEqual(await read(),{entered:true});
});

test("runtime callsites preserve compact return and JSX attribute syntax",()=>{
  const plugin=storyboard(process.cwd(),{runtime:true});
  plugin.configResolved({root:process.cwd()});
  const {code}=plugin.transform("function f(){return<Tile icon=<Icon/>/>}",join(process.cwd(),"compact.tsx"));
  assert.match(code,/return\(__sbClick\.site/);
  assert.match(code,/icon=\{__sbClick\.site/);
});
