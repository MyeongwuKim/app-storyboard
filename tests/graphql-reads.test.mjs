import assert from "node:assert/strict";
import test from "node:test";
import { analyzeProject, html, startProject } from "./support/project.mjs";

test("an exact simulated mutation never reaches the server, counts as a read, or discloses its variables", async t => {
  const document = "mutation Cache($id:String!) { cache(id:$id) }";
  const incoming = [];
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({
      network: { simulatedMutations: [{ url: "/graphql", operationName: "Cache", document,
        variables: {id:"local-only-key"}, json: {data:{cache:true}} }] },
      readiness: { maxWaitMs: 400, screens: [{ path:"/", requiredGraphql:["Cache"], failOnBlockedData:false }] }
    }),
    "main.tsx": `const query = ${JSON.stringify(document)};
      async function post(variables, operation = query, url = "/graphql") {
        return fetch(url, {method:"POST", headers:{"Content-Type":"application/json"},
          body:JSON.stringify({query:operation, operationName:"Cache", variables})}).then(r=>r.json());
      }
      const input = {id:"local-only-key"};
      const result=await Promise.allSettled([post(input), post({...input, extra:1}), post({id:"other"}),
        post(input,query.replace("cache(","change(")),post(input,query,"/different"),
        post(input,query+" mutation Other { other }")]);
      document.body.innerHTML = '<button>'+result.filter(x=>x.value?.data?.cache).length+' simulated</button>';`,
  }, { plugins: [{ name: "observe-local-posts", configureServer(server) {
    server.middlewares.use((request, response, next) => {
      if (request.method !== "POST") return next();
      incoming.push(request.url); response.end("{}");
    });
  } }] });
  const {manifest}=await analyzeProject(app);
  const frame=manifest.screens[0].instances[0].states[0];
  assert.deepEqual(incoming,[]);
  assert.deepEqual(frame.network.simulatedMutations,["Cache"]);
  assert.equal(frame.elements[0].name,"1 simulated");
  assert.equal(frame.network.blocked.length,5);
  assert.equal(frame.network.responses,undefined);
  assert.ok(frame.readiness.reasons.some(reason=>reason.includes("Required GraphQL read unavailable")));
  assert.ok(!JSON.stringify(manifest).includes("local-only-key"));
});

test("a simulated cache response alone cannot prove a screen transition", async t => {
  const query = "mutation Cache { cache }";
  const app = await startProject(t, {
    "index.html": `<h1>Unchanged</h1><button>Cache</button><script>
      document.querySelector("button").onclick=()=>fetch("/graphql",{method:"POST",headers:{"Content-Type":"application/json"},
        body: JSON.stringify({query:${JSON.stringify(query)},variables:{}})});
    </script>`,
    "app-storyboard.config.json": JSON.stringify({
      network: { simulatedMutations: [{ url:"/graphql", operationName:"Cache", document:query, variables:{}, json:{data:{cache:true}} }] },
      scenarios: [{ name:"Cache", startUrl:"/", steps:[{selector:"button", label:"Cache", expect:{visible:["h1"]}}] }],
    }),
  });
  const {manifest}=await analyzeProject(app);
  assert.deepEqual(manifest.scenarioChecks,{done:0,total:1});
  assert.equal(manifest.transitions.length,0);
  assert.equal(manifest.screens[0].instances[0].states.length,1);
  assert.deepEqual(manifest.screens[0].instances[0].states[0].network.simulatedMutations,["Cache"]);
});

test("allows only the registered GraphQL document and blocks writes and ambiguous operations", async (t) => {
  const document = "query Berths { berths { name } }";
  const incoming = [];
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({ network: { allowGraphqlReads: [{ url: "/graphql", operationName: "Berths", document }] } }),
    "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
function request(query, operationName) {
  return fetch("/graphql", {method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({query, operationName})});
}
await Promise.allSettled([
  request("mutation Write { create }", "Write"),
  request("query Other { other }", "Other"),
  request("query Berths { other }", "Berths"),
  request("query A { a } query B { b }"),
]);
const response = await request(${JSON.stringify(document)}, "Berths");
const data = await response.json();
createRoot(document.getElementById("root")!).render(<button>{data.data.berths[0].name}</button>);`,
  }, { plugins: [{ name: "test-graphql", configureServer(server) {
    server.middlewares.use((request, response, next) => {
      if (request.url !== "/graphql") return next();
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        incoming.push(JSON.parse(Buffer.concat(chunks)));
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ data: { berths: [{ name: "Dock 4" }] } }));
      });
    });
  } }] });
  const run = await analyzeProject(app);
  const state = run.manifest.screens[0].instances[0].states[0];
  assert.deepEqual(incoming, [{ query: document, operationName: "Berths" }]);
  assert.equal(state.elements[0].name, "Dock 4");
  assert.equal(state.network.blocked.length, 4);
  assert.ok(state.network.blocked.every(({ method, url }) => method === "POST" && url.endsWith("/graphql")));
  for (const text of ["mutations", "not registered", "could not be determined"]) {
    assert.ok(state.network.blocked.some(({ reason }) => reason.includes(text)));
  }
});
