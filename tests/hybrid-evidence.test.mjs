import test from "node:test";
import assert from "node:assert/strict";
import {hybridEvidence} from "../packages/core/dist/hybrid.js";
import {explorationGraph} from "../packages/core/dist/exploration-graph.js";
import {createCaptureMetrics} from "../packages/core/dist/capture-metrics.js";
import {analysisTrace} from "../packages/core/dist/analysis-trace.js";

const from={screenId:"s",instanceId:"i",stateId:"a"};
const loc={file:"app.tsx",line:1,column:1};
function action(id,line=1){
 const row={id,from,elementId:id,root:"/",status:"discovered"};
 const frame={url:"http://localhost/",renderedComponents:{nodes:[{controls:[id],name:"Row"}]},
  elements:[{id,source:loc,handler:{...loc,line}}]};
 return {row,frame};
}
function controller(){
 return hybridEvidence(process.cwd(),process.cwd(),{model:{},project:{sources:[]},candidates:()=>[]},undefined,false);
}

test("a deferred retry without a probe cannot keep the previous execution or callee",()=>{
 const e=controller(),{row,frame}=action("a");
 row.runtime={entered:true,callee:loc};
 e.bind(row,frame,0);
 e.observe(row,undefined);
 assert.equal(row.runtime.entered,undefined);
 assert.equal(row.runtime.callee,undefined);
});

test("successful handler entry prioritizes another handler without dropping repeated controls",async()=>{
 const e=controller(),graph=explorationGraph(createCaptureMetrics(),undefined,e.covered);
 const {row,frame}=action("first");
 e.bind(row,frame,0);
 e.observe(row,{entered:true});
 const other=action("second");
 e.bind(other.row,other.frame,0);
 assert.equal(e.covered(other.row),false);
 row.status="verified";
 e.complete(row);
 const seen=[];
 for(const task of [other,action("distinct",3)]){
   e.bind(task.row,task.frame,0);
   graph.add(task.row,async()=>{seen.push(task.row.id)},1);
 }
 await graph.advance(1,1);
 await graph.advance(1,1);
 assert.deepEqual(seen,["distinct","second"]);
});

test("AI suggestions and an entered callback cannot substitute for a saved transition",()=>{
 const {row}=action("e");
 row.runtime={owner:0,entered:true};
 const run={screens:[],transitions:[],exploration:{events:[row]},goalGraph:{hints:{files:0,actions:0,recorded:0},
   goals:[{id:"g1",source:loc}],suggestions:[{goal:"g1",intent:"selection"}],observations:[]}};
 const trace=analysisTrace(run);
 assert.equal(trace.events[0].runtime.entered,true);
 assert.equal(trace.goals[0].status,"unverified");
 assert.equal(trace.goals[0].suggested,true);
});
