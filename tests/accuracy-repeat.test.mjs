import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aggregate, markdown, repeated, stats } from "../examples/accuracy/repeated.mjs";
import { edges } from "../examples/accuracy/manifest-score.mjs";

test("population SD and minimum use defined runs, preserving genuine zeros", () => {
  assert.deepEqual(stats([1,0,null]), {n:2,mean:0.5,min:0,sd:0.5});
  assert.deepEqual(stats([null,undefined]), {n:0,mean:null,min:null,sd:null});
  assert.equal(stats([0,0,1]).sd, Math.sqrt(2/9));
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "repeat-storyboard-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const app = "daylo";
  const dev = {group:"dev", id:"open", to:"/list", file:"page.tsx", line:2, column:1};
  const holdout = {...dev,group:"holdout",id:"disabled", change:false};
  const truth = {app, revision:"rev", inputs:"inputs", cases:[dev,holdout]};
  function save(rep, name, data) {
    const dir = join(root,String(rep));
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,app + "-" + name + ".json"), JSON.stringify(data));
  }
  save("reference","truth",truth);
  for (const rep of [1,2,3]) {
    save(rep,"truth",truth);
    for (const phase of ["before","final"]) {
      const checked = {status:"checked",source:"page.tsx:2:1",element:true,address:"/list",distinct:true};
      save(rep,phase,{app, revision:truth.revision, inputs:truth.inputs, browser:"test", viewport:{width:390,height:844},
        engine:phase, head:"head", phase, required:1, missingPaths:[],rows:[
          {...dev, ...checked, address:phase==="before" && rep===2 ? "/wrong" : "/list"},
          {...holdout, ...checked, distinct:false, ...(rep===3 ? {status:"indeterminate",reason:"unavailable"} : {})},
        ]});
    }
  }
  return {root,save,truth};
}

test("frozen observations are scored per run, split and case without counting unjudged results", t => {
  const {root} = fixture(t);
  const data = repeated(root);
  const {pairs, runs, summary:{before,final}} = data.apps.daylo.guided;
  assert.equal(pairs,3);
  assert.equal(before.all.action.f1.mean,2/3);
  assert.equal(before.dev.screen.fn.mean,1/3);
  assert.equal(before.dev.action.fp.mean,1/3);
  assert.equal(final.dev.action.f1.min,1);
  assert.equal(final.holdout.action.f1.n,0);
  assert.equal(final.holdout.action.disagreement.comparable,1);
  assert.equal(final.holdout.action.disagreement.allRuns,0);
  assert.deepEqual(before.all.action.disagreement.ids,["open"]);
  assert.equal(before.all.source.disagreement.different,0);
  assert.equal(runs[2].final.scores.all.indeterminate,1);
  assert.equal(runs[2].final.issues[0].reason,"unavailable");
  assert.equal(data.apps.daylo.stored.pairs,0);
  assert.match(markdown(data),/직접 관찰 · 3\/3쌍/);
});

test("missing or altered pairs stay in the report, without substituting other runs", t => {
  const {root,save,truth} = fixture(t);
  rmSync(join(root,"1","daylo-final.json"));
  save(2,"truth",{...truth,revision:"other"});
  const {pairs,runs,summary} = repeated(root).apps.daylo.guided;
  assert.equal(pairs,1);
  assert.deepEqual(runs.map(r=>r.rep),[1,2,3]);
  assert.match(runs[0].error,/missing daylo-final/);
  assert.match(runs[1].error,/truth mismatch/);
  assert.equal(summary.before.all.action.f1.n,1);
  assert.equal(summary.before.all.action.disagreement.rate,null);
});

test("stored click disagreement counts duplicates and missing edges even if only one run records them", () => {
  const run = click => {
    const scores = {collected:Number(Boolean(click.length)),click:edges([{observations:click}])};
    return {outcomes:{id:{group:"dev",click}},scores:{all:scores,dev:scores,holdout:{click:edges([])}}};
  };
  const trials = [["correct"],["correct","correct"],[]].map((click,i)=>({rep:i+1,before:run(click),final:run(["correct"])}));
  const {summary:{before,final}} = aggregate(trials,"stored");
  assert.equal(before.all.click.precision.n,2);
  assert.equal(before.all.click.fp.mean,1/3);
  assert.equal(before.all.click.fn.mean,1/3);
  assert.equal(before.dev.click.disagreement.rate,1);
  assert.equal(final.dev.click.disagreement.rate,0);
  assert.equal(before.holdout.click.disagreement.rate,null);
});

test("only documented Markdown changes outside the app may explain revision drift", async () => {
  const { verifyRevision } = await import("../examples/accuracy/manifest-score.mjs");
  const git = (...args) => args[0] === "rev-parse" ? "new" : args[0] === "status" ? "" : "docs/team/progress.md\0";
  assert.throws(() => verifyRevision(git,"old"));
  assert.deepEqual(verifyRevision(git,"old",true), {revision:"old", head:"new", docs:["docs/team/progress.md"]});
  for (const file of ["src/file.ts","apps/README.md","docs/test.js","package-lock.json"]) {
    assert.throws(() => verifyRevision((...args) => args[0] === "diff" ? file + "\0" : git(...args),"old",true));
  }
});

test("unfinished documentation edits are reported separately and source edits still stop comparison", async () => {
  const { verifyRevision } = await import("../examples/accuracy/manifest-score.mjs");
  const state = path => command => command === "status" ? " M " + path + "\0" : "same";
  assert.throws(() => verifyRevision(state("docs/note.md"),"same"));
  assert.deepEqual(verifyRevision(state("docs/note.md"),"same",true).workingDocs,["docs/note.md"]);
  assert.throws(() => verifyRevision(state("src/index.tsx"),"same",true));
  assert.throws(() => verifyRevision(state("docs/note.md\0 M src/index.tsx"),"same",true));
});
