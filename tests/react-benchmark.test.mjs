import assert from "node:assert/strict";
import test from "node:test";
import { fixtures } from "../examples/accuracy/react-fixtures.mjs";
import { evaluate, variation } from "../examples/accuracy/react-score.mjs";

const origin = "http://127.0.0.1:4311";
const app = {states:{Start:"/",End:"/",Other:"/"},reads:{},props:{},edges:[
  {id:"open",from:"Start",label:"Open",file:"X.jsx",line:2,column:4,to:"End",effect:"state-update"},
  {id:"close",from:"End",label:"Close",file:"X.jsx",line:3,column:4,to:"Start",effect:"state-update"},
]};
const endpoint = stateId => ({screenId:"s",instanceId:"i",stateId});
function sample() {
  const control = {name:"Open",id:"button",source:{file:"X.jsx",line:2,column:4}};
  const states = Object.keys(app.states).map(id=>({id,url:origin+"/",heading:id,elements:id==="Start"?[control]:[]}));
  const click = {from:endpoint("Start"),to:endpoint("End"),elementId:"button",trigger:"element-click"};
  return {startUrl:origin+"/",screens:[{id:"s",instances:[{id:"i",initialStateId:"Start",states}]}],transitions:[click]};
}

test("only autonomous clicks with the right origin, declaration and state receive credit",()=>{
  const run = sample(), click = run.transitions[0];
  const counts = () => {
    const {tp,fp,fn} = evaluate(app,run).metrics.actions;
    return [tp,fp,fn];
  };
  assert.deepEqual(counts(),[1,0,1]);
  click.trigger="direct-url";
  assert.deepEqual(counts(),[0,0,2]);
  click.trigger="scenario-click";
  assert.deepEqual(counts(),[0,0,2]);
  click.trigger="element-click";
  click.to=endpoint("Other");
  assert.deepEqual(counts(),[0,1,2]);
  click.to=endpoint("End");
  const [start,end] = run.screens[0].instances[0].states;
  end.url="http://127.0.0.1:1234/";
  assert.deepEqual(counts(),[0,1,2]);
  end.url=origin+"/";
  start.elements[0].source.column++;
  assert.deepEqual(counts(),[0,1,2]);
  start.elements[0].source.column--;
  end.access="login-required";
  assert.deepEqual(counts(),[0,1,2]);
});

test("repeated measurements expose individual changes and failed runs separately",()=>{
  const run = sample(), a = evaluate(app,run);
  run.transitions=[];
  const b = evaluate(app,run);
  const summary = variation([a,b,{error:"timeout"}]);
  assert.equal(summary.completed,2);
  assert.equal(summary.planned,3);
  assert.equal(summary.actions.recall.mean,0.25);
  assert.equal(summary.actions.recall.sd,0.25);
  assert.deepEqual(summary.changed,["open"]);
});

test("each fixture covers a complete set of named states with unique actions",()=>{
  const apps=fixtures();
  assert.deepEqual(apps.map(a=>a.group),["dev","holdout"]);
  for(const a of apps){
    assert.equal(new Set(a.edges.map(e=>e.id)).size,a.edges.length);
    assert.equal(new Set(a.edges.map(e=>[e.from,e.label].join("|"))).size,a.edges.length);
    assert.deepEqual(new Set(a.edges.map(e=>e.from)),new Set(Object.keys(a.states)));
    for(const e of a.edges) assert(e.to===null||a.states[e.to]);
  }
});

test("a correct second step remains disconnected if only direct navigation reached its source",()=>{
  const run = sample();
  const end = run.screens[0].instances[0].states[1];
  end.elements=[{id:"dismiss",name:"Close",source:{file:"X.jsx",line:3,column:4}}];
  run.transitions[0].trigger="direct-url";
  run.transitions.push({trigger:"element-click",elementId:"dismiss",from:endpoint("End"),to:endpoint("Start")});
  const disconnected=evaluate(app,run);
  assert.equal(disconnected.metrics.actions.tp,1);
  assert.equal(disconnected.connected,0);
  run.transitions[0].trigger="element-click";
  assert.equal(evaluate(app,run).connected,2);
});

test("additional distinct wrong links count as false positives, missing negative evidence remains unverified",()=>{
  const run=sample();
  const optional={...app,edges:[...app.edges,{id:"silent",from:"Start",label:"Silent",file:"X.jsx",line:5,column:1,to:null,effect:"noop"}]};
  run.screens[0].instances[0].states[0].elements.push({name:"Silent",id:"silent",source:{file:"X.jsx",line:5,column:1}});
  run.transitions.push({...run.transitions[0]}, {...run.transitions[0],to:endpoint("Other")});
  const outcome=evaluate(optional,run);
  assert.equal(outcome.metrics.actions.tp,1);
  assert.equal(outcome.metrics.actions.fp,1);
  assert.equal(outcome.metrics.actions.fn,1);
  assert.equal(outcome.rows.at(-1).missing,"negative-unverified");
  run.transitions.push({...run.transitions[0],elementId:"silent"});
  assert.equal(evaluate(optional,run).metrics.actions.fp,2);
});
