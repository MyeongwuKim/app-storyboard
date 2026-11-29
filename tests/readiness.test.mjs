import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, openViewer, startProject } from "./support/project.mjs";

test("waits for the same configured visible content, text and loading removal after entry and click", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({ readiness: { screens: [{
      path: "/", visible: ["#result"], hidden: [".loading"], text: ["Ready content"], maxWaitMs: 1200,
    }] } }),
    "ui.css": `.ready { animation: reveal .14s step-end both; }
.loading { animation: conceal .14s step-end both; }
@keyframes reveal { from { visibility:hidden } to { visibility:visible } }
@keyframes conceal { from { visibility:visible } to { visibility:hidden } }`,
    "main.tsx": `import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import "./ui.css";
function App() {
  const [open,setOpen] = useState(false);
  return <main><button aria-haspopup="dialog" onClick={() => setOpen(true)}>Open</button>
    <div key={open ? "dialog" : "initial"}>
      <div className="loading">Loading</div><h1 id="result" className="ready">Ready content</h1>
      {open && <button>Dialog revealed</button>}
    </div></main>;
}
createRoot(document.getElementById("root")!).render(<App />);`,
  }, { plugins: [storyboard()] });
  const result = await analyzeProject(app);
  const states = result.manifest.screens[0].instances[0].states;
  assert.equal(states.length, 2);
  assert.ok(states.every(({ readiness }) => readiness.status === "ready"));
  assert.ok(states[1].elements.some(({ name }) => name === "Dialog revealed"));
});

test("captures unfinished and failed renders and reports a same-origin sign-in redirect", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({ readiness: { maxWaitMs: 420, screens: [
      { path: "/loading", visible: ["#done"], hidden: ["#loading"] },
    ] } }),
    "ui.css": `.moving { animation: move .19s linear infinite alternate; }
@keyframes move { from { transform:translateX(0) } to { transform:translateX(140px) } }`,
    "main.tsx": `import React from "react";
import {createRoot} from "react-dom/client";
import "./ui.css";
const path = location.pathname;
if (path === "/broken") throw new Error("Fixture rendering error");
createRoot(document.getElementById("root")!).render(path === "/loading"
  ? <p id="loading">Still loading</p>
  : path === "/moving" ? <h1 className="moving">Moving</h1> : <h1>Sign in</h1>);`
  }, { plugins: [{ name: "navigation-fixture", configureServer(server) {
    server.middlewares.use((request, response, next) => {
      if (request.url === "/private") response.writeHead(302, { Location: "/login" }).end();
      else if (request.url === "/missing") response.writeHead(404).end();
      else next();
    });
  } }] });
  const result = await analyzeProject(app, "--start-url", "/loading", "--start-url", "/moving", "--start-url", "/broken", "--start-url", "/missing", "--start-url", "/private");
  const state = (path) => result.manifest.screens.find((screen) => screen.pathname === path)?.instances[0].states[0];
  assert.equal(state("/loading").readiness.status, "condition-unmet");
  assert.ok(state("/loading").readiness.timedOut && state("/loading").capture.file);
  assert.equal(state("/moving").readiness.status, "timeout");
  assert.match(state("/broken").readiness.reasons.join(" "), /Fixture rendering error/);
  assert.equal(state("/broken").readiness.status, "render-failed");
  assert.equal(state("/missing"), undefined);
  assert.ok(state("/login"), JSON.stringify(result.manifest.diagnostics));
  assert.equal(state("/login").readiness.status, "ready");
  assert.ok(result.manifest.diagnostics.some(({ code }) => code === "http-error"));
  assert.ok(result.manifest.diagnostics.some(({ code, url, destination }) => code === "redirect" && url.endsWith("/private") && destination.endsWith("/login")));

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(await openViewer(t, result.directory));
  await page.getByText("Exploration diagnostics", { exact: true }).click();
  await page.getByText(/HTTP 302 redirected/).waitFor();
  await page.getByText("Exploration diagnostics", { exact: true }).click();
  await page.getByRole("button", { name: "Open screen /loading", exact: true }).click();
  const details = page.getByLabel("Screen details");
  await details.getByRole("button", { name: "Information", exact: true }).click();
  await details.getByText(/condition-unmet.*Wait expired/).waitFor();
});

test("keeps navigation-only captures, blocked render scripts and unavailable screen data out of ready states", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
if (location.pathname === "/missing-script") {
  const script = document.createElement("script");
  script.src = "/not-a-project-resource.js";
  document.head.append(script);
}
if (location.pathname === "/missing-data") fetch("/test-feed").catch(() => {});
createRoot(document.getElementById("root")!).render(<>
  {location.pathname !== "/" && <main><h1>Framed content</h1></main>}
  <nav aria-label="Bottom tabs"><a href="/">Home</a><a href="/missing-script">More</a></nav>
</>);`,
    "app-storyboard.config.json": JSON.stringify({ readiness: { maxWaitMs: 350 } }),
  });
  const result = await analyzeProject(app, "--start-url", "/", "--start-url", "/missing-script", "--start-url", "/missing-data");
  const [shell, broken, noData] = result.manifest.screens.map((screen) => screen.instances[0].states[0]);
  assert.match(shell.readiness.reasons.join(" "), /outside navigation/);
  assert.equal(shell.readiness.status, "condition-unmet");
  assert.equal(broken.readiness.status, "render-failed");
  assert.match(broken.network.renderFailures[0], /not-a-project-resource/);
  assert.equal(noData.readiness.status, "condition-unmet");
  assert.match(noData.readiness.reasons.join(" "), /GET \/test-feed/);
  assert.equal(result.manifest.transitions.length, 0);
});
