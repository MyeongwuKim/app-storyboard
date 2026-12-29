import test from "node:test";
import assert from "node:assert/strict";
import { analysisTrace } from "../packages/core/dist/analysis-trace.js";

test("source inference, direct address, observed click and missing saved evidence stay distinct", () => {
  const from = { screenId:"a", instanceId:"i", stateId:"x" };
  const to = { ...from, stateId:"y" };
  const source = { file:"menu.tsx", line:3, column:4, snippet:"private" };
  const run = {
    screens:[{id:"a",instances:[{id:"i",states:[{id:"x",url:"http://localhost/",elements:[{id:"1",source}]},{id:"y",url:"http://localhost/",elements:[]}]}]}],
    diagnostics:[], discovery:{inventory:{unanalyzed:1},structure:{transitions:[
      {id:"a",provenance:"inferred",source}, {id:"b",provenance:"inferred"}]}},
    transitions:[{trigger:"direct-url",transitionId:"a",from,to,elementId:"1"}],
    exploration:{events:["verified","unchanged","blocked","failed"].map((status,i)=>({
      id:String(i),from,to,elementId:String(i+1),status,cause:i===2?"analysis":undefined
    }))}
  };
  const trace=analysisTrace(run);
  assert.deepEqual(trace.events.map(e=>e.stage),["storage","state","source","browser"]);
  assert.deepEqual(trace.predictions.map(e=>e.stage),["browser","ai"]);
  assert.equal(JSON.stringify(trace).includes("private"),false);
  run.transitions[0].trigger="scenario-click";
  assert.equal(analysisTrace(run).events[0].stage,"observed");
  assert.equal(analysisTrace(run).predictions[0].stage,"observed");
  run.screens[0].instances[0].states[1].access="role-required";
  assert.equal(analysisTrace(run).events[0].stage,"storage");
  assert.equal(analysisTrace(run).predictions[0].stage,"browser");
  delete run.screens[0].instances[0].states[1].access;
  delete run.transitions[0].elementId;
  assert.equal(analysisTrace(run).predictions[0].stage,"browser");
});
