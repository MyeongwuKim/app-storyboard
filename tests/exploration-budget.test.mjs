import {storyboard} from "@app-storyboard/vite-plugin";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {tmpdir} from "node:os";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startProject, html } from "./support/project.mjs";

const cli = join(process.cwd(), "packages/cli/bin/app-storyboard.js");
async function fixture(t) {
  const app = await startProject(t, {"index.html":html,"main.tsx":`import React from 'react'
import {createRoot} from 'react-dom/client'
function App(){
 const [n,set]=React.useState(0);
 return <main><h1>{n ? "Page "+n : "Home"}</h1>{!n && <>${Array.from({length:9},(_,i)=>`<button aria-expanded={false} onClick={()=>set(${i+1})}>Option ${i+1}</button>`).join("")}</>}</main>
}
createRoot(document.getElementById("root")).render(<App/>)`},{plugins:[storyboard()]});
  const home=await mkdtemp(join(tmpdir(),"budget-test-"));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const capture = async (settings, ...args) => {
    await writeFile(join(app.project,"app-storyboard.config.json"),JSON.stringify({
      isolatedExploration:true,readiness:{stableForMs:80,maxWaitMs:1500},...settings
    }));
    const dir=(await promisify(execFile)(process.execPath,[cli,"capture","--server-url",app.url,...args],
      {cwd:app.project,env:{...process.env,APP_STORYBOARD_SESSION_DIR:home}})).stdout.trim();
    return {dir,...JSON.parse(await readFile(join(dir,"result.json")))};
  };
  return capture;
}

test("default isolated exploration lends unused capacity to the seventh and later actions",async t=>{
 const capture=await fixture(t);
 const run=await capture({});
 assert.equal(run.transitions.length,9);
 assert.equal(run.exploration.mode,"fast");
 assert.equal(run.exploration.stopReason,"exhausted");
 assert.equal(run.exploration.pendingActions,0);
});

test("full capture keeps overflow paths and resumes only unfinished work",async t=>{
 const capture=await fixture(t);
 const settings={explorationMode:"full",maxDataActionsPerFrame:2,maxNodes:4};
 const first=await capture(settings);
 assert.equal(first.exploration.stopReason,"nodes");
 assert.equal(first.exploration.pendingActions,6);
 assert.equal(first.exploration.events.filter(x=>x.status==="deferred"&&x.traversal).length,6);
 const run=await capture({...settings,maxNodes:12},"--resume",first.dir);
 assert.equal(run.exploration.mode,"full");
 assert.equal(run.exploration.stopReason,"exhausted");
 assert.equal(run.transitions.length,9);
 assert.equal(run.captureMetrics.stages.visit.count,6);
 assert.equal(run.exploration.pendingActions,0);
 assert.equal(run.exploration.events.filter(x=>x.status==="verified").length,9);
});

test("the full time slice preserves its queue, and a fresh slice drains it",async t=>{
 const capture=await fixture(t);
 const settings={readiness:{stableForMs:450,maxWaitMs:2500}};
 const first=await capture({...settings,maxDurationMs:2900},"--exploration-mode","full");
 assert.equal(first.exploration.stopReason,"time");
 assert.ok(first.exploration.pendingActions>0);
 const done=await capture(settings,"--exploration-mode","full","--resume",first.dir);
 assert.equal(done.exploration.stopReason,"exhausted");
 assert.equal(done.exploration.pendingActions,0);
 assert.equal(done.transitions.length,9);
 assert.equal(done.captureMetrics.stages.visit.count,first.exploration.pendingActions);
});

test("an explicit zero remains a guard, not free capacity",async t=>{
 const capture=await fixture(t);
 const run=await capture({explorationMode:"full",maxDataActionsPerFrame:0});
 assert.equal(run.transitions.length,0);
 assert.equal(run.exploration.stopReason,"limits");
 assert.equal(run.exploration.pendingActions,0);
});

import {analyzeProject} from "./support/project.mjs";

test("an expanded controlled navigation replaces inert content only after a verified trigger",async t=>{
 const app=await startProject(t,{"index.html":html,
 "app-storyboard.config.json":JSON.stringify({isolatedExploration:true,readiness:{stableForMs:100,maxWaitMs:1400}}),
 "main.tsx":`import React from 'react'
import {createRoot} from 'react-dom/client'
function App(){
 const [open,setOpen]=React.useState(false);
 return <><main inert={open}><h1>Landing</h1></main><footer>
 <button aria-controls="menu" aria-expanded={open} onClick={()=>setOpen(!open)}>Toggle</button>
 <nav id="menu" inert={!open}><button onClick={()=>setOpen(false)}>Return</button></nav>
 </footer></>
}
createRoot(document.getElementById("root")).render(<App/>)`},{plugins:[storyboard()]});
 const {manifest:r}=await analyzeProject(app);
 assert.ok(r.transitions.some(x=>x.label==="Toggle"));
 assert.ok(r.transitions.some(x=>x.label==="Return"));
});

test("a widget can open a registered hash screen, but not an unregistered location",async t=>{
 const app=await startProject(t,{"index.html":html,
 "app-storyboard.config.json":JSON.stringify({isolatedExploration:true,readiness:{stableForMs:100,maxWaitMs:1300}}),
 "main.tsx":`import React from 'react'
import {createRoot} from 'react-dom/client'
import {HashRouter,Routes,Route} from 'react-router'
function Home(){
 const open=(path)=>{window.location.hash=path};
 return <main><h1>Home</h1><button aria-haspopup="dialog" onClick={()=>open("/detail")}>Details</button>
 <button aria-haspopup="dialog" onClick={()=>open("/missing")}>Bad</button></main>
}
createRoot(document.getElementById('root')).render(<HashRouter><Routes>
 <Route path="/" element={<Home/>}/><Route path="/detail" element={<main><h1>Details here</h1></main>}/>
 <Route path="*" element={<main><h1>Unknown</h1></main>}/>
 </Routes></HashRouter>)`},{plugins:[storyboard()]});
 const {manifest:r}=await analyzeProject(app);
 assert.deepEqual(r.transitions.map(x=>x.label),["Details"]);
 assert.equal(r.transitions[0].dataEvent,"route");
});

test("an active controlled navigation can continue to a registered destination",async t=>{
 const app=await startProject(t,{"index.html":html,
 "app-storyboard.config.json":JSON.stringify({isolatedExploration:true,readiness:{stableForMs:100,maxWaitMs:1300}}),
 "main.tsx":`import React from 'react'
import {createRoot} from 'react-dom/client'
import {HashRouter,Routes,Route} from 'react-router'
function Home(){
 const [show,set]=React.useState(false);
 return <><main inert={show}><h1>Index</h1></main>
 <button aria-expanded={show} aria-controls="nav" onClick={()=>set(!show)}>Options</button>
 <nav id="nav" inert={!show}><button onClick={()=>{window.location.hash="/detail"}}>Details</button>
 <button onClick={()=>{window.location.hash="/detail"}}>Delete</button></nav></>
}
createRoot(document.getElementById('root')).render(<HashRouter><Routes>
 <Route path="/" element={<Home/>}/><Route path="/detail" element={<main><h1>Details here</h1></main>}/>
 </Routes></HashRouter>)`},{plugins:[storyboard()]});
 const {manifest:r}=await analyzeProject(app);
 assert.ok(r.transitions.some(x=>x.label==="Details"));
 assert.ok(!r.transitions.some(x=>x.label==="Delete"));
});

test("a parent React handler prevents probing a plain button in a controlled panel",async t=>{
 const app=await startProject(t,{"index.html":html,
 "app-storyboard.config.json":JSON.stringify({isolatedExploration:true}),
 "main.tsx":`import React from 'react'
import {createRoot} from 'react-dom/client'
function App(){
 const [n,set]=React.useState(0);
 return <main><h1>{n?"Changed":"Start"}</h1>
 <button aria-expanded="true" aria-controls="nav">Options</button>
 <nav id="nav" onPointerDown={()=>set(2)}><button onClick={()=>set(1)}>Blocked</button></nav>
 <button aria-expanded="true" aria-controls="accessible">More</button>
 <div role="navigation" aria-label="Panel" id="accessible" onClick={()=>set(2)}><button onClick={()=>set(1)}>Also blocked</button></div></main>
}
createRoot(document.getElementById('root')).render(<App/>)`},{plugins:[storyboard()]});
 const {manifest:r}=await analyzeProject(app);
 const row=r.exploration.events.find(e=>e.name==="Blocked");
 assert.equal(row.status,"blocked");
 assert.equal(row.cause,"safety");
 assert.equal(r.exploration.events.find(e=>e.name==="Also blocked").cause,"safety");
});
