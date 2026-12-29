import test from "node:test";
import assert from "node:assert/strict";
import { storyboard } from "@app-storyboard/vite-plugin";
import { html,startProject,analyzeProject } from "./support/project.mjs";

async function graphApp(t, isolatedExploration=true){
  return startProject(t,{"index.html":html,"app-storyboard.config.json":JSON.stringify({
    isolatedExploration,readiness:{stableForMs:100,maxWaitMs:1400},maxNodes:12,maxStateDepth:4,maxDataDepth:4
  }),"main.tsx":`import React from 'react';
import {createRoot} from 'react-dom/client';
function App(){
 const [page,set]=React.useState("Start");
 return <main><h1>{page}</h1>{page==="Start"?<button aria-expanded="false" onClick={()=>set("Menu")}>Enter</button>:
 page==="Menu"?<><button aria-expanded="false" onClick={()=>set("Edit")}>Edit</button>
 <button aria-expanded="false" onClick={()=>set("List")}>List</button></>:
 <button aria-expanded="true" onClick={()=>set("Menu")}>Close</button>}</main>
}
createRoot(document.getElementById('root')).render(<App/>)`},{plugins:[storyboard()]});
}

test("a live branch consumes one verified prefix only once, siblings replay and cycles terminate",async t=>{
 const {manifest:r}=await analyzeProject(await graphApp(t));
 const m=r.captureMetrics.stages;
 assert.equal(r.transitions.length,5);
 assert.equal(r.exploration.usedNodes,4);
 assert.equal(new Set(r.transitions.map(e=>JSON.stringify([e.from,e.elementId]))).size,5);
 assert.equal(m.prefixClicks?.count??0,1);
 assert.equal(m.context.count,2);
 assert.equal(m.savedPrefixClicks.count,5);
 assert.equal(m.liveContinuations.count,4);
 assert.equal(m.contextClose.count,m.context.count);
});

test("an isolated follow-up with an unregistered read is a data failure, not a verified edge",async t=>{
 const app=await startProject(t,{"index.html":html,"app-storyboard.config.json":JSON.stringify({
    isolatedExploration:true,readiness:{stableForMs:80,maxWaitMs:800}
  }),"main.tsx":`import React from "react";
import {createRoot} from "react-dom/client";
function App(){
 const [show,set]=React.useState(false);
 React.useEffect(()=>{if(show) fetch('/api/missing').catch(()=>{})},[show]);
 return <main><h1>{show?"Loading":"Start"}</h1><button aria-expanded={show} onClick={()=>set(true)}>Open</button></main>
}
createRoot(document.getElementById("root")).render(<App/>)`},{plugins:[storyboard()]});
 const {manifest:r}=await analyzeProject(app);
 assert.equal(r.transitions.length,0);
 const event=r.exploration.events.find(e=>e.name==="Open");
 assert.equal(event.status,"failed");
 assert.equal(event.failureStage,"data");
});

test("a second link to the same page cannot consume the last slot before a new state",async t=>{
 const app=await startProject(t,{"index.html":html,"app-storyboard.config.json":JSON.stringify({
    isolatedExploration:true,readiness:{stableForMs:90,maxWaitMs:1400},maxDataActionsPerFrame:2,maxStateDepth:1
  }),"main.tsx":`import React from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter,Routes,Route,Link} from "react-router";
function Home(){
 const [show,set]=React.useState(false);
 return <main><h1>{show?"Options":"Start"}</h1>{!show&&<>
 <Link to="/about">About</Link><Link to="/about">About again</Link>
 <button aria-expanded={show} onClick={()=>set(true)}>Open</button></>}</main>
}
createRoot(document.getElementById("root")).render(<BrowserRouter><Routes><Route path="/" element={<Home/>}/>
<Route path="/about" element={<main><h1>About</h1></main>}/></Routes></BrowserRouter>)`},{plugins:[storyboard()]});
 const {manifest:r}=await analyzeProject(app);
 assert.deepEqual(r.transitions.map(e=>e.label).sort(),["About","Open"]);
 assert.ok(r.exploration.events.some(e=>e.name==="About again"&&e.cause==="budget"));
});

test("a parked state with unchanged markup cannot silently switch role or history",async t=>{
 const {chromium}=await import("playwright");
 const {captureTrail}=await import("../packages/core/dist/capture-page.js");
 const {networkSettingsSchema}=await import("@app-storyboard/core/result");
 const app=await graphApp(t);
 const browser=await chromium.launch();
 t.after(()=>browser.close());
 for(const change of ["session","local","cookie","history"]){
   const trail=captureTrail(browser,new URL(app.url),app.project,networkSettingsSchema.parse({}),
     {width:600,height:800},{screens:[],stableForMs:80,maxWaitMs:1600},[],Date.now()+8000,
     {isolatedExploration:true});
   const first=await trail.next();
   assert.equal(first.done,false);
   const frame=first.value;
   const control=frame.elements.find(e=>e.name==="Enter");
   await browser.contexts()[0].pages()[0].evaluate(kind=>{
     if(kind==="session") sessionStorage.setItem("test-role","new");
     if(kind==="local") localStorage.setItem("test-role","new");
     if(kind==="cookie") document.cookie="testRole=new";
     if(kind==="history") history.replaceState({view:"changed"},"");
   },change);
   const replay=await trail.next({id:control.id,token:control.token,branch:control.branch,
     before:frame.fingerprint,beforeUrl:frame.url.href,probe:"widget",dataAction:"state"});
   assert.equal(replay.done,true,change);
   assert.equal(replay.value,frame);
   assert.equal(browser.contexts().length,0);
 }
});

test("small batches fairly cover unfunded roots before taking siblings",async()=>{
 const {explorationGraph}=await import("../packages/core/dist/exploration-graph.js");
 const g=explorationGraph({count(){}});
 const executed=[];
 for(const root of ["a","b","c"])for(const n of [1,2]){
   const from={screenId:root,instanceId:root,stateId:"initial"};
   const event={root,from,elementId:String(n),id:root+n};
   g.add(event,async turn=>{await turn;executed.push(event.id);},0,"/"+root+n);
 }
 await g.advance(2);
 assert.deepEqual(executed,["a1","b1"]);
 await g.advance(1);
 assert.deepEqual(executed,["a1","b1","c1"]);
});

test("a selected toggle does not starve an unexplored option at the same depth",async t=>{
 const app=await startProject(t,{"index.html":html,"app-storyboard.config.json":JSON.stringify({
    isolatedExploration:true,readiness:{stableForMs:80,maxWaitMs:1100},maxDataActionsPerFrame:1,maxStateDepth:1
  }),"main.tsx":`import React from "react";
import {createRoot} from "react-dom/client";
function Home(){
 const [name,set]=React.useState("First");
 return <main><h1>{name}</h1><button aria-pressed={name==="First"} onClick={()=>set("First")}>First</button>
 <button aria-pressed={name==="Second"} onClick={()=>set("Second")}>Second</button></main>
}
createRoot(document.getElementById("root")).render(<Home/>)`},{plugins:[storyboard()]});
 const {manifest:r}=await analyzeProject(app);
 assert.deepEqual(r.transitions.map(e=>e.label),["Second"]);
});

test("a wide frontier leaves room for a live child without replaying two siblings on its one tab",async t=>{
 const {chromium}=await import("playwright");
 const {explorationGraph}=await import("../packages/core/dist/exploration-graph.js");
 const {networkSettingsSchema}=await import("@app-storyboard/core/result");
 const app=await graphApp(t);
 const browser=await chromium.launch();
 const g=explorationGraph({count(){}});
 t.after(async()=>{await g.release(true);await browser.close()});
 const frame=await g.visit([browser,new URL(app.url),app.project,networkSettingsSchema.parse({}),
   {width:600,height:800},{screens:[],stableForMs:80,maxWaitMs:1600},[],Date.now()+8000,
   {isolatedExploration:true}]);
 const child={screenId:"child",instanceId:"1",stateId:"1"};
 const executed=[];
 for(const id of ["a","b","c","child1","child2"]){
   const deep=id.startsWith("child");
   const from=deep?child:{...child,screenId:"parent"};
   g.add({root:"root",from,elementId:id},async turn=>{await turn;executed.push(id)},deep?2:0);
 }
 g.attach(frame,child,app.url);
 await g.advance(3);
 assert.deepEqual(executed,["a","child1","b"]);
});

test("a reserved destination cannot hide an unseen destination further down the bucket",async()=>{
 const {explorationGraph}=await import("../packages/core/dist/exploration-graph.js");
 const g=explorationGraph({count(){}});
 const order=[];
 for(const [root,id,target] of [["a","1","x"],["b","2","x"],["b","3","y"]]){
   g.add({root,from:{screenId:root},elementId:id},async turn=>{await turn;order.push(id)},0,target);
 }
 await g.advance(2);
 assert.deepEqual(order,["1","3"]);
});

test("a checkpoint retains root rotation and funding across fresh graph instances",async()=>{
 const {explorationGraph}=await import("../packages/core/dist/exploration-graph.js");
 const order=[];
 function make(saved){
   const g=explorationGraph({count(){}},saved);
   for(const root of ["a","b","c"])g.add({root,from:{screenId:root},elementId:"1"},
     async turn=>{await turn;order.push(root)},0);
   return g;
 }
 const g=make();
 await g.advance(1);
 g.funded.add("b");
 const resumed=make(JSON.parse(JSON.stringify(g.rotation())));
 await resumed.advance(1);
 assert.deepEqual(order,["a","c"]);
});

test("a finished visit frees a browser slot before ordered commit with no excess parallelism",async()=>{
 const {explorationGraph}=await import("../packages/core/dist/exploration-graph.js");
 const g=explorationGraph({count(){}});
 let running=0, peak=0;
 const order=[],started=[];
 for(const id of ["a","b","c","d","e"]){
   g.add({root:"one",from:{screenId:id},elementId:id},async (turn,visited)=>{
     started.push(id);
     peak=Math.max(peak,++running);
     await new Promise(resolve=>setTimeout(resolve,id==="a"?60:5));
     running--;
     visited?.();
     await turn;
     order.push(id+started.length);
   },0);
 }
 await g.advance(3,4);
 assert.deepEqual(order,["a4","b4","c4","d4"]);
 assert.equal(peak,3);
});
