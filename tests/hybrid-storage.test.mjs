import test from "node:test";
import assert from "node:assert/strict";
import {storyboard} from "@app-storyboard/vite-plugin";
import {startProject,analyzeProject,html} from "./support/project.mjs";

test("a ready click retains its destination when the image budget fills, with no phantom frame", async t => {
  const app=await startProject(t,{
    "index.html":html,
    "main.tsx":`import React from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter,Link,useLocation} from "react-router";
function App(){
 const page=new URLSearchParams(useLocation().search).get("page");
 return <main><h1>{page||"Home"}</h1>
 <Link to="/?page=one">One</Link><Link to="/?page=two">Two</Link>
 <button onClick={()=>{}}>Stay</button></main>
}
createRoot(document.getElementById("root")).render(<BrowserRouter><App/></BrowserRouter>);`,
    "app-storyboard.config.json":JSON.stringify({hybrid:true,isolatedExploration:true,maxStatesPerScreen:1,
      readiness:{stableForMs:100,maxWaitMs:2300}})
  },{plugins:[storyboard(undefined,{runtime:true})]});
  const {manifest:r}=await analyzeProject(app);
  const rows=r.exploration.events;
  const overflow=rows.find(e=>e.reason?.includes("destination frame"));
  assert.ok(overflow, JSON.stringify(rows.map(e=>[e.name,e.status,e.reason])));
  assert.equal(r.exploration.usedNodes,2);
  assert.equal(overflow.outcome?.heading, new URL(overflow.expectedUrl).searchParams.get("page"));
  assert.equal(overflow.outcome.url,overflow.expectedUrl);
  assert.equal(overflow.to,undefined);
  assert.ok(!rows.some(e=>e.name==="Stay" && e.outcome));
});
