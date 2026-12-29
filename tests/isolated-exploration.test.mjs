import test from "node:test";
import assert from "node:assert/strict";
import { storyboard } from "@app-storyboard/vite-plugin";
import { html, startProject, analyzeProject } from "./support/project.mjs";

test("isolated capture discovers a wrapped tab then successive UI states without supplied paths or clicks",async t=>{
  const app=await startProject(t,{"index.html":html,"app-storyboard.config.json":JSON.stringify({
    isolatedExploration:true,readiness:{stableForMs:90,maxWaitMs:1100},maxNodes:10
  }),"main.tsx":`import React from 'react';
import {createRoot} from 'react-dom/client';
import {BrowserRouter,Routes,Route,Link} from 'react-router';
function Tab({path,...rest}) {return <Link {...rest} to={path} onClick={e=>rest.onClick?.(e)}/> }
function Page(){
 const [stage,step]=React.useState(0);
 return <main><h1>Workspace</h1>{stage===0 ?
 <button aria-haspopup="dialog" onClick={()=>step(1)}>Show options</button> :
 <section role="dialog" aria-label="Options"><h2>Options</h2>
 <button aria-expanded={stage===2} onClick={()=>step(2)}>More</button>
 {stage===2&&<p>Extra choices</p>}</section>}</main>
}
createRoot(document.getElementById('root')).render(<BrowserRouter><Routes>
<Route path="/" element={<main><h1>Home</h1><nav><Tab path="/workspace">Workspace</Tab></nav></main>}/>
<Route path="/workspace" element={<Page/>}/></Routes></BrowserRouter>)`},{plugins:[storyboard()]});
  const {manifest}=await analyzeProject(app)
  const clicks=manifest.transitions.filter(t=>t.trigger==="element-click")
  assert.deepEqual(clicks.map(t=>t.label).sort(),["More","Show options","Workspace"])
  assert.deepEqual(clicks.find(t=>t.label==="More").from,clicks.find(t=>t.label==="Show options").to)
})

test("a hash router booted at a bare document keeps its document and query on navigation",async t=>{
  const {mkdtemp,writeFile,rm}=await import("node:fs/promises");
  const {createBrowserRouterAdapter}=await import("../packages/core/dist/browser-router.js");
  const dir=await mkdtemp(".app-storyboard/hash-router-");
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(dir+"/index.html",html);
  await writeFile(dir+"/main.tsx",`import {HashRouter,Routes,Route} from "react-router";
    export const view = <HashRouter><Routes><Route path="/items/:id" element={<div/>}/></Routes></HashRouter>`);
  const router=await createBrowserRouterAdapter(dir,{hash:true,paths:["/items/:id"]});
  const root=new URL("http://localhost/app/?lang=en");
  assert.equal(router.navigationTarget("/items/2",root)?.href,"http://localhost/app/?lang=en#/items/2");
  assert.equal(router.navigationTarget("//elsewhere",root),undefined);
});

test("public page capture rejects non-loopback or live-read exploration before creating a browser",async()=>{
  const {capturePage}=await import("../packages/core/dist/capture-page.js");
  const network={allowReads:[],allowGraphqlReads:[],imageOrigins:[]};
  for(const [url,settings] of [["https://example.org/",network],["http://localhost/",{...network,allowReads:[{}]}]]) {
    await assert.rejects(capturePage({},new URL(url),".",settings,{}, {},[],Infinity,{isolatedExploration:true}),/loopback/);
  }
});

test("primary tabs receive the bounded budget before unrelated controls and unsafe links",async t=>{
  const app=await startProject(t,{"index.html":html,"app-storyboard.config.json":JSON.stringify({
    isolatedExploration:true,readiness:{stableForMs:90,maxWaitMs:1200},maxNodes:5,maxDataActionsPerFrame:1
  }),"main.tsx":`import React from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter,Link,Route,Routes} from "react-router";
function Home(){
  const [open,set]=React.useState(false);
  return <main><h1>Home</h1>
    <button aria-expanded={open} onClick={()=>set(true)}>Details</button>
    <a href="/logout">Sign out</a>
    <form id="order"/><button form="order" aria-expanded="false" onClick={()=>set(true)}>Submit</button>
    <nav><Link to="/" aria-current="page">Home</Link><Link to="/new">New</Link>
      <Link aria-disabled="true" to="/no">Disabled</Link></nav></main>
}
createRoot(document.getElementById("root")).render(<BrowserRouter><Routes>
  <Route path="/" element={<Home/>}/><Route path="/new" element={<main><h1>New</h1></main>}/>
</Routes></BrowserRouter>)`},{plugins:[storyboard()]});
  const {manifest}=await analyzeProject(app);
  assert.deepEqual(manifest.transitions.map(t=>t.label),["New"]);
  assert.ok(!manifest.exploration.events.some(e=>["Sign out","Submit","Disabled"].includes(e.name)&&e.traversal));
});

test("bare and hash root share a ready state after a round trip without removing the return click",async t=>{
  const app=await startProject(t,{"index.html":html,"app-storyboard.config.json":JSON.stringify({
    isolatedExploration:true,readiness:{stableForMs:90,maxWaitMs:1400},maxNodes:6
  }),"main.tsx":`import React from "react";
import {createRoot} from "react-dom/client";
import {HashRouter,Link,Route,Routes} from "react-router";
createRoot(document.getElementById("root")).render(<HashRouter><Routes>
  <Route path="/" element={<main><h1>Office</h1><Link to="/desk">Desk</Link></main>}/>
  <Route path="/desk" element={<main><h1>Desk</h1><Link to="/">Office</Link></main>}/>
</Routes></HashRouter>)`},{plugins:[storyboard()]});
  const {manifest}=await analyzeProject(app);
  assert.equal(manifest.screens.length,2);
  const [out,back]=manifest.transitions;
  assert.equal(manifest.transitions.length,2);
  assert.deepEqual(back.to,out.from);
});
