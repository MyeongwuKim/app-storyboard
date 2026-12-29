import assert from "node:assert/strict";
import test from "node:test";
import { edges, evaluateRun } from "../examples/accuracy/manifest-score.mjs";
import { score } from "../examples/accuracy/score.mjs";

test("wrong destination costs both precision and recall, missing evidence cannot pass", () => {
  const rows = [
    { truth: "/a", predicted: "/a" },
    { truth: "/a", predicted: "/b" },
    { truth: "/a", predicted: null },
    { truth: null, predicted: "/a" },
    { truth: null, predicted: null },
  ];
  assert.deepEqual(score(rows), { positives: 3, tp: 1, fp: 2, fn: 2, tn: 1, precision: 1/3, recall: 1/3, f1: 1/3 });
  assert.equal(score([]).precision, null);
  assert.equal(score([]).f1, null);
});

test("a matching label alone cannot verify an unrelated origin, control, destination or direct visit", () => {
  const c = { id:"back", from:"/a", to:"/b", file:"page.tsx", line:3, column:2 };
  const point = stateId => ({ screenId:"page", instanceId:"i", stateId });
  const states = ["a","b","c"].map(id => ({ id, url:"http://localhost/#/" + id,
    elements:[{id:"e", source:c}] }));
  const click = {trigger:"scenario-click", label:"back", from:point("a"), to:point("b"), elementId:"e"};
  const check = (override, startUrl = "http://localhost/") => edges(evaluateRun({ startUrl, screens:[{id:"page", instances:[{id:"i",states}]}],
    transitions:[{...click,...override}] }, [c]));
  assert.equal(check({}).tp, 1);
  for (const override of [{from:point("c")}, {elementId:"other"}, {to:point("c")}, {to:point("a")}]) {
    const m = check(override);
    assert.deepEqual([m.tp,m.fp,m.fn], [0,1,1]);
  }
  assert.equal(check({trigger:"direct-url"}).fn, 1);
  assert.equal(check({label:"unrelated"}).fp, 0);
  assert.equal(check({}, "http://localhost:3000/").tp, 0);
  states[1].access = "login-required";
  assert.equal(check({}).tp, 0);
  delete states[1].access;
  states[0].network = {missingRequired:["List"]};
  assert.equal(check({}).tp, 0);
  const duplicate = edges([{ observations:["correct","wrong-destination","wrong-destination"] }]);
  assert.deepEqual([duplicate.tp, duplicate.fp, duplicate.fn], [1,2,0]);
});
