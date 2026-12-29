import assert from "node:assert/strict";
import test from "node:test";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, startProject } from "./support/project.mjs";

test("isolated capture verifies a simple reducer and never probes a reducer with unconfirmed side effects", async t => {
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({
      isolatedExploration: true, maxNodes: 6, readiness: { stableForMs: 70, maxWaitMs: 900 },
    }),
    "main.tsx": `import React from "react";
      import { createRoot } from "react-dom/client";
      import { BrowserRouter, Link } from "react-router";
      function useControls() {
        const [,set] = React.useState(false);
        function open() { set(true); }
        return { open };
      }
      function App() {
        const controls = useControls();
        controls.open = () => sessionStorage.setItem("example", "modified");
        const [expanded, show] = React.useReducer((previous, next) => next, false);
        const [value, change] = React.useReducer((previous, next) => {
          sessionStorage.setItem("example", "should never run");
          return next;
        }, false);
        return <main><h1>Editor</h1>
          <Link to="/unsafe" onClick={controls.open}>Unconfirmed hook</Link>
          {!expanded && <button onClick={() => show(true)}>Expand</button>}
          {expanded && <h2>Details</h2>}
          <button aria-expanded={value} onClick={() => change(true)}>Unconfirmed widget</button>
          <Link to="/other" onClick={() => change(true)}>Unconfirmed link</Link>
        </main>;
      }
      createRoot(document.getElementById("root")).render(<BrowserRouter><App/></BrowserRouter>);`,
  }, { plugins: [storyboard()] });
  const { manifest } = await analyzeProject(app);
  assert.deepEqual(manifest.transitions.map(t => t.label), ["Expand"]);
  const blocked = manifest.exploration.events.filter(e => e.name.startsWith("Unconfirmed"));
  assert.deepEqual([...new Set(blocked.map(e => e.name))].sort(), ["Unconfirmed hook", "Unconfirmed link", "Unconfirmed widget"]);
  assert.ok(blocked.every(e => e.status === "blocked" && e.cause === "safety" && !e.traversal));
});
