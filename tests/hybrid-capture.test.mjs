import test from "node:test";
import assert from "node:assert/strict";
import {storyboard} from "@app-storyboard/vite-plugin";
import {startProject,analyzeProject,html} from "./support/project.mjs";

const source=`import React,{useState} from "react";
import {createRoot} from "react-dom/client";
function Item({onOpen,i}){return <button aria-expanded={false} onClick={()=>onOpen(i)}>Open {i}</button>}
function App(){
 const [active,setActive]=useState(0);
 function show(i){setActive(i)}
 return <main><h1>{active?"Panel "+active:"Home"}</h1>
 {[1,2].map(i=><Item key={i} i={i} onOpen={show}/>)}
 </main>
}
createRoot(document.getElementById("root")).render(<App/>);`;
const fixture=(t,runtime,extra={},files={})=>startProject(t,{
 "index.html":html,"main.tsx":source,
 "app-storyboard.config.json":JSON.stringify({isolatedExploration:true,hybrid:true,maxNodes:3,
 readiness:{stableForMs:100,maxWaitMs:2300},...extra}),...files
},{plugins:[storyboard(undefined,{runtime})]});

test("automatic hybrid click evidence separates repeated owners without E2E or recordings",async t=>{
 const {manifest:r}=await analyzeProject(await fixture(t,true));
 const rows=r.exploration.events.filter(x=>x.status==="verified"&&x.traversal?.depth===0);
 assert.equal(rows.length,2);
 assert.equal(new Set(rows.map(x=>x.runtime.owner)).size,2);
 for(const row of rows){
  assert.equal(row.runtime.entered,true);
  assert.equal(row.runtime.callee?.line,6);
  assert.ok(row.runtime.owner>=0);
  assert.ok(r.transitions.some(t=>t.elementId===row.elementId));
 }
 assert.equal(r.goalGraph.hints.recorded,0);
 assert.equal(r.goalGraph.hints.files,0);
});

test("source-only server keeps working without fabricating runtime evidence",async t=>{
 const {manifest:r}=await analyzeProject(await fixture(t,false));
 assert.ok(r.transitions.length>0);
 assert.ok(r.goalGraph);
 assert.ok(r.exploration.events.every(x=>!x.runtime?.entered));
});

test("optional test and recording hints prefer an existing safe control and never add routes",async t=>{
 const {manifest:r}=await analyzeProject(await fixture(t,true,{maxNodes:2,recordings:"actions.json"},{
 "actions.json":JSON.stringify({actions:[{role:"button",name:"Open 2",route:"/"},{role:"button",name:"Ghost",route:"/ghost"}]}),
 "tests/nav.spec.ts":`test('panel',async({page})=>{await page.goto('/');await page.getByRole('button',{name:"Open 2"}).click()})`
 }));
 assert.equal(r.transitions[0]?.label,"Open 2");
 assert.ok(r.goalGraph.hints.recorded>0 && r.goalGraph.hints.actions>0);
 assert.ok(!JSON.stringify(r.goalGraph).includes("Ghost"));
 assert.ok(!r.screens.some(s=>s.instances.some(i=>i.url.includes("ghost"))));
});
