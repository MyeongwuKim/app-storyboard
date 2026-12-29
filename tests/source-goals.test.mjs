import test from "node:test";
import assert from "node:assert/strict";
import {storyboard} from "@app-storyboard/vite-plugin";
import {startProject,analyzeProject,html} from "./support/project.mjs";

const app = async (t,source,extra={}) => startProject(t,{"index.html":html,
  "app-storyboard.config.json":JSON.stringify({isolatedExploration:true,goalDirected:true,
    readiness:{stableForMs:100,maxWaitMs:1600},...extra}),
  "main.tsx":`import React,{useState} from "react";
import {createRoot} from "react-dom/client";
${source}
createRoot(document.getElementById("root")).render(<App/>);`},{plugins:[storyboard()]});

test("a conditional child drives a planned prop callback before unrelated widgets",async t=>{
 const {manifest:r}=await analyzeProject(await app(t,`
 function Launch({onLaunch}) {return <button aria-expanded={false} onClick={onLaunch}>Open</button>}
 function App(){
 const [open,setOpen]=useState(false);
 const [mode,setMode]=useState(false);
 const [done,setDone]=useState(false);
 return <main><h1>{done?"Complete":"Tools"}</h1>
 {!open && <button aria-pressed={mode} onClick={()=>setMode(!mode)}>Style</button>}
 <Launch onLaunch={()=>setOpen(true)}/>
 {open && <button aria-expanded={done} onClick={()=>setDone(true)}>Next</button>}
 </main>}`,{maxNodes:3}));
 const g=r.goalGraph;
 assert.ok(g);
 const next=g.goals.find(x=>x.source.line===12);
 assert.ok(next);
 const launch=g.goals.find(x=>x.source.line===4);
 assert.ok(launch.handler && launch.components.length);
 assert.deepEqual(next.scenario,[launch.id,next.id]);
 assert.ok(next.guards.length);
 assert.equal(r.transitions[0].label,"Open");
 assert.ok(g.observations.some(x=>x.goal===launch.id&&x.outcome==="confirmed"));
});

test("same path query variants require matching browser actions, not just similar titles",async t=>{
 const {manifest:r}=await analyzeProject(await app(t,`
 function App(){
 const [open,setOpen]=useState(false);
 return <main><h1>{open?"Expanded":"Notes"}</h1>
 <button aria-expanded={open} onClick={()=>setOpen(true)}>Show</button>
 </main>}`,{startUrls:["/?q=1","/?q=2"],maxNodes:6}));
 assert.ok(r.goalGraph.queries.some(pair=>pair.outcome==="same-observed-action"));
 assert.ok(r.screens.flatMap(s=>s.instances.flatMap(i=>i.states)).length>=4);
});

test("a source link prediction is not a verified transition without a click",async t=>{
 const {manifest:r}=await analyzeProject(await app(t,`
 function App(){return <main><h1>Notes</h1><a href="/more">More</a></main>}`,{maxNodes:1}));
 assert.ok(r.goalGraph.goals.length);
 assert.equal(r.goalGraph.observations.filter(x=>x.outcome==="confirmed").length,0);
});

test("a typed local read actually populates a conditionally rendered button",async t=>{
 const {manifest:r}=await analyzeProject(await app(t,`
 type ResponseData={items:{id:number,title:string}[]};
 async function load(){
 const res=await fetch('/api/items');
 const value:ResponseData=await res.json();
 return value;
 }
 function App(){
 const [data,setData]=useState(null);
 React.useEffect(()=>{load().then(setData)},[]);
 return <main><h1>List</h1>{data?.items.length>0 && <button onClick={()=>setData(null)}>Clear list</button>}</main>}`,{maxNodes:1}));
 assert.ok(r.screens.some(s=>s.instances.some(i=>i.states.some(f=>f.network?.responses.some(x=>x.source==="generated-mock")&&f.elements.some(e=>e.name==="Clear list")))));
});

test("query-dependent actions with identical starting headings can diverge",async t=>{
 const {manifest:r}=await analyzeProject(await app(t,`
 function App(){
 const [open,setOpen]=useState(false);
 const wide=new URLSearchParams(location.search).has("wide");
 return <main><h1>{open?(wide?"Wide":"Narrow"):"Notes"}</h1>
 <button aria-expanded={open} onClick={()=>setOpen(true)}>Show</button>
 {open && wide && <button onClick={()=>setOpen(false)}>Collapse</button>}
 </main>}`,{startUrls:["/","/?wide=1"],maxNodes:6}));
 assert.ok(r.goalGraph.queries.some(pair=>pair.outcome==="different"));
 assert.ok(r.goalGraph.goals.some(g=>g.requires.includes("query")));
});

test("two panels with identical state names keep separate prerequisites",async t=>{
 const {sourceGoals}=await import("../packages/core/dist/source-goals.js");
 const {project:root,vite}=await app(t,`
 function Left(){const [open,setOpen]=useState(false);
 return <div><button onClick={()=>setOpen(true)}>Open</button>
 {open&&<button onClick={()=>setOpen(false)}>Close</button>}</div>}
 function Right(){const [open,setOpen]=useState(false);
 return <div><button onClick={()=>setOpen(true)}>Open</button>
 {open&&<button onClick={()=>setOpen(false)}>Close</button>}</div>}
 function App(){return <main><Left/><Right/></main>}`);
 await vite.close();
 const {model}=sourceGoals(root,root,[new URL("http://localhost/")]);
 const [a,b,c,d]=model.goals;
 assert.deepEqual(b.alternatives,[a.id]);
 assert.deepEqual(d.alternatives,[c.id]);
});

test("a shared button uses its rendered prop and follows a three-step goal within four nodes",async t=>{
 const {manifest:r}=await analyzeProject(await app(t,`
function Shared({active,callback,label}) {
 return <button aria-expanded={active} onClick={callback}>{label}</button>;
}
function Other(){
 const [open,setOpen]=useState(false);
 return <Shared active={open} callback={()=>setOpen(!open)} label="Layout"/>;
}
function App(){
 const [open,setOpen]=useState(false);
 const [review,setReview]=useState(false);
 const [done,setDone]=useState(false);
 return <main>
  <h1>{done?"Complete":"Inbox"}</h1>
  <Other/>
  {!open && <Shared active={open} callback={()=>setOpen(true)} label="Archive"/>}
  {open && !review && <button aria-expanded={review} onClick={()=>setReview(true)}>Review</button>}
  {review && !done && <button aria-pressed={done} onClick={()=>setDone(true)}>Finish</button>}
 </main>;
}
`,{maxNodes:4,maxStateDepth:4}));
 assert.deepEqual(r.transitions.map(x=>x.label),["Archive","Review","Finish"]);
 const end=r.goalGraph.goals.find(g=>g.scenario.length===3);
 assert.ok(end);
 assert.deepEqual(r.goalGraph.observations.find(o=>o.goal===end.id).via,end.scenario.slice(0,-1));
});

test("a shared layout is planned once while every matching route is retained",async t=>{
 const {sourceGoals}=await import("../packages/core/dist/source-goals.js");
 const {project,vite}=await app(t,`
 import {Routes, Route, Outlet} from "react-router";
 function Shell(){return <main><button onClick={()=>{}}>Menu</button><Outlet/></main>}
 function App(){return <Routes><Route element={<Shell/>}>
 <Route path="/alpha" element={<h1>A</h1>}/>
 <Route path="/beta" element={<h1>B</h1>}/>
 </Route></Routes>}`);
 await vite.close();
 const {model}=sourceGoals(project,project,[new URL("http://localhost/")]);
 const goals=model.goals.filter(g=>g.source.line===5);
 assert.equal(goals.length,1);
 assert.ok(["/alpha","/beta"].every(path=>goals[0].routes.includes(path)));
});

test("a generated collection keeps its event template and data dependency",async t=>{
 const {sourceGoals}=await import("../packages/core/dist/source-goals.js");
 const {project,vite}=await app(t,`
 function App(){
 const [selected,setSelected]=useState(0);
 return <main>{Array.from({length:5},(_,index)=><button onClick={()=>setSelected(index)}>{index}</button>)}</main>}`);
 await vite.close();
 const {model}=sourceGoals(project,project,[new URL("http://localhost/")]);
 assert.equal(model.goals.length,1);
 assert.ok(model.goals[0].requires.includes("data"));
});

test("resume rebuilds the same source plan and continues a deferred goal",async t=>{
 const {readFile,writeFile}=await import("node:fs/promises");
 const {join}=await import("node:path");
 const project=await app(t,`
 function App(){
 const [open,setOpen]=useState(false);
 const [done,setDone]=useState(false);
 return <main><h1>{done?"Complete":"Notes"}</h1>
 {!open && <button aria-expanded={open} onClick={()=>setOpen(true)}>Open</button>}
 {open && <button aria-expanded={done} onClick={()=>setDone(true)}>Next</button>}
 </main>}`,{explorationMode:"full",maxNodes:2});
 const first=await analyzeProject(project);
 assert.equal(first.manifest.transitions.length,1);
 const file=join(project.project,"app-storyboard.config.json");
 await writeFile(file,JSON.stringify({...JSON.parse(await readFile(file,"utf8")),maxNodes:4}));
 const {manifest:r}=await analyzeProject(project,"--resume",first.directory);
 assert.deepEqual(r.goalGraph.goals,first.manifest.goalGraph.goals);
 assert.deepEqual(r.transitions.map(t=>t.label),["Open","Next"]);
 assert.ok(r.goalGraph.observations.some(o=>o.via.length===1));
});

test("a dynamic navigation prefix cannot stand in for its full destination",async t=>{
 const {sourceGoals}=await import("../packages/core/dist/source-goals.js");
 const {project,vite}=await app(t,`
 import {useNavigate} from "react-router";
 function App(){
 const jump=useNavigate();
 const suffix=location.search;
 return <main>
 <button onClick={()=>jump("/detail/"+suffix)}>Item</button>
 <button onClick={()=>jump("/settings", {replace:true})}>Settings</button>
 </main>}`);
 await vite.close();
 const {model}=sourceGoals(project,project,[new URL("http://localhost/")]);
 assert.equal(model.goals[0].effect,"route");
 assert.equal(model.goals[0].destination,undefined);
 assert.equal(model.goals[1].destination,"/settings");
});
