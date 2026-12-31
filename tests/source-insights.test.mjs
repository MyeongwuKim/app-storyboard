import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inferSourceFlows } from "../packages/cli/dist/source-insights.js";

function sample() {
  const pages = ["/inbox", "/account"].map((path, i) => ({
    id:path, path, name:path.slice(1), roots:[], layouts:[], source:{file:i+".tsx",line:1,column:1},
  }));
  const actions = pages.map(p=>({id:"open"+p.path,pages:[p.id],source:p.source,label:"Show",kind:"open",target:"Dialog"}));
  return {version:1, name:"demo",pages,actions,graph:{components:[],roots:{},truncated:false},facts:[],insights:[],images:[],notes:[]};
}

test("semantic analysis keeps only local evidence and reuses unchanged pages even across batches",async t=>{
  const cache=await mkdtemp(join(tmpdir(),"board-cache-"));
  t.after(()=>rm(cache,{recursive:true,force:true}));
  const requests=[];
  const ask=async input=>{
    requests.push(input.pages.map(p=>p.page));
    return {pages:input.pages.map(p=>({page:p.page,summary:"Dialog",flows:[
      {actions:[p.actions[0][0]],target:"Dialog",label:"Show",reason:"handler"},
      {actions:["made-up"],target:"Dialog",label:"Invent",reason:"fake"},
      {actions:[p.actions[0][0]],target:"/unknown",label:"Invent",reason:"fake"},
    ]}))};
  };
  const hashes=new Map([["0.tsx","old"],["1.tsx","old"]]);
  for(const changed of [false,false,true]){
    const board=sample();
    if(changed)hashes.set("1.tsx","new");
    await inferSourceFlows(board,hashes,cache,ask);
    assert.deepEqual(board.insights.map(i=>i.flows.map(f=>f.actions)),[[["open/inbox"]],[["open/account"]]]);
  }
  assert.deepEqual(requests,[["/inbox","/account"],["/account"]]);
});

test("unresolved handler code is available for inference only within that page's observed component calls", async t=>{
  const cache=await mkdtemp(join(tmpdir(),"board-refs-"));
  t.after(()=>rm(cache,{recursive:true,force:true}));
  const board=sample(),p=board.pages[0],action=board.actions[0];
  p.roots=["inbox"];
  board.graph.components.push({id:"inbox",name:"Inbox",source:p.source,calls:[
    {name:"Picker",childId:"picker",source:p.source,props:[],guards:["chosen"]},
  ]},{id:"picker",name:"Picker",source:p.source,calls:[]});
  action.kind="unknown";
  delete action.target;
  let data;
  await inferSourceFlows(board,new Map(),cache,async input=>{
    data=input;
    return {pages:input.pages.map(page=>({page:page.page,summary:"Inbox",flows:["Picker","Fake"].map(target=>({
      actions:[page.actions[0][0]],target,label:"select",reason:"setChosen",
    }))}))};
  },new Map([["0.tsx","<button onClick={() => setChosen(true)}>Open</button>"]]));
  assert.match(JSON.stringify(data),/setChosen/);
  assert.deepEqual(board.insights[0].flows.map(f=>f.target),["Picker"]);
  assert.equal(action.kind,"unknown");
});

test("an unrelated conditional call and multiline literals cannot establish AI evidence", async t=>{
  const cache=await mkdtemp(join(tmpdir(),"board-safe-"));
  t.after(()=>rm(cache,{recursive:true,force:true}));
  const board=sample(),p=board.pages[0],action=board.actions[0];
  p.roots=["inbox"];
  board.graph.components.push({id:"inbox",name:"Inbox",source:p.source,calls:[
    {name:"Dialog",childId:"dialog",source:p.source,props:[],guards:["deleting"]},
  ]},{id:"dialog",name:"Dialog",source:p.source,calls:[]});
  action.kind="unknown";
  delete action.target;
  let data;
  await inferSourceFlows(board,new Map(),cache,async input=>{
    data=input;
    return {pages:input.pages.map(page=>({page:page.page,summary:"Search",flows:[
      {actions:[page.actions[0][0]],target:"Dialog",label:"delete",reason:"unrelated"},
    ]}))};
  },new Map([["0.tsx","setSearch(\u0060\nprivateText\n\u0060); /* privateComment */ <p>privateHeading</p>"]]));
  assert.doesNotMatch(JSON.stringify(data),/privateText|privateComment|privateHeading/);
  assert.deepEqual(board.insights[0].flows,[]);
});
