import assert from "node:assert/strict";
import test from "node:test";
import { coverageReport, interactionRows } from "@app-storyboard/core/exploration-stats";
import { analysisTrace } from "../packages/core/dist/analysis-trace.js";

const url = "http://localhost/";
function sample(){
  const from = {screenId:"s",instanceId:"i",stateId:"a"};
  const action = {id:"open"};
  const row = {id:"1",from,elementId:"open",name:"Open",root:url,status:"blocked",cause:"budget",
    traversal:{action,fingerprint:"first"}, outcome:{url,heading:"Dialog",fingerprint:"second",
    readiness:{status:"ready"},network:{missingRequired:[]},elements:[]}};
  const state = {id:"a",url,elements:[{id:"open",name:"Open"}]};
  return {screens:[{id:"s",instances:[{id:"i",initialStateId:"a",url,states:[state]}]}],
    exploration:{events:[row]},transitions:[]};
}

test("rendered outcomes without images are neither pending clicks nor screenshot edges",()=>{
  const run=sample(), report=coverageReport(run);
  assert.equal(report.activity.pendingBranches,0);
  assert.equal(report.activity.verifiedTransitions,0);
  assert.equal(report.events.observedWithoutImage,1);
  assert.deepEqual(report.events.pendingByCause,{});
  assert.equal(analysisTrace(run).events[0].stage,"observed-without-image");
});

test("stale, cross-origin, unchanged or unready outcomes never become observed actions",()=>{
  for(const change of [
    e=>e.outcome.url="https://other.invalid/",e=>e.outcome.fingerprint="first",
    e=>e.outcome.network.missingRequired.push(url),e=>e.outcome.readiness.status="timeout",
    e=>e.traversal.action.id="other",e=>e.status="failed",e=>e.cause="safety"
  ]){
    const r=sample();change(r.exploration.events[0]);
    assert.equal(interactionRows(r)[0].outcome,undefined);
    assert.notEqual(analysisTrace(r).events[0].stage,"observed-without-image");
  }
});

test("a saved observation must belong to the same starting DOM and have a public address", () => {
  const r = sample();
  const state = r.screens[0].instances[0].states[0];
  const identity = value => JSON.stringify([JSON.stringify([value, "ready", []]), null]);
  state.fingerprint = identity("second");
  assert.equal(interactionRows(r)[0].outcome, undefined);
  state.fingerprint = identity("first");
  assert.ok(interactionRows(r)[0].outcome);
  for (const destination of ["http://user:password@localhost/", url + "#/detail?%74oken=test", url + "?session=temp", url + "%xx"]) {
    r.exploration.events[0].outcome.url = destination;
    assert.equal(interactionRows(r)[0].outcome, undefined);
  }
});
