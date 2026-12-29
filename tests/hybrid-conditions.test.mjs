import test from "node:test";
import assert from "node:assert/strict";
import {storyboard} from "@app-storyboard/vite-plugin";
import {startProject,analyzeProject,html} from "./support/project.mjs";

test("a proven optional query default opens a distinct state without forging the initial click",async t=>{
 const app=await startProject(t,{
   "index.html":html,
   "main.tsx":`import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter,Link,Routes,Route,useLocation} from "react-router";
function Catalog({view}) {
 const [visible,setVisible]=useState(false);
 return <main><h1>{visible?"Details":view}</h1>
 {view==="all"&&<button aria-expanded={visible} onClick={()=>setVisible(true)}>Expand</button>}</main>
}
function List(){
 const params=new URLSearchParams(useLocation().search);
 return <Catalog view={params.get("view") ?? "all"}/>;
}
function Home(){return <main><h1>Start</h1><Link to="/catalog?view=saved">Saved</Link></main>}
createRoot(document.getElementById("root")).render(<BrowserRouter><Routes>
<Route path="/" element={<Home/>}/><Route path="/catalog" element={<List/>}/>
</Routes></BrowserRouter>);`,
   "app-storyboard.config.json":JSON.stringify({isolatedExploration:true,hybrid:true,maxNodes:7,
     readiness:{stableForMs:100,maxWaitMs:2300}})
 },{plugins:[storyboard(undefined,{runtime:true})]});
 const {manifest:r}=await analyzeProject(app);
 const states=r.screens.flatMap(s=>s.instances.flatMap(i=>i.states));
 assert.ok(states.some(s=>s.heading==="saved" && new URL(s.url).search==="?view=saved"));
 assert.ok(states.some(s=>s.heading==="all" && !new URL(s.url).search));
 assert.ok(states.some(s=>s.heading==="Details"));
 assert.deepEqual(r.transitions.filter(e=>e.trigger==="element-click").map(e=>e.label).sort(),["Expand","Saved"]);
});

test("a named dialog opened by a real click validates its identical default despite a blocked startup write",async t=>{
 const app=await startProject(t,{
   "index.html":html,
   "main.tsx":`import React from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter,Link,Routes,Route,useLocation} from "react-router";
fetch("/graphql",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({query:"mutation Maintenance { refresh }"})}).catch(()=>{});
function Panel({view}){
 return <section role="dialog" aria-modal="true" aria-label="Panel"><Link to="/">Return {view}</Link></section>
}
function List(){
 const params=new URLSearchParams(useLocation().search);
 return <Panel view={params.get("view") ?? "all"}/>;
}
function Home(){return <main><h1>Start</h1><Link to="/catalog?view=all">Open</Link></main>}
createRoot(document.getElementById("root")).render(<BrowserRouter><Routes>
<Route path="/" element={<Home/>}/><Route path="/catalog" element={<List/>}/>
</Routes></BrowserRouter>);`,
   "app-storyboard.config.json":JSON.stringify({isolatedExploration:true,hybrid:true,maxNodes:6,
     readiness:{stableForMs:100,maxWaitMs:2300}})
 },{plugins:[storyboard(undefined,{runtime:true})]});
 const {manifest:r}=await analyzeProject(app);
 const states=r.screens.flatMap(s=>s.instances.flatMap(i=>i.states));
 const panel=states.filter(s=>s.heading==="Panel");
 assert.ok(panel.some(s=>new URL(s.url).search==="?view=all"));
 assert.ok(panel.some(s=>!new URL(s.url).search && s.network.blocked.some(b=>b.operation==="Maintenance")));
 assert.equal(r.transitions.filter(t=>t.label==="Open").length,1);
});
