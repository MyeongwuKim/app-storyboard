import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeCapture } from "../packages/cli/dist/merge-capture.js";
import { coverageReport } from "@app-storyboard/core/exploration-stats";

const viewport = { width: 390, height: 844 };
const url = "http://127.0.0.1:54321/list";
const time = "2026-12-01T00:00:00.000Z";
const point = (screenId = "s", stateId = "initial") => ({ screenId, instanceId: "i", stateId });
function page(id, address, fingerprint) {
  return { id, pathname: new URL(address).pathname, title: id, instances: [{
    id: "i", url: address, initialStateId: "initial", states: [{
      id: "initial", url: address, fingerprint, elements: [{ id: "open", name: "Open" }],
      capture: { ...viewport, kind: "viewport", file: "captures/" + id + ".png", capturedAt: time },
      readiness: { status: "ready", reasons: [], timedOut: false },
    }],
  }] };
}
const event = { id: "control", from: point(), root: url, elementId: "open", name: "Open" };
function run() {
  return { schemaVersion: 1, startUrl: url, startedAt: time, finishedAt: time, projectPath: "/project",
    viewport, session: "guest", isolatedExploration: true, screens: [page("s", url, "first")], transitions: [],
    routeInventory: { paths: ["/list", "/list/:id"], hash: false },
    candidates: [{ url: url + "/1", label: "Entry", reason: "Not visited", links: [{from: point(), label: "Open"}] }],
    exploration: { maxNodes: 4, usedNodes: 1, remainingNodes: 3, skippedScreens: 1, skippedActions: 1,
      events: [{ ...event, status: "failed", cause: "selector" }] } };
}
function fresh() {
  const r = run();
  r.screens = [page("s", url + "/1", "entry"), page("other", url, "first")];
  const click = { from: point("other"), to: point(), elementId: "open", trigger: "element-click" };
  r.transitions.push(click);
  r.exploration.events = [{ ...event, id: "new-id", from: click.from, to: click.to, status: "verified" },
    { ...event, status: "discovered" }];
  return r;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "merge-capture-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const add = async (r, scope = "a".repeat(64)) => {
    const dir = await mkdtemp(join(root, "input-"));
    await mkdir(join(dir, "captures"));
    for (const state of r.screens.flatMap(s => s.instances.flatMap(i => i.states)))
      await writeFile(join(dir, state.capture.file), state.fingerprint);
    await writeFile(join(dir, "result.json"), JSON.stringify(r));
    await writeFile(join(dir, ".capture-scope"), scope);
    return dir;
  };
  return {root,add,base:await add(run())};
}
async function read(dir, file = "result.json") {
  return JSON.parse(await readFile(join(dir, file), "utf8"));
}

test("a selected click merges into the existing control, retains images and regenerates trace exactly once", async t => {
  const {root,base,add} = await fixture(t);
  const delta = await add(fresh());
  const map = [];
  const output = await mergeCapture(base, delta, root, (from,to) => map.push([from,to]));
  const merged = await read(output);
  assert.deepEqual(await read(base), run());
  assert.deepEqual(await read(delta), fresh());
  assert.equal(merged.screens.length, 2);
  assert.equal(merged.transitions.length, 1);
  const edge = merged.transitions[0];
  assert.deepEqual(edge.from, point());
  assert.notDeepEqual(edge.to, point());
  assert.deepEqual(map.find(([p]) => p.screenId === "s")[1], edge.to);
  const rows = merged.exploration.events;
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map(e=>e.id)).size, 2);
  assert.equal(rows[0].id, event.id);
  assert.equal(rows[0].status, "verified");
  assert.deepEqual(rows[0].to, edge.to);
  assert.equal(rows[0].cause, undefined);
  assert.deepEqual((await read(output, "analysis-trace.json")).events[0].evidence, [0]);
  assert.equal(coverageReport(merged).routes.done, 2);
  assert.equal(merged.candidates.length, 0);
  for (const s of merged.screens) {
    const state = s.instances[0].states[0];
    assert.equal(await readFile(join(output, state.capture.file), "utf8"), state.fingerprint);
  }
  const again = await read(await mergeCapture(output, delta, root));
  for (const prop of ["screens", "transitions", "exploration"]) assert.deepEqual(again[prop], merged[prop]);
});

test("unready and direct visits cannot promote a failed click or remove its unvisited target", async t => {
  const {root,base,add} = await fixture(t);
  const bad = fresh();
  bad.screens[0].instances[0].states[0].readiness.status = "timeout";
  const unchanged = await read(await mergeCapture(base,await add(bad),root));
  assert.equal(unchanged.screens.length,1);
  assert.equal(unchanged.transitions.length,0);
  assert.equal(unchanged.exploration.events[0].status,"failed");
  assert.equal(unchanged.candidates.length,1);
  const direct = fresh();
  direct.transitions[0].trigger = "direct-url";
  const merged = await read(await mergeCapture(base,await add(direct),root));
  assert.equal(merged.exploration.events[0].status,"failed");
  assert.equal(coverageReport(merged).activity.verifiedTransitions,0);
});

test("query values are part of frame identity even with identical visible content", async t => {
  const {root,base,add} = await fixture(t);
  const delta = run();
  delta.screens = [page("s", url + "?origin=inbox", "first")];
  const merged = await read(await mergeCapture(base,await add(delta),root));
  assert.equal(merged.exploration.usedNodes,2);
  assert.equal(merged.exploration.events.length,2);
});

test("different scopes, roles, origins and redirected image files cannot produce a merged directory", async t => {
  const {root,base,add} = await fixture(t);
  for (const [change, scope] of [[{}, "b".repeat(64)], [{sessionRole:"OWNER"}], [{startUrl:"http://localhost/"}], [{projectPath:"/elsewhere"}]]) {
    await assert.rejects(mergeCapture(base, await add({...fresh(),...change}, scope),root));
  }
  const link = await add(fresh());
  await rm(join(link,"captures/s.png"));
  await symlink(join(base,"result.json"),join(link,"captures/s.png"));
  await assert.rejects(mergeCapture(base, link, root));
  assert.ok((await readdir(root)).every(d=>d.startsWith("input-")));
});

test("new entry anchors and goal observations replace stale unverified markers without touching old evidence", async t => {
  const {root,add} = await fixture(t);
  const base = run(), delta = fresh();
  const model = { files:1, truncated:false, unexpanded:0, ai:"off", suggestions:[], queries:[],
    goals:[{id:"g",source:{file:"A.tsx",line:1,column:1},control:"button",effect:"route",destination:"/list/1",
      reads:[],calls:[],components:[],guards:[],requires:[],reveals:[],scenario:[],alternatives:[]}] };
  base.goalGraph = {...model,observations:[{event:event.id, goal:"g",via:[], outcome:"unverified"}]};
  delta.goalGraph = {...model,observations:[{event:"new-id", goal:"g",via:[], outcome:"confirmed"}]};
  base.screens[0].instances[0].states[0].elements[0].unverified = "analysis";
  delta.startUrls = [url,url+"/1",url+"/2",url+"?token=example"];
  const out = await mergeCapture(await add(base), await add(delta),root);
  const merged = await read(out);
  assert.deepEqual(merged.startUrls, [url,url+"/1"]);
  assert.deepEqual(merged.goalGraph.observations,[{event:event.id,goal:"g",via:[],outcome:"confirmed"}]);
  assert.deepEqual(merged.screens[0],base.screens[0]);
  const stale = await read(await mergeCapture(out,await add(base),root));
  assert.deepEqual(stale.goalGraph,merged.goalGraph);
  assert.deepEqual(stale.transitions,merged.transitions);
  assert.deepEqual(stale.exploration.events,merged.exploration.events);
});
