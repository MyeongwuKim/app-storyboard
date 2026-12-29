import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { networkSettingsSchema } from "@app-storyboard/core/result";
import { resolveEntry, validEntry, explainEntry, explainDynamicEntries } from "@app-storyboard/core/target-entry";

const origin = "http://localhost:5173";
const inventory = { paths: ["/", "/login", "/posts", "/posts/:postId", "/posts/new", "/week/:date", "/week/:date/task/:taskId"], hash: false };
const settings = (mocks = [], graphqlMocks = []) => networkSettingsSchema.parse({mocks, graphqlMocks});
function run(path = "/", attributes = {}) {
  const url = origin + path;
  return { startUrl: url, session: "storage-state", routeInventory: inventory,
    screens: [{ instances: [{ initialStateId: "one", states: [{ id: "one", url,
      readiness: {status:"ready"}, elements: [], network: {missingRequired:[], blocked:[]}, ...attributes }] }] }] };
}
const mock = (path, operation, collection = "populated") => ({
  source:"mock", url:origin+path, operation, outcome:"ok", collection, status:200, read: operation ? "graphql" : "http",
});
const network = (...responses) => ({ responses, blocked:[], missingRequired:[] });

test("REST article requires a rendered title, route specificity, and a read for that record", () => {
  const rules = settings([{url:"/api/posts", json:[{id:"new",title:"Create"}, {id:9,title:"Rivers"}]},
    {url:"/api/posts/9",json:{id:9,title:"Rivers"}}]);
  const start = run("/posts", {elements:[{ href: origin+"/posts/new" }, {href:origin+"/posts/9?view=grid"}]});
  const entry = resolveEntry(start, "/posts/:postId", rules);
  assert.equal(entry.url, origin+"/posts/9?view=grid");
  const candidate = run("/posts/9?view=grid", {heading:"Rivers", network:network(mock("/api/posts/9"))});
  assert.equal(validEntry(entry,candidate),true);
  for (const url of ["/posts/9","/login","/posts/10?view=grid"]) {
    assert.ok(explainEntry(entry,run(url)));
  }
  for (const changed of [{heading:"Not found"},{network:network(mock("/api/other"))},
    {network:network(mock("/api/posts/9",undefined,"empty"))},{access:"login-required"},{readiness:{status:"timeout"}}]) {
    const bad = structuredClone(candidate);
    Object.assign(bad.screens[0].instances[0].states[0],changed);
    assert.equal(validEntry(entry,bad),false);
  }
});

test("calendar and nested ids stay within one real record; empty and malformed days cannot open", () => {
  const rules = (days) => settings([], [{url:"/graphql", operationName:"Week",
    document:"query Week { days { date tasks { id title } } }", json:{data:{days}}}]);
  const nested = "/week/:date/task/:taskId";
  const filled = rules([{date:"2026-02-31",tasks:[{id:9,title:"Invalid"}]},
    {date:"2026-11-07",tasks:[]},{date:"2026-11-08",tasks:[{id:7,title:"Dance"}]}]);
  const entry = resolveEntry(run(),nested,filled);
  assert.equal(entry.url,origin+"/week/2026-11-08/task/7");
  assert.equal(validEntry(entry,run("/week/2026-11-08/task/7",{heading:"Dance",network:network(mock("/graphql","Week"))})),true);
  assert.equal(resolveEntry(run(),nested,rules([{date:"2026-11-09",tasks:[]},{tasks:[{id:7}]}])).url,undefined);
  assert.equal(resolveEntry(run(),"/week/:date",rules([])).url,undefined);
  assert.equal(resolveEntry(run(),"/week/:date",filled).url,origin+"/week/2026-11-08");
});

test("guest login remains separate and a protected landing is never credited for it", () => {
  const login=resolveEntry(run(),"/login",settings());
  assert.equal(login.needsGuest,true);
  assert.equal(validEntry(login,run("/login")),false);
  assert.equal(validEntry(login,{...run("/login"),session:"guest"}),true);
  assert.equal(validEntry(login,{...run("/posts"),session:"guest"}),false);
});

test("unsupported JSX capabilities are not silently treated as a usable direct entry", t => {
  const dir=mkdtempSync(join(tmpdir(),"target-entry-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,"Root.tsx"),'const root = api.supported && <Panel open={() => navigate("/posts/new")} />');
  const first = run();
  first.componentGraph={ components:[{ calls:[{ source:{file:"Root.tsx",line:1,column:31}, guards:["api.supported"] }] }] };
  const entry=resolveEntry(first,"/posts/new",settings(),dir);
  assert.equal(entry.url,undefined);
  assert.match(entry.reason,/supported/);
});

test("invalid, sensitive and unrelated parameters are never used", () => {
  for(const id of ["..","a/b","?token=abc","a%2fb","a@b.com","new"]) {
    assert.equal(resolveEntry(run(),"/posts/:postId",settings([{url:"/api/posts",json:[{id,title:"Rivers"}]}])).url,undefined);
  }
  assert.equal(resolveEntry(run(),"/posts/:postId",settings([{url:"/api/users",json:[{id:12,title:"Rivers"}]}])).url,undefined);
  assert.equal(resolveEntry(run(),"//outside.example/",settings()).url,undefined);
});

test("nested detail can load its own read only when its parent contains the same id and label", () => {
  const nested = "/week/:date/task/:taskId";
  const rules = id => settings([], [
    {url:"/graphql",operationName:"Week",document:"query Week { days { date tasks { id title } } }",
      json:{data:{days:[{date:"2026-11-08",tasks:[{id:7,title:"Dance"}]}]}}},
    {url:"/graphql",operationName:"Task",document:"query Task($id:Int!){ task(id:$id) {id title} }",variables:{id},
      json:{data:{task:{id,title:"Dance"}}}},
  ]);
  const detail = run("/week/2026-11-08/task/7",{heading:"Dance",network:network(mock("/graphql","Task"))});
  assert.equal(validEntry(resolveEntry(run(),nested,rules(7)),detail),true);
  assert.equal(validEntry(resolveEntry(run(),nested,rules(8)),detail),false);
});

test("a duplicate title cannot identify the selected GraphQL variable or REST query", () => {
  for (const isGraph of [true,false]) {
    const rules = isGraph ? settings([], [7,8].map(id=>({url:"/graphql",operationName:"Post",
      document:"query Post($id:Int!){ post(id:$id) {id title} }",variables:{id},
      json:{data:{post:{id,title:"Same"}}}}))) : settings([7,8].map(id=>({url:"/api/posts?id="+id,json:{id,title:"Same"}})));
    const first = run("/posts",{elements:[{href:origin+"/posts/7"}]});
    const entry = resolveEntry(first, "/posts/:postId", rules);
    const response = isGraph ? mock("/graphql","Post") : mock("/api/posts");
    assert.equal(validEntry(entry,run("/posts/7",{heading:"Same",network:network(response)})),false);
  }
});

test("a date-only heading is insufficient for a day containing a named task", () => {
  const rules = settings([], [{url:"/graphql", operationName:"Week",
    document:"query Week { days { date tasks { id title } } }", json:{data:{days:[
      {date:"2026-11-08",tasks:[{id:7,title:"Dance"}]},
    ]}}}]);
  const entry=resolveEntry(run(),"/week/:date",rules);
  const date=run("/week/2026-11-08",{heading:"2026-11-08",network:network(mock("/graphql","Week"))});
  assert.equal(validEntry(entry,date),false);
  date.screens[0].instances[0].states[0].elements.push({name:"Dance"});
  assert.equal(validEntry(entry,date),true);
});

test("selected branches validate their actual dynamic destination, not the first available item", () => {
  const profiles = settings([{url:"/api/posts",json:[{id:1,title:"First"},{id:2,title:"Second"}]}]);
  const first = run("/posts/1", {fingerprint:"preserved"});
  const destination = run("/posts/2?tab=notes", {heading:"Second", network:network(mock("/api/posts"))});
  const candidate = structuredClone(first);
  candidate.screens.push(...destination.screens, ...run("/posts/new").screens);
  assert.equal(explainDynamicEntries(first,candidate,profiles),undefined);
  const state=destination.screens[0].instances[0].states[0];
  state.heading="First";
  assert.ok(explainDynamicEntries(first,candidate,profiles));
  state.heading="Second";
  state.url=origin+"/posts/3";
  assert.ok(explainDynamicEntries(first,candidate,profiles));
  state.url=origin+"/posts/2";
  candidate.screens[0].instances[0].states[0].fingerprint="new";
  assert.ok(explainDynamicEntries(first,candidate,profiles));
});

test("hash route parameters retain the original shell and reject a different one", () => {
  const profiles = settings([{url:"/api/posts",json:[{id:2,title:"Second"}]}]);
  const first = run("/app/?desktop=1#/posts");
  first.routeInventory={...inventory,hash:true};
  const expected=resolveEntry(first,"/posts/:postId",profiles);
  assert.equal(expected.url,origin+"/app/?desktop=1#/posts/2");
  const result=run("/app/?desktop=1#/posts/2",{heading:"Second",network:network(mock("/api/posts"))});
  result.routeInventory=first.routeInventory;
  assert.equal(validEntry(expected,result),true);
  result.screens[0].instances[0].states[0].url=origin+"/other/#/posts/2";
  assert.equal(validEntry(expected,result),false);
  assert.ok(explainDynamicEntries(first,result,profiles));
});
