import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {storyboard} from "@app-storyboard/vite-plugin";
import {captureStoryboard} from "@app-storyboard/core/capture";
import {resolveCaptureOptions,resolveProjectSettings} from "../packages/cli/dist/config.js";
import {startProject,html} from "./support/project.mjs";

test("selection executes only the requested click and rejects changed source states",async t=>{
  const app=await startProject(t,{"index.html":html,"main.tsx":`import React from 'react'
import {createRoot} from 'react-dom/client'
function App(){
 const [n,set]=React.useState(0)
 return <main><h1>{n ? "Details" : "Home"}</h1>
 {n===0 ? <><button onClick={()=>set(1)}>One</button><button onClick={()=>set(2)}>Two</button></> :
 <button onClick={()=>set(0)}>Close</button>}</main>
}
createRoot(document.getElementById("root")).render(<App/>)`},{plugins:[storyboard()]});
  const project=await resolveProjectSettings({},app.project);
  project.settings.isolatedExploration=true;
  const options=resolveCaptureOptions({},app.project,project,app.url);
  async function run(selection){
    const {directory}=await captureStoryboard({...options,selection});
    return JSON.parse(await readFile(join(directory,"result.json")));
  }
  const all=await run();
  const event=all.exploration.events.find(e=>e.name==="Two");
  assert.equal(event.status,"verified");
  const start=all.screens[0].instances[0].states[0];
  const step={url:start.url,identity:start.fingerprint,id:event.elementId,name:event.name};
  const targeted=await run({steps:[step]});
  assert.deepEqual(targeted.transitions.map(t=>t.elementId),[event.elementId]);
  assert.equal((await run({steps:[{...step,identity:"stale"}]})).transitions.length,0);
});

test("connected viewer verifies a pending click, rejects stale tabs and keeps the original capture",async t=>{
  const {writeFile,mkdtemp,rm}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os");
  const {serveStoryboard}=await import("@app-storyboard/viewer/server");
  const {additionalAnalysis}=await import("../packages/cli/dist/additional-analysis.js");
  const {captureExplorer}=await import("../packages/cli/dist/explorer-checkpoint.js");
  const app=await startProject(t,{"index.html":html,"main.tsx":`import React from 'react'
import {createRoot} from 'react-dom/client'
function App(){
 const [open,set]=React.useState(false)
 return <main><h1>{open?"Result":"Home"}</h1>
 {open?<button onClick={()=>set(false)}>Back</button>:<button onClick={()=>set(true)}>Open</button>}</main>
}
createRoot(document.getElementById("root")).render(<App/>)`},{plugins:[storyboard()]});
  const previous=process.env.APP_STORYBOARD_SESSION_DIR;
  const dir=await mkdtemp(join(tmpdir(),"selection-test-"));
  process.env.APP_STORYBOARD_SESSION_DIR=dir;
  t.after(async()=>{if(previous)process.env.APP_STORYBOARD_SESSION_DIR=previous;else delete process.env.APP_STORYBOARD_SESSION_DIR;await rm(dir,{recursive:true,force:true})});
  const project=await resolveProjectSettings({},app.project);
  project.settings.isolatedExploration=true;
  const options=resolveCaptureOptions({},app.project,project,app.url);
  const base=await captureExplorer({...options, limits:{...options.limits,maxNodes:1}},project.configPath,false);
  const file=join(base.directory,"result.json");
  const before=await readFile(file,"utf8");
  const run=JSON.parse(before);
  const id=run.exploration.events.find(e=>e.name==="Open").id;
  assert.equal(run.transitions.length,0);
  const service=await additionalAnalysis(base.directory,options,project.configPath);
  const {url,server}=await serveStoryboard(base.directory,undefined,service);
  t.after(()=>server.close());
  const {revision}=await (await fetch(url+"/additional")).json();
  const post=(rev,origin=url,key="action:"+id)=>fetch(url+"/additional",{method:"POST",headers:{origin,"x-storyboard-action":"select","content-type":"application/json"},body:JSON.stringify({revision:rev,key})});
  assert.equal((await post(revision,"https://invalid.example")).status,403);
  assert.equal((await (await post(revision,url,"route:https://invalid.example")).json()).id,undefined);
  const res=await (await post(revision)).json();
  assert.equal(res.id,"1",res.message);
  assert.equal((await post(revision)).status,409);
  const updated=await (await fetch(url+"/runs/1/result.json")).json();
  assert.equal(updated.transitions.length,1);
  assert.equal(updated.exploration.events.find(e=>e.id===id).status,"verified");
  assert.equal(await readFile(file,"utf8"),before);
  await writeFile(join(app.project,"main.tsx"),"// changed");
  const refused=await (await post(res.revision)).json();
  assert.equal(refused.id,undefined);
  assert.match(refused.message,/소스/);
});
