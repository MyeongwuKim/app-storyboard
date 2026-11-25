import assert from "node:assert/strict";
import test from "node:test";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, startProject } from "./support/project.mjs";

test("keeps router, HTTP and native bridge calls distinct from observed transitions", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, useNavigate as useGo } from "react-router";
import { send } from "./bridge";
function App() {
  const go = useGo();
  function run() { go("/next"); fetch("/api/read"); send("ready"); }
  return <button onClick={run}>Continue</button>;
}
createRoot(document.getElementById("root")!).render(<BrowserRouter><App /></BrowserRouter>);`,
    "bridge.ts": `export function send(value: string) {
  window.ReactNativeWebView?.postMessage(value);
}`,
  }, { plugins: [storyboard()] });
  const run = await analyzeProject(app);
  const graph = run.manifest.screens[0].instances[0].states[0].elements[0].callGraph;
  for (const [kind, file] of [["router", "main.tsx"], ["api", "main.tsx"], ["bridge", "bridge.ts"]]) {
    const node = graph.nodes.find((call) => call.kind === kind);
    assert.equal(node.source.file, file);
    assert.ok(node.reason);
  }
  assert.ok(graph.nodes.some((call) => call.name === "send" && call.kind === "function"));
  assert.deepEqual(run.manifest.transitions, []);
});
