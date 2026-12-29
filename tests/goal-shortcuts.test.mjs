import test from "node:test";
import assert from "node:assert/strict";
import {shortenGoalPath} from "../packages/core/dist/goal-shortcuts.js";

const step=(id,before)=>({id,token:id,before,beforeUrl:"http://localhost/"+before,dataAction:"route"});
const old={root:"a",initialUrl:"http://localhost/home",depth:2,stateDepth:0,dataDepth:2,data:true,
 actions:[step("menu","home"),step("panel","menu")],fingerprint:"panel"};
const direct={...old,depth:1,dataDepth:1,actions:[step("direct","home")]};
const visit={...old,depth:3,dataDepth:3,actions:[...old.actions,step("details","panel")],fingerprint:"details",action:step("close","details")};

test("a proven shorter prefix makes the blocked descendant replayable without changing its guard",()=>{
 const result=shortenGoalPath(old,direct,visit);
 assert.deepEqual(result.actions.map(x=>x.id),["direct","details"]);
 assert.equal(result.depth,2);
 assert.equal(result.dataDepth,2);
 assert.equal(result.fingerprint,"details");
 assert.equal(result.action,visit.action);
 assert.equal(visit.actions.length,3);
});

test("a changed origin, state, data profile or action cannot donate a shortcut",()=>{
 for(const patch of [{data:false},{initialUrl:"http://localhost/home?alt"},{stateDepth:1},{fingerprint:"different"},
   {detailOperations:["chosen"]},{actions:old.actions,depth:2,dataDepth:2}]){
  assert.equal(shortenGoalPath(old,{...direct,...patch},visit),undefined);
 }
 assert.equal(shortenGoalPath(old,direct,{...visit,actions:[step("other","home"),...visit.actions.slice(1)]}),undefined);
});
