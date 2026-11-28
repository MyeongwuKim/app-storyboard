import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { restrictCaptureRequests } from "../packages/core/dist/request-policy.js";
import { analyzeProject, html, startProject } from "./support/project.mjs";

test("cancels in-flight route cleanup at capture teardown and blocks new requests", async () => {
  const start = new URL("http://127.0.0.1:5173/");
  let handle;
  const context = { routeWebSocket() {}, route(_pattern, callback) { handle = callback; } };
  const policy = await restrictCaptureRequests(context, {}, start, process.cwd(), {
    mocks: [], allowReads: [{ url: "/poll", method: "GET" }], requiredReads: [], graphqlMocks: [], allowGraphqlReads: [],
  });
  const disposing = Promise.withResolvers();
  const disposed = Promise.withResolvers();
  const route = {
    request: () => ({ url: () => start.href + "poll", resourceType: () => "fetch", method: () => "GET" }),
    fetch: async () => ({ status: () => 200, dispose: () => { disposing.resolve(); return disposed.promise; } }),
    fulfill: async () => undefined,
  };
  const running = handle(route);
  await disposing.promise;
  policy.prepareClose();
  disposed.reject(new Error("apiResponse.dispose: Target page, context or browser has been closed"));
  await running;
  let aborted = false;
  await handle({ abort: async () => { aborted = true; } });
  assert.ok(aborted);
});

test("renders apps that import scoped Vite-optimized dependencies", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
import { Position } from "@xyflow/react";
createRoot(document.getElementById("root")!).render(<button>{Position.Left}</button>);`,
  }, { optimizeDeps: { include: ["@xyflow/react"] } });

  const run = await analyzeProject(app);
  const state = run.manifest.screens[0].instances[0].states[0];
  assert.equal(state.readiness.status, "ready");
  assert.deepEqual(state.elements.map(({ name }) => name), ["left"]);
});

test("renders explicit test reads and mocks without sending blocked browser data requests", async (t) => {
  const externalHits = [];
  const external = createServer((request, response) => { externalHits.push(request.url); response.end("unexpected"); });
  external.listen(0, "127.0.0.1");
  await once(external, "listening");
  t.after(() => new Promise((resolve) => external.close(resolve)));
  const outside = "http://127.0.0.1:" + external.address().port + "/production";
  const hits = [];
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({ network: {
      mocks: [{ url: "/mock", json: { name: "Mock contents" } }],
      allowReads: [{ url: "/read" }, { url: "/mock" }],
      requiredReads: [{ url: "/read" }, { url: "/mock" }, { url: "/unlisted" }],
    } }),
    "main.tsx": `import React,{useState,useEffect} from "react";
import {createRoot} from "react-dom/client";
function App() {
  const [read, setRead] = useState("loading"), [mock,setMock] = useState("loading");
  useEffect(() => {
    fetch("/read").then(r=>r.json()).then(data=>setRead(data.name));
    fetch("/mock").then(r=>r.json()).then(data=>setMock(data.name));
    fetch("/unlisted").catch(()=>{});
    fetch("/read", {method:"POST"}).catch(()=>{});
    fetch(${JSON.stringify(outside)}).catch(()=>{});
    navigator.serviceWorker.register("/sw.js").catch(()=>{});
  }, []);
  return <section><button>{read}</button><button>{mock}</button></section>;
}
createRoot(document.getElementById("root")!).render(<App />);`,
    "sw.js": 'self.addEventListener("fetch", () => {});',
  }, { plugins: [{ name: "isolated-test-api", configureServer(server) {
    server.middlewares.use((request, response, next) => {
      if (!["/read", "/mock", "/sw.js", "/unlisted"].includes(request.url)) return next();
      hits.push([request.method, request.url]);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ name: "Allowed test contents" }));
    });
  } }] });
  const run = await analyzeProject(app);
  const state = run.manifest.screens[0].instances[0].states[0];
  assert.deepEqual(state.elements.map(({ name }) => name), ["Allowed test contents", "Mock contents"]);
  assert.deepEqual(hits, [["GET", "/read"]]);
  assert.deepEqual(externalHits, []);
  assert.deepEqual(state.network.missingRequired.map((url) => new URL(url).pathname), ["/unlisted"]);
  assert.deepEqual(state.network.blocked.map(({ method, url, reason }) => [method, new URL(url).pathname, Boolean(reason)]).sort(),
    [["GET", "/production", true], ["GET", "/unlisted", true], ["POST", "/read", true]]);
});
