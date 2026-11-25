import assert from "node:assert/strict";
import test from "node:test";
import { storyboard } from "@app-storyboard/vite-plugin";
import { analyzeProject, html, startProject } from "./support/project.mjs";

const header = `import React,{useState} from "react"; import {createRoot} from "react-dom/client";`;
const mount = 'createRoot(document.getElementById("root")!).render(<App/>);';
const toggle = '<button role="tab" onClick={() => setOpen(true)}>Open</button>';

test("does not bypass a known customized anchor or native ancestor listener", async (t) => {
  const app = await startProject(t, {
    "index.html": html.replace("<div", '<body onmouseup="localStorage.setItem(\'touched\',\'1\')"><div'),
    "main.tsx": header + `
function App() { const [open,setOpen] = useState(false);
return <main>${toggle}<a href="/unobserved" onClick={(event) => event.preventDefault()}>Handled link</a>
{open && <h1>Open</h1>}</main>; }
` + mount,
  }, { plugins: [storyboard()] });
  const result = await analyzeProject(app);
  assert.equal(result.manifest.screens.length, 1);
  const instance = result.manifest.screens[0].instances[0];
  assert.equal(instance.states.length, 1);
  assert.match(instance.states[0].elements[0].skip, /enclosing interaction/i);
  assert.equal(instance.states[0].elements[1].directBlocked, true);
  assert.deepEqual(result.manifest.transitions, []);
});

test("rejects click-triggered lazy initializers even when the same function is also a JSX handler", async (t) => {
  const app = await startProject(t, { "index.html": html, "main.tsx": header + `
function mutate() { localStorage.setItem("unexpected","yes"); return 1; }
function Child() { const [x] = useState(mutate); return <h1>{x}</h1>; }
function App() { const [open,setOpen] = useState(false);
return <main>${toggle}<button onClick={mutate}>Details</button>{open && <Child/>}</main>; }
` + mount }, { plugins: [storyboard()] });
  const run = await analyzeProject(app);
  const instance = run.manifest.screens[0].instances[0];
  assert.equal(instance.states.length, 1);
  assert.match(instance.states[0].elements[0].skip, /useState/);
});

test("retains the actual UI reached by a route click even when that address was a seed", async (t) => {
  const app = await startProject(t, { "index.html": html, "main.tsx": header + `
import {BrowserRouter,Routes,Route,useNavigate} from "react-router";
function Layout() {
  const [open,setOpen] = useState(false), go = useNavigate();
  return <main>${toggle}<button onClick={() => go("/next")}>Go</button>
    {open && <button>Inspection notes</button>}
    <Routes><Route path="/" element={<h1>Home</h1>}/><Route path="/next" element={<h1>Next</h1>}/></Routes>
  </main>;
}
function App() { return <BrowserRouter><Layout/></BrowserRouter>; }
` + mount }, { plugins: [storyboard()] });
  const run = await analyzeProject(app, "--start-url", "/next", "--start-url", "/");
  const next = run.manifest.screens.find(({ pathname }) => pathname === "/next");
  const home = run.manifest.screens.find(({ pathname }) => pathname === "/");
  const states = next.instances[0].states;
  assert.ok(states.length >= 2);
  const branch = home.instances[0].states.find(({ label }) => label === "Open");
  const move = run.manifest.transitions.find(({ from, to }) => from.screenId === home.id && from.stateId === branch.id && to.screenId === next.id);
  const outcome = states.find(({ id }) => id === move.to.stateId);
  assert.ok(outcome.elements.some(({ name }) => name === "Inspection notes"));
});

test("retains an incomplete click frame and handles duplicate readiness selectors", async (t) => {
  const path = "/";
  const app = await startProject(t, {
    "index.html": html,
    "app-storyboard.config.json": JSON.stringify({ readiness: { maxWaitMs: 450, screens: [{ path, hidden: [".loading"] }] } }),
    "main.tsx": header + `
function App() { const [open,setOpen] = useState(false);
return <main>${toggle}<div hidden className="loading" />{open && <div className="loading" role="progressbar">Loading</div>}</main>; }
` + mount,
  }, { plugins: [storyboard()] });
  const run = await analyzeProject(app);
  const [initial, partial] = run.manifest.screens[0].instances[0].states;
  assert.equal(initial.readiness.status, "ready");
  assert.equal(partial.readiness.status, "condition-unmet");
  assert.ok(partial.capture.file);
});
