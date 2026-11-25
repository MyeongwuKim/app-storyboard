import assert from "node:assert/strict";
import test from "node:test";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, startProject } from "./support/project.mjs";

test("traces a handler returned by a hook through a Zustand selector and state update", async (t) => {
  const app = await startProject(t, {
    "index.html": html,
    "main.tsx": `import React from "react";
import { createRoot } from "react-dom/client";
import { create as makeStore } from "zustand";
const usePreferences = makeStore((set) => ({
  toggle: () => set({ on: true }), on: false,
}));
const field = "toggle";
function useToggle() {
  const toggle = usePreferences((state) => state.toggle);
  const unknown = usePreferences((state) => state[field]);
  return function activate() { toggle(); unknown(); };
}
function App() {
  const activate = useToggle();
  return <button onClick={activate}>Preferences</button>;
}
createRoot(document.getElementById("root")!).render(<App />);`,
  }, { plugins: [storyboard()] });
  const run = await analyzeProject(app);
  const graph = run.manifest.screens[0].instances[0].states[0].elements[0].callGraph;
  assert.ok(graph.nodes.some((node) => node.kind === "hook" && node.name === "useToggle"));
  assert.ok(graph.nodes.some((node) => node.kind === "store-action" && node.name === "toggle"));
  assert.ok(graph.nodes.some((node) => node.kind === "state-update" && node.name === "set"));
  assert.ok(graph.nodes.some((node) => node.kind === "boundary" && /Zustand/.test(node.reason)));
  assert.ok(graph.edges.some((edge) => edge.relation === "returns-handler"));
  assert.deepEqual(run.manifest.transitions, []);
});
