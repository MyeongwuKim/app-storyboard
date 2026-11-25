import assert from "node:assert/strict";
import test from "node:test";
import { analyzeProject, html, startProject } from "./support/project.mjs";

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
