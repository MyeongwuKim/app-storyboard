import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { capturePage } from "@app-storyboard/core/capture-page";
import { networkSettingsSchema, readinessSettingsSchema } from "@app-storyboard/core/result";
import { analyzeProject, startProject } from "./support/project.mjs";

const operation = "mutation Maintain { maintain }";
const request = query => 'fetch("/graphql", {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({query:' +
  JSON.stringify(query) + '})}).catch(()=>{})';
const content = '<main><h1>Preferences</h1><button id="expand" aria-expanded="false">Options</button></main>';
const step = { selector:"#expand", label:"Options", expect:{ visible:['button[aria-expanded="true"]'] } };

// 브라우저가 보낸 요청은 테스트 서버 경계에서도 확인한다.
async function local(t, files) {
  const writes = [];
  const app = await startProject(t, files, {plugins:[{name:"watch-test-writes", configureServer(server) {
    server.middlewares.use((req,res,next) => {
      if (req.method === "GET" || req.method === "HEAD") return next();
      writes.push(req.method);
      res.writeHead(403).end();
    });
  }}]});
  t.after(() => assert.deepEqual(writes, []));
  return app;
}

test("a blocked startup mutation stays in diagnostics without hiding a reachable local disclosure", async t => {
  const app = await local(t, {
    "index.html": content + `<script type="module">
      await ${request(operation)};
      document.querySelector("button").onclick = e => e.target.setAttribute("aria-expanded","true");
    </script>`,
    "app-storyboard.config.json": JSON.stringify({scenarios:[{name:"Expand",startUrl:"/",steps:[step]}]}),
  });
  const {manifest} = await analyzeProject(app);
  const frame = manifest.screens[0].instances[0].states[0];
  assert.deepEqual(frame.network.blocked.map(b => b.operation), ["Maintain"]);
  assert.equal(frame.readiness.status,"ready");
  assert.equal(manifest.transitions.filter(t => t.trigger === "scenario-click").length,1);
});

async function fixture(t) {
  const app = await local(t, {"index.html": content + `<script type="module">
    const path = location.pathname;
    if (path === "/error" || path.startsWith("/other")) await fetch("/theme");
    if (path === "/other") await fetch("/unavailable").catch(()=>{});
    else if (path === "/other-error") await fetch("/failed");
    else if (path === "/pages") { await fetch("/list?page=1"); await fetch("/list?page=2"); }
    else if (path === "/subscription") await ${request("subscription Stream { event }")};
    else if (path === "/mixed") await ${request("mutation Maintain { maintain } query Data { data }")};
    else if (path === "/post") await fetch("/save",{method:"POST"}).catch(()=>{});
    else if (path === "/write" || path === "/external") {
      await fetch("/theme");
      document.querySelector("button").onclick = e => {
        e.target.setAttribute("aria-expanded","true");
        if (path === "/external") fetch("http://127.0.0.1:47859/save",{method:"POST"}).catch(()=>{});
        else ${request(operation)};
      };
    } else {
      await ${request(operation)};
      if (path === "/error") document.querySelector("h1").setAttribute("role","alert");
      if (path === "/disabled") document.querySelector("button").setAttribute("aria-disabled","true");
      if (path === "/gate") document.querySelector("h1").textContent="Sign in to continue";
    }
  </script>`});
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const network = networkSettingsSchema.parse({mocks:[{url:"/list?page=1",status:503,json:{}},{url:"/list?page=2",json:{}},{url:"/theme",json:{ok:true}},{url:"/failed",status:503,json:{}}]});
  return async (path, rule={}, actions=[]) => {
    const frame = await capturePage(browser, new URL(path,app.url),app.project,network,{width:390,height:844},
      readinessSettingsSchema.parse({stableForMs:40,maxWaitMs:600,screens:[{path,...rule}]}), actions);
    assert.ok(frame.ok,frame.error?.message);
    return frame;
  };
}

test("unrelated reads cannot certify missing or failed data", async t => {
  const capture = await fixture(t);
  for (const path of ["/other","/other-error","/pages"]) {
    const frame = await capture(path);
    assert.equal(frame.readiness.status,"condition-unmet",path);
    assert.match(frame.readiness.reasons.join(" "),/unavailable|503/);
  }
});

test("a blocked save cannot prove an optimistic update even after a successful read", async t => {
  const capture = await fixture(t);
  for (const path of ["/write", "/external"]) {
    const frame = await capture(path,{failOnBlockedData:false},[step]);
    assert.equal(frame.network.blocked[0].method,"POST");
    if (path === "/write") assert.equal(frame.network.blocked[0].operation,"Maintain");
    assert.notEqual(frame.readiness.status,"ready",path);
  }
});

test("strict policies, ambiguous operations, access gates and visible errors stay blocking", async t => {
  const capture = await fixture(t);
  for (const [path,rule] of [["/strict",{failOnBlockedData:true}],["/missing",{requiredGraphql:["Missing"]}],
    ["/post"],["/subscription"],["/mixed"],["/error"],["/gate"],["/disabled"]]) {
    const frame = await capture(path,rule);
    assert.equal(frame.readiness.status,"condition-unmet",path);
    if (path === "/gate") assert.equal(frame.access,"login-required");
  }
});


test("a successful required operation cannot override visible startup errors", async t => {
  const app = await local(t, {"index.html": content + `<script type="module">
    await fetch("/theme");
    await ${request(operation)};
    document.querySelector("h1").setAttribute("role","alert");
  </script>`});
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const frame = await capturePage(browser, new URL(app.url), app.project,
    networkSettingsSchema.parse({requiredReads:[{url:"/theme"}],mocks:[{url:"/theme",json:{}}]}),
    {width:390,height:844},readinessSettingsSchema.parse({stableForMs:40,maxWaitMs:600}),[]);
  assert.equal(frame.readiness?.status,"condition-unmet");
});

test("a late required read uses the screen deadline even when the shell is already stable", async t => {
  const app = await local(t, {"index.html": content + `<script type="module">
    setTimeout(async () => {
      await fetch("/theme");
      document.querySelector("h1").textContent = "Ready";
    }, 2150);
  </script>`});
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const frame = await capturePage(browser, new URL(app.url), app.project,
    networkSettingsSchema.parse({requiredReads:[{url:"/theme"}],mocks:[{url:"/theme",json:{}}]}),
    {width:390,height:844},readinessSettingsSchema.parse({stableForMs:80,maxWaitMs:4000}),[]);
  assert.equal(frame.readiness?.status,"ready");
  assert.equal(frame.heading,"Ready");
});
