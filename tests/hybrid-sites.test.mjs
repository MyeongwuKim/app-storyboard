import test from "node:test";
import assert from "node:assert/strict";
import {storyboard} from "@app-storyboard/vite-plugin";
import {startProject,analyzeProject,html} from "./support/project.mjs";

test("identical component names at two JSX sites resolve to their own rendered instances and dynamic Link",async t=>{
 const app=await startProject(t,{
   "index.html":html,
   "main.tsx":`import React from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter,Link,useLocation} from "react-router";
function Tile({name}) {
 const path = "/" + name;
 return <Link to={path}>{name}</Link>
}
function Home(){
 const current=useLocation().pathname;
 return <main><h1>{current}</h1>
 <Tile name="North"/>
 <Tile name="South"/>
 </main>
}
createRoot(document.getElementById("root")).render(<BrowserRouter><Home/></BrowserRouter>);`,
   "app-storyboard.config.json":JSON.stringify({isolatedExploration:true,hybrid:true,maxNodes:3,
     readiness:{stableForMs:100,maxWaitMs:2300}})
 },{plugins:[storyboard(undefined,{runtime:true})]});
 const {manifest:r}=await analyzeProject(app);
 const frame=r.screens[0].instances[0].states[0];
 const tiles=frame.renderedComponents.nodes.filter(n=>n.name==="Tile");
 assert.deepEqual(tiles.map(t=>t.site?.line),[11,12]);
 const rows=r.exploration.events.filter(e=>e.traversal?.depth===0 && e.status==="verified");
 assert.equal(rows.length,2);
 for(const row of rows){
   const observation=r.goalGraph.observations.find(o=>o.event===row.id);
   const goal=r.goalGraph.goals.find(g=>g.id===observation?.goal);
   assert.equal(goal?.source.line,6);
   assert.ok(goal.components.some(c=>c.line===(row.name==="North"?11:12)));
   assert.equal(goal.destination,undefined);
 }
});

test("a dynamic router link with a click handler is one source action",async t=>{
 const app=await startProject(t,{
   "index.html":html,
   "main.tsx":`import React from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter,Link} from "react-router";
function Menu(){
 const links=["North","South"];
 return <main><h1>Menu</h1>{links.map(name=>
 <Link key={name} to={"/"+name} onClick={()=>{}}>{name}</Link>)}</main>
}
createRoot(document.getElementById("root")).render(<BrowserRouter><Menu/></BrowserRouter>);`,
   "app-storyboard.config.json":JSON.stringify({isolatedExploration:true,hybrid:true,maxNodes:2,
     readiness:{stableForMs:100,maxWaitMs:2300}})
 },{plugins:[storyboard(undefined,{runtime:true})]});
 const {manifest:r}=await analyzeProject(app);
 assert.equal(r.goalGraph.goals.filter(g=>g.source.line===7).length,1);
});
