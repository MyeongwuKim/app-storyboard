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
