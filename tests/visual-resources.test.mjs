import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { startProject, analyzeProject, html } from "./support/project.mjs";
import { syntheticImage } from "../packages/core/dist/synthetic-image.js";
import { imageBindings, supplementImageFixture } from "../packages/cli/dist/mock-images.js";
import { fetchImage } from "../packages/core/dist/image-policy.js";
import { needsVisualRefresh } from "../packages/cli/dist/render-reuse.js";

async function listen(t, handler){
  const server=createServer(handler);
  await new Promise((resolve,reject)=>server.listen(0,"127.0.0.1",resolve).once("error",reject));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return "http://127.0.0.1:"+server.address().port;
}

test("approved image origins do not grant data reads or writes; visual failure does not invalidate interaction readiness",async t=>{
  const hits=[];
  const remote=await listen(t,(req,res)=>{
    hits.push([req.method,req.url,Boolean(req.headers.cookie),Boolean(req.headers.authorization)]);
    if(req.url==="/bad.png"){res.writeHead(200,{"Content-Type":"text/html"});res.end("<p>not image</p>");return}
    if(req.url==="/redirect.png"){res.writeHead(302,{Location:"http://127.0.0.1:1/something.png"});res.end();return}
    res.writeHead(200,{"Content-Type":"image/png"});res.end(syntheticImage("fixture"));
  });
  const app=await startProject(t,{
    "index.html":html,
    "main.tsx":`import React from "react";import{createRoot}from"react-dom/client";
createRoot(document.getElementById("root")).render(<main><h1>Photo gallery</h1>
<img src="${remote}/photo.png" width="100" height="100" alt="photo"/>
<img src="${remote}/bad.png" width="100" height="100" alt="bad"/>
<img src="${remote}/redirect.png" width="100" height="100" alt="redirect"/>
<div style={{width:100,height:100,backgroundImage:"url(${remote}/background.png)"}}/>
<img loading="lazy" src="${remote}/offscreen.png" style={{position:"absolute",top:10000}} width="100" height="100"/>
</main>);fetch("${remote}/other-read").catch(()=>{});fetch("${remote}/write",{method:"POST"}).catch(()=>{});`,
    "app-storyboard.config.json":JSON.stringify({viewport:"mobile",network:{imageOrigins:[remote]}}),
  });
  const {manifest}=await analyzeProject(app);
  const state=manifest.screens[0].instances[0].states[0];
  assert.equal(state.readiness.status,"ready");
  assert.equal(state.visual.status,"partial");
  assert.ok(state.visual.resources.some(r=>r.type==="image"&&r.status==="loaded"&&r.visible));
  assert.ok(state.visual.resources.some(r=>r.type==="background"&&r.status==="loaded"&&r.visible));
  assert.ok(state.visual.resources.some(r=>r.status==="invalid-image"));
  assert.ok(state.visual.resources.some(r=>r.status==="blocked"));
  assert.ok(hits.every(([method,url,cookie,auth])=>method==="GET"&&!["/other-read","/write"].includes(url)&&!cookie&&!auth));
  assert.ok(!hits.some(([,url])=>url==="/something.png"));
  const denied=await fetchImage(new URL(remote+"/photo.png"),new Set());
  assert.equal(denied.status,"blocked");
  assert.equal(needsVisualRefresh(state,new Set([remote]),undefined,false),false);
  assert.equal(needsVisualRefresh(state,new Set([remote]),undefined,true),true);
});

test("source-backed synthetic fixture supplement preserves IDs and non-image nullable data",()=>{
  const bindings=imageBindings([{path:"Item.tsx",content:`function Pic({item}){return <img src={item.picture}/>};const map=(x)=>({picture:x.asset?.url??undefined});`}]);
  const query="query List { items { id asset { url } description } }";
  const detail="query Detail { item { id asset { url } description } }";
  const profile={targetId:"list",variant:"populated",contracts:[{operation:"List",document:query},{operation:"Detail",document:detail}],
    fixtures:[{operation:"List",json:JSON.stringify({data:{items:[{id:"a",asset:null,description:null},{id:"b",asset:null,description:null}]}})},
      {operation:"Detail",json:JSON.stringify({data:{item:{id:"a",asset:null,description:null}}})}]};
  const result=supplementImageFixture(profile,bindings);
  assert.equal(result.count,3);
  const list=JSON.parse(result.profile.fixtures[0].json).data.items;
  const item=JSON.parse(result.profile.fixtures[1].json).data.item;
  assert.equal(list[0].asset.url,item.asset.url);
  assert.notEqual(list[0].asset.url,list[1].asset.url);
  assert.equal(list[0].description,null);
  assert.equal(supplementImageFixture({...profile,variant:"empty"},bindings).count,0);
});
