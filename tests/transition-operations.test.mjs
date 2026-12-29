import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { resolveCaptureOptions } from "../packages/cli/dist/config.js";
import { dataTargetsFromGraph } from "../packages/cli/dist/data-discovery.js";
import { capturePlan } from "../packages/cli/dist/plan-execution.js";
import { prepareTransitionGraph } from "../packages/cli/dist/transition-plan.js";
import { startProject } from "./support/project.mjs";

const descriptions = ["Set open to true.", "Mount the local card with its close callback."];
const expect = value => ({ visible: [], hidden: [], text: [value] });
function fixture(projectPath, operations) {
  const shared = { group: null, requiresAuth: false, preconditions: [], evidence: [] };
  const plan = { schemaVersion: 1, projectPath, app: { summary: "", stack: [], devScript: null },
    inventory: { skillHash: "", fingerprint: "", files: [] }, scenarios: [], fixtures: [], diagnostics: [],
    targets: [
      { ...shared, id: "home", title: "Home", kind: "route", group: null, parentId: null, path: "/", expect: expect("Home") },
      { ...shared, id: "card", title: "Card", kind: "overlay", parentId: "home", path: null, expect: expect("New card") },
    ] };
  const scenario = { id: "open", startUrl: "/", requiresAuth: false, steps: [
    { targetId: "card", selector: "#open", label: "Open card", expect: { ...expect("New card"), url: null } },
  ] };
  return prepareTransitionGraph(plan, { integrated: [{ from: "home", to: "card", surface: "screen", label: "Open card",
    operations, event: { component: "App", event: "onClick", handler: null, arguments: [] },
    evidence: [], flow: [], reason: null, scenario }] });
}

test("UI descriptions alone do not request data fixtures", () => {
  assert.deepEqual(dataTargetsFromGraph(fixture(process.cwd(), descriptions)), []);
  for (const read of ["OpenCard", "GET /cards/:id"]) {
    assert.deepEqual(dataTargetsFromGraph(fixture(process.cwd(), [...descriptions, read])), ["home"]);
  }
});

test("replay ignores AI prose while keeping missing GraphQL, GET and named mock reads mandatory", async t => {
  const { project, url } = await startProject(t, {
    "index.html": `<!doctype html><main><h1>Home</h1><button id="open">Open card</button></main>
      <script>document.querySelector("#open").addEventListener("click",()=>{
        document.querySelector("main").innerHTML="<h2>New card</h2>";
      });</script>`,
  });
  const options = resolveCaptureOptions({}, project, { projectPath: project, outputDirectory: join(project, ".app-storyboard"),
    settings: { isolatedExploration: true, network: { mocks: [{ url: "/cards", operation: "Local custom operation", json: [] }] } } }, url);
  async function replay(operations) {
    const { directory } = await capturePlan(options, fixture(project, operations), false, false);
    const run = JSON.parse(await readFile(join(directory,"result.json"), "utf8"));
    const edge = run.discovery.structure.transitions.find(edge => edge.replay?.length);
    return edge.execution;
  }
  const local = await replay(descriptions);
  assert.equal(local.status, "verified", local.reason);
  const reads = ["OpenCard", "GET /cards/:id", "Local custom operation"];
  const missing = await replay([...descriptions, ...reads]);
  assert.equal(missing.status, "failed");
  for (const name of reads) assert.ok(missing.reason.includes("Planned read unavailable: " + name), missing.reason);
  assert.ok(descriptions.every(description => !missing.reason.includes(description)));
});
