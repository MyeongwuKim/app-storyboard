import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { storyboard } from "@app-storyboard/vite-plugin";
import { html, startProject } from "./support/project.mjs";
import { observeRun } from "../packages/cli/dist/observations.js";
import { graphReplays, prepareTransitionGraph } from "../packages/cli/dist/transition-plan.js";
import { hasFailedTestReads, recoveredTestReads } from "../packages/cli/dist/read-recovery.js";
import { focusWork, runtimeWork } from "../packages/cli/dist/runtime-work.js";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));

test("a redirected replay feeds its destination's missing read back to the originating route", () => {
  const endpoint = { screenId: "s2", instanceId: "i2", stateId: "initial" };
  const plan = { targets: [
    { id: "shelf", kind: "route", path: "/", parentId: null },
    { id: "record", kind: "route", path: "/record/:id", parentId: null },
  ], structure: { screens: {}, transitions: [{ replay: [{ id: "read", startUrl: "/", steps: [{ targetId: "record" }] }] }] } };
  const run = { startUrl: "http://127.0.0.1:5000/", discovery: { targets: [{ id: "record", endpoint }] },
    screens: [{ id: "s2", instances: [{ id: "i2", initialStateId: "initial", states: [{
      id: "initial", url: "http://127.0.0.1:5000/record/one", network: { blocked: [
        { url: "http://127.0.0.1:5000/registry", operation: "ReadRecord", read: "graphql" },
        { url: "http://127.0.0.1:5000/registry", operation: "EraseRecord" },
      ] },
    }] }] }] };
  assert.deepEqual(observeRun(plan, run).map(({ entry, observations }) => [entry.id, observations.reads]), [
    ["shelf", [{ operation: "ReadRecord", endpoint: "/registry", outcome: "blocked", entry: false }]],
  ]);
});

test("a replay feeds back reads even when its screenshot is reused or could not be saved", () => {
  const plan = { targets: [{ id: "library", kind: "route", path: "/" }] };
  const network = { blocked: [{ method: "POST", url: "http://127.0.0.1:5000/registry/lookup", operation: "Provenance", read: "graphql" }],
    missingRequired: [] };
  const run = { startUrl: "http://127.0.0.1:5000/", screens: [], diagnostics: [
    { url: "http://127.0.0.1:5000/", code: "scenario-step", message: "Destination assertion failed.", network },
  ] };
  const [scope] = observeRun(plan, run);
  assert.deepEqual(scope.observations.reads, [{ operation: "Provenance", endpoint: "/registry/lookup", outcome: "blocked", entry: false }]);
  assert.deepEqual(scope.observations.failures, ["Destination assertion failed."]);
});

test("a click after an automatic list load replays the source screen transition", () => {
  const expect = { visible: ["#detail"], hidden: [], text: [] };
  const targets = [
    { id: "root", kind: "route", path: "/", parentId: null, expect },
    { id: "list", kind: "state", parentId: "root", expect },
    { id: "detail", kind: "component", parentId: "root", expect },
  ];
  const replay = { id: "open", startUrl: "/", requiresAuth: false, steps: [
    { targetId: "detail", transitionId: "direct", selector: "button", label: "Open", expect: { ...expect, url: "/" } },
  ] };
  const shape = (event) => ({ targets, structure: { files: {}, transitionGraph: 1, transitions: [
    { id: "direct", from: "root", to: "detail", label: "Open", role: "primary", replay: [replay] },
    { id: "load", from: "root", to: "list", label: "Load", role: "supporting", surface: "state", event: { event } },
    { id: "source", from: "list", to: "detail", label: "Open card", role: "primary", surface: "screen", operations: ["ReadDetail"] },
  ] } });
  const compiled = prepareTransitionGraph(shape("mount"));
  assert.equal(graphReplays(compiled)[0].steps[0].transitionId, "source");
  assert.equal(compiled.structure.transitions.find(({ id }) => id === "source").replay[0].id, replay.id);
  assert.equal(graphReplays(prepareTransitionGraph(shape("onClick")))[0].steps[0].transitionId, "direct");
});

test("cached replay steps follow the surviving edge when two edges describe the same transition", () => {
  const expect = { visible: ["main"], hidden: [], text: [] };
  const targets = ["root", "list", "detail"].map((id) => ({
    id, kind: "route", path: "/" + id, parentId: null, expect,
  }));
  const edge = (id, from, to, role) => ({ id, from, to, role, label: id });
  const replay = { id: "open", startUrl: "/root", requiresAuth: false, steps: [
    { targetId: "list", transitionId: "old", selector: "#list", label: "List", expect },
    { targetId: "detail", transitionId: "open", selector: "#detail", label: "Detail", expect },
  ] };
  const next = prepareTransitionGraph({ targets, structure: { files: {}, transitionGraph: 1, transitions: [
    edge("old", "root", "list", "supporting"),
    edge("new", "root", "list", "primary"),
    { ...edge("open", "list", "detail", "primary"), replay: [replay] },
  ] } });
  assert.deepEqual(graphReplays(next).map(({ steps }) => steps.map(({ transitionId }) => transitionId)), [["new", "open"]]);
  assert(!next.structure.transitions.some(({ id }) => id === "old"));
});

test("runtime work retries unresolved routes using observed parameter values and ignores prose-only changes", () => {
  const expect = { visible: ["main"], hidden: [], text: [] };
  const targets = ["/", "/book/:id", "/book/new"].map((path) => ({ id: path, kind: "route", path, requiresAuth: false, expect }));
  const plan = { targets, structure: { screens: {}, transitions: [{ id: "open", replay: [{
    id: "old", startUrl: "/", requiresAuth: false, steps: [{ targetId: "/book/:id", selector: "button", label: "Open", expect }],
  }] }] } };
  const before = new Set(runtimeWork(plan, false).map(({ signature }) => signature));
  const copy = structuredClone(plan);
  const replay = copy.structure.transitions[0].replay[0];
  replay.id = "renamed";
  replay.steps[0].label = "Reworded";
  assert.equal(focusWork(runtimeWork(copy, false), before), undefined);
  const run = { startUrl: "http://localhost/", candidates: [{ url: "http://localhost/book/new", links: [{}] },
    { url: "http://localhost/book/42?via=list", links: [{}] }] };
  const next = runtimeWork(copy, false, run);
  assert.deepEqual([...focusWork(next, before).entries], ["/book/:id"]);
  assert(next.some(({ signature }) => signature.includes("/book/42?via=list")));
  replay.steps[0].selector = "#open";
  assert.deepEqual([...focusWork(runtimeWork(copy, false, run), before).scenarios], ["renamed"]);
});

test("analyze learns read endpoints from rendering and extends a verified child replay", { timeout: 55_000 }, async (t) => {
  const main = `import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { CatalogueDocument, OriginDocument, recordFields } from "./reads";
async function read<T = any>(url, query, variables = {}): Promise<T> {
  return (await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }) })).json()).data;
}
function OriginCard({ record, onOpen }) {
  return <button id="origin-action" onClick={() => onOpen(record.originId)}>Open origin</button>;
}
function Library() {
  const [entry, setEntry] = useState();
  const [record, setRecord] = useState();
  const [origin, setOrigin] = useState();
  useEffect(() => { read("/books/lookup", CatalogueDocument).then(({ entry }) => setEntry(entry)).catch(() => {}); }, []);
  const openRecord = (id) => read<{ record: { id: string; title: string; originId: string } }>("/books/lookup",
    \`query Record($id: ID!) { record(id: $id) { \${recordFields} } }\`, { id }).then(({ record }) => setRecord(record)).catch(() => {});
  const openOrigin = (id) => read("/archive/register", OriginDocument, { id }).then(({ origin }) => setOrigin(origin)).catch(() => {});
  return <main><h1>Library</h1>
    {entry && <button id="detail-action" onClick={() => openRecord(entry.id)}>{entry.title}</button>}
    {record && <section id="detail"><h2>{record.title}</h2><OriginCard record={record} onOpen={openOrigin} /></section>}
    {origin && <section id="origin"><h2>Origin record</h2><p>{origin.name}</p></section>}
  </main>;
}
createRoot(document.querySelector("#root")).render(<Library />);`;
  const reads = `const gql = (value: TemplateStringsArray) => value[0];
export type CatalogueQuery = { entry: { id: string; title: string } };
export type OriginQuery = { origin: { id: string; name: string } };
export const CatalogueDocument = gql\`query Catalogue { entry { id title } }\`;
export const recordFields = "id title originId";
export const OriginDocument = gql\`query Origin($id: ID!) { origin(id: $id) { id name } }\`;`;
  const files = { "index.html": html, "main.tsx": main, "reads.ts": reads };
  const app = await startProject(t, files, { plugins: [storyboard()] });
  const evidence = (quote) => ({ file: "main.tsx", line: main.split("\n").findIndex((line) => line.includes(quote)) + 1, quote });
  const expect = (selector) => ({ visible: [selector], hidden: [], text: [] });
  const target = (id, parentId, source, selector) => ({ id, title: id, parentId, group: "Library",
    kind: parentId ? "overlay" : "route", path: parentId ? null : "/", requiresAuth: false,
    preconditions: [], evidence: [source], expect: expect(selector) });
  const home = target("library", null, evidence("function Library()"), "h1");
  const detail = target("volume", home.id, evidence('id="detail"'), "#detail");
  const origin = target("origin", detail.id, evidence('id="origin"'), "#origin");
  const replay = (id, to, selector) => ({ id, startUrl: "/", requiresAuth: false, steps: [{
    targetId: to, selector, label: id, expect: { ...expect("#" + (to === "volume" ? "detail" : "origin")), url: "/" },
  }] });
  const edge = (from, to, source, operations, scenario) => ({ from, to, label: "Open " + to, surface: "screen", reason: null,
    event: { component: "Library", event: "onClick", handler: null, arguments: [] }, operations, evidence: [source],
    flow: [{ name: "Open " + to, kind: "event", evidence: source }], scenario });
  const sourceAnswer = { reviewed: [home.id], targets: [detail], transitions: [
    edge(home.id, detail.id, evidence('id="detail-action"'), ["Record"], null),
  ] };
  const childAnswer = { reviewed: [detail.id], targets: [origin], transitions: [
    edge(detail.id, origin.id, evidence('id="origin-action"'), ["Origin"], replay("open-origin", "origin", "#origin-action")),
  ] };
  const settings = JSON.stringify({ serverUrl: app.url, analysis: { noView: true, maxPasses: 3 } });
  await writeFile(join(app.project, "app-storyboard.config.json"), settings);
  const discovery = { app: { summary: "Library", stack: ["React"], devScript: null }, fixtures: [], scenarios: [],
    targets: [home], files: Object.entries({ ...files, "app-storyboard.config.json": settings }).map(([path, text]) => ({
      path, summary: "Application source", evidence: { file: path, line: 1, quote: text.split("\n")[0] },
    })) };
  const fixtures = [
    { operation: "Catalogue", json: '{"data":{"entry":{"id":"folio","title":"Folio"}}}', variables: null, status: 200 },
    { operation: "Record", json: '{"data":{"record":{"id":"folio","title":"A folio","originId":"room"}}}', variables: '{"id":"folio"}', status: 200 },
    { operation: "Origin", json: '{"data":{"origin":{"id":"room","name":"Reading room"}}}', variables: '{"id":"room"}', status: 200 },
  ];
  const profile = { targetId: home.id, variant: "populated", reason: "Catalogue and record",
    evidence: [home.evidence[0]], flow: [], expect: expect("#detail-action"), fixtures: fixtures.slice(0, 2), links: [
      { fromOperation: "Catalogue", fromPointer: "/data/entry/id", toOperation: "Record", toPointer: "/id", valueIn: "variables" },
    ], scenario: replay("open-detail", "volume", "#detail-action") };
  const laterProfile = { ...profile, fixtures, links: [...profile.links,
    { fromOperation: "Record", fromPointer: "/data/record/originId", toOperation: "Origin", toPointer: "/id", valueIn: "variables" },
  ], scenario: null };
  const agentDir = join(app.project, ".app-storyboard");
  await mkdir(agentDir, { recursive: true });
  const agent = join(agentDir, "codex.cjs");
  await writeFile(agent, `#!/usr/bin/env node
const fs = require("node:fs");
const text = fs.readFileSync(0, "utf8");
const input = JSON.parse(text.split("Input data:\\n").at(-1));
let output;
if (text.includes("Mode: repair")) output = { scenarios: [] };
else if (text.includes("Mode: data")) {
  const blocked = input.previous?.observedReads ?? [];
  const recovered = blocked.some(read => read.operation === "Origin" && read.endpoint === "/archive/register");
  if (!blocked.some(read => read.operation === "Catalogue" && read.endpoint === "/books/lookup")) process.exit(3);
  output = { profiles: [recovered ? ${JSON.stringify(laterProfile)} : ${JSON.stringify(profile)}], diagnostics: [] };
} else if (text.includes("Mode: integrate")) {
  output = !input.observations ? ${JSON.stringify(sourceAnswer)} :
    input.verifiedPrefixes?.volume && !input.verifiedPrefixes?.origin && !input.knownTargets.some(target => target.id === "origin")
      ? ${JSON.stringify(childAnswer)} : { reviewed: [], targets: [], transitions: [] };
  if (output.transitions.some(edge => edge.to === "origin")) {
    const control = input.observations.frames.flatMap(frame => frame.controls).find(item => item.name === "Open origin");
    if (!control?.sourceSelector) process.exit(4);
    output.transitions[0].scenario.steps[0].selector = control.sourceSelector;
  }
} else output = ${JSON.stringify(discovery)};
fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], JSON.stringify(output));
`);
  await chmod(agent, 0o700);
  const analyze = () => exec(process.execPath, [cli, "analyze"],
    { cwd: app.project, env: { ...process.env, APP_STORYBOARD_CODEX: agent } });
  const first = await analyze();
  const limited = JSON.parse(await readFile(join(first.stdout.trim(), "result.json")));
  assert.equal(limited.discovery.feedback.stop, "budget");
  assert.equal(limited.discovery.feedback.passes.length, 3);
  const analysis = await analyze();
  assert.match(analysis.stderr, /Resumed after 3 completed rendering pass/);
  assert.match(analysis.stderr, /Verifying revised work:/);
  const directory = analysis.stdout.trim();
  const result = JSON.parse(await readFile(join(directory, "result.json")));
  const plan = JSON.parse(await readFile(join(directory, "plan.json")));
  assert.equal(result.discovery.feedback.passes.length, 4, analysis.stderr);
  const failed = JSON.parse(await readFile(join(directory, "..", result.discovery.feedback.passes[2].capture, "result.json")));
  assert(failed.diagnostics.some(({ code, network }) => code === "scenario-step" && network?.blocked.some(({ operation, url, read }) =>
    operation === "Origin" && read === "graphql" && new URL(url).pathname === "/archive/register")));
  const edgeResult = result.discovery.structure.transitions.find(({ from, to, surface }) => from === detail.id && to === origin.id && surface === "screen");
  assert.equal(edgeResult?.execution.status, "verified", JSON.stringify(result.diagnostics));
  assert.equal(edgeResult.replay[0].steps.length, 2);
  const requests = plan.dataProfiles.find(({ variant }) => variant === "populated").contracts;
  assert(requests.find(({ operation }) => operation === "Record").responseAnchor);
  assert.equal(requests.find(({ operation }) => operation === "Origin").endpoint, "/archive/register");
  assert(result.transitions.some(({ trigger, transitionId }) => trigger === "scenario-click" && transitionId === edgeResult.id));
  const responses = result.screens.flatMap(({ instances }) =>
    instances.flatMap(({ states }) => states.flatMap(({ network }) => network?.responses ?? [])));
  assert(responses.some(({ operation, source }) => operation === "Record" && source === "generated-mock"));
  const warm = await analyze();
  assert.equal(warm.stdout.trim(), directory);
  assert.match(warm.stderr, /No source batches or rendering were needed/);
});

test("changing a deferred fixture retries its dependent branch without invalidating the entry or sibling", () => {
  const expect = { visible: ["main"], hidden: [], text: [] };
  const targets = ["root", "first", "second"].map((id) => ({
    id, kind: id === "root" ? "route" : "overlay", path: id === "root" ? "/" : null,
    parentId: id === "root" ? null : "root", requiresAuth: false, expect,
  }));
  const profile = { targetId: "root", variant: "populated", expect, endpoint: "/graphql", links: [],
    deferredOperations: ["First", "Second"], contracts: ["Entry", "First", "Second"].map((operation) =>
      ({ operation, document: "query " + operation + " { value }" })),
    fixtures: ["Entry", "First", "Second"].map((operation) =>
      ({ operation, status: 200, json: '{"data":{"value":1}}', variables: null })) };
  const transitions = ["first", "second"].map((id, index) => ({
    id, from: "root", to: id, role: "primary", operations: [index ? "Second" : "First"],
    replay: [{ id, startUrl: "/", requiresAuth: false,
      steps: [{ targetId: id, transitionId: id, selector: "#" + id, label: id, expect }] }],
  }));
  const plan = { targets, dataProfiles: [profile], structure: { screens: {}, transitions } };
  const attempted = new Set(runtimeWork(plan, false).map(({ signature }) => signature));
  const revised = structuredClone(plan);
  revised.dataProfiles[0].fixtures[1].json = '{"data":{"value":2}}';
  const focus = focusWork(runtimeWork(revised, false), attempted);
  assert.deepEqual([...focus.entries], []);
  assert.deepEqual([...focus.scenarios], ["first"]);
  assert.equal(focus.profiles.size, 1);
});

test("an approved failed read is only eligible for fresh capture when the local API recovers", async (t) => {
  let requests = 0;
  const api = createServer((req, res) => {
    requests++;
    res.writeHead(204, { "Access-Control-Allow-Origin": "http://localhost:5000",
      "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "content-type" });
    res.end();
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const port = api.address().port;
  await new Promise((done) => api.close(done));
  const url = "http://127.0.0.1:" + port + "/query";
  const failed = { url, method: "POST", approvedRead: true, read: "graphql", operation: "Read",
    reason: "The test read could not be completed." };
  const state = { network: { blocked: [failed, { ...failed, approvedRead: undefined, operation: "Write" }], missingRequired: [] } };
  const run = { startUrl: "http://localhost:5000/", screens: [{ instances: [{ states: [state] }] }] };
  const options = { server: new URL(run.startUrl), network: { allowReads: [], allowGraphqlReads: [
    { url, operationName: "Read", document: "query Read { value }" },
  ] } };
  assert(hasFailedTestReads(run));
  assert.equal((await recoveredTestReads(run, options)).size, 0);
  api.listen(port, "127.0.0.1");
  await once(api, "listening");
  t.after(() => new Promise((done) => api.close(done)));
  assert.deepEqual([...await recoveredTestReads(run, options)], [url]);
  assert.equal(requests, 1);
  assert.equal((await recoveredTestReads(run, { ...options, network: { ...options.network, allowGraphqlReads: [] } })).size, 0);
  assert.equal(requests, 1);
});
