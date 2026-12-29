import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { storyboard } from "@app-storyboard/vite-plugin";
import { indexDataContracts, observedReadContract, validateResponseTypes } from "@app-storyboard/core/data-contracts";
import { networkSettingsSchema } from "@app-storyboard/core/result";
import { graphqlReads } from "../packages/core/dist/graphql-reads.js";
import { compileDataProfiles } from "../packages/cli/dist/data-profiles.js";
import { planDataFixtures } from "../packages/cli/dist/data-discovery.js";
import { reuseRendering } from "../packages/cli/dist/render-reuse.js";
import { openAnalysisCache } from "../packages/cli/dist/analysis-cache.js";
import { analyzeProject, html, startProject } from "./support/project.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));

test("typed GraphQL reads follow re-exported request wrappers and imported template fragments", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "storyboard-contract-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources = [
    { path: "transport.ts", content: 'export async function request<T>(doc: string) { const res = await fetch("/api", {method:"POST", body:JSON.stringify({query:doc})}); return (await res.json()).data as T; }' },
    { path: "exports.ts", content: 'export {request as execute} from "./transport"; export const fields = "id " + "name"; export type Row = { id: string; name: string };' },
    { path: "page.ts", content: 'import {execute, fields, type Row} from "./exports";\nexport async function load() {\n type Result = { rows: Row[] };\n return execute<Result>(`query GetRows { rows { ${fields} } }`);\n}' },
    { path: "indirect.ts", content: 'declare const sdk: <T>(input: string) => Promise<T>;\nexport function read() { return sdk<{ count: number }>("query Count { count }"); }\nexport function change() { return sdk<{ ok: boolean }>("mutation Change { ok }"); }' },
  ];
  for (const { path, content } of sources) await writeFile(join(root, path), content);
  const contracts = indexDataContracts(sources, root);
  assert.deepEqual([...contracts.keys()], ["GetRows"]);
  const fixture = (data) => [{ contract: contracts.get("GetRows"), fixture: { operation: "GetRows" }, data }];
  assert.doesNotThrow(() => validateResponseTypes(root, fixture({ rows: [{ id: "demo", name: "Example" }] })));
  assert.throws(() => validateResponseTypes(root, fixture({ rows: [{ id: false, name: "Example" }] })), /not assignable/);
  const read = graphqlReads(networkSettingsSchema.parse({}), (value) => value);
  const count = read("/api", "application/json", '{"query":"query Count { count }"}');
  const write = read("/api", "application/json", '{"query":"mutation Change { ok }"}');
  assert(count.documentHash);
  assert.equal(write.documentHash, undefined);
  assert.deepEqual([...indexDataContracts(sources, root, new Set([count.documentHash])).keys()], ["GetRows", "Count"]);
});

test("agent data profiles replay a coherent list/detail and distinguish real UI data states", async (t) => {
  let liveReads = 0;
  const api = createServer((request, response) => {
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (request.method === "OPTIONS") return response.writeHead(204).end();
    if (request.method !== "POST" || request.url !== "/api/query") return response.writeHead(404).end();
    liveReads++;
    response.writeHead(200, { "content-type": "application/json" }).end('{"data":{"books":[]}}');
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => new Promise((resolve) => api.close(resolve)));
  const endpoint = "http://127.0.0.1:" + api.address().port + "/api/query";
  const app = `
    import { LibraryDocument, VolumeDocument } from "./reads";
    const root = document.querySelector("#root")!;
    root.innerHTML = '<main><h1>Library</h1><p role="progressbar">Loading collection</p></main>';
    async function read(query: string, variables = {}) {
      const response = await fetch(${JSON.stringify(endpoint)}, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ query, variables }) });
      const json = await response.json();
      if (json.errors) throw new Error("bad read");
      return json.data;
    }
    read(LibraryDocument).then(({ books }) => {
      root.innerHTML = '<main><h1>Library</h1>' +
        (books.length ? '<button>' + books[0].title + '</button>' : '<p>No books yet</p>') + '</main>';
      root.querySelector("button")?.addEventListener("click", async () => {
        const { book } = await read(VolumeDocument, { id: books[0].id });
        root.querySelector("main")!.insertAdjacentHTML("beforeend", '<dialog open><h2>' + book.chapter +
          '</h2><div role="progressbar" aria-valuenow="40"></div></dialog>');
      });
    }).catch(() => { root.innerHTML = '<main><h1>Library</h1><p>Collection unavailable</p></main>'; });
  `;
  const reads = `
    const gql = (strings: TemplateStringsArray) => strings[0];
    export type LibraryQuery = { books: { id: string; title: string }[] };
    export type VolumeQuery = { book: { id: string; chapter: string } };
    export const LibraryDocument = gql\`query Library { books { id title } }\`;
    export const VolumeDocument = gql\`query Volume($id: ID!) { book(id: $id) { id chapter } }\`;
  `;
  const { project, url } = await startProject(t, { "index.html": html, "main.tsx": app, "reads.ts": reads,
    "app-storyboard.config.json": JSON.stringify({ startUrls: ["/"], maxNodes: 12, maxStateDepth: 0,
      network: { allowGraphqlReads: [{ url: endpoint, operationName: "Library", document: "query Library { books { id title } }" }] } }) });
  const base = { visible: [], hidden: [], text: [] };
  const source = { file: "main.tsx", line: 2, quote: "LibraryDocument" };
  const screen = { id: "library", title: "Library", kind: "route", group: null, parentId: null, path: "/", requiresAuth: false,
    preconditions: [], expect: { ...base, text: ["Library"] }, evidence: [source] };
  const detail = { ...screen, id: "chapter", title: "Volume", kind: "overlay", parentId: "library", path: null };
  const fixtures = [
    { operation: "Library", status: 200, variables: null, json: JSON.stringify({ data: { books: [{ id: "demo-volume", title: "Handmade Atlas" }] } }) },
    { operation: "Volume", status: 200, variables: '{"id":"demo-volume"}', json: '{"data":{"book":{"id":"demo-volume","chapter":"Tracing the Coast"}}}' },
  ];
  const answer = { diagnostics: [], profiles: [
    { targetId: "library", reason: "The collection powers the list and the selection loads the volume.", variant: "populated",
      evidence: [source], flow: [{ name: "LibraryDocument", kind: "api", evidence: source }],
      expect: { ...base, text: ["Handmade Atlas"] }, fixtures, links: [
        { fromOperation: "Library", fromPointer: "/data/books/0/id", toOperation: "Volume", toPointer: "/id", valueIn: "variables" },
        { fromOperation: "Library", fromPointer: "/data/books/0/id", toOperation: "Volume", toPointer: "/data/book/id", valueIn: "response" },
      ], scenario: { id: "library-volume", startUrl: "/", requiresAuth: false,
        steps: [{ targetId: "chapter", selector: 'button:text-is("Handmade Atlas")', label: "Open the volume",
          expect: { ...base, url: null, text: ["Tracing the Coast"] } }] } },
    ...[["empty", "No books yet", '{"data":{"books":[]}}'], ["loading", "Loading collection", fixtures[0].json],
      ["error", "Collection unavailable", '{"errors":[{"message":"fixture read failed"}]}']].map(([variant, text, json]) => ({
      targetId: "library", reason: "Source-backed collection branch.", variant, evidence: [source], flow: [],
      expect: { ...base, text: [text] }, fixtures: [{ ...fixtures[0], json }], links: [], scenario: null,
    })),
  ] };
  const input = join(project, "plan.json");
  await writeFile(input, JSON.stringify({ schemaVersion: 1, projectPath: project, app: { summary: "", stack: [], devScript: null },
    inventory: { skillHash: "", fingerprint: "", files: [] }, targets: [screen, detail], scenarios: [], fixtures: [], diagnostics: [] }));
  const agent = join(project, "agent.mjs");
  await writeFile(agent, "#!/usr/bin/env node\n" + `import fs from "node:fs"; process.stdin.resume();
    if (process.env.STORYBOARD_FIXTURE_CALLS) fs.appendFileSync(process.env.STORYBOARD_FIXTURE_CALLS, "data\\n");
    process.stdin.on("end", () => fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], ${JSON.stringify(JSON.stringify(answer))}));`);
  await chmod(agent, 0o700);
  const baseline = await analyzeProject({ project, url }, "--plan", input);
  assert.equal(baseline.manifest.screens[0].instances[0].states[0].network.responses[0].collection, "empty");
  const data = await exec(process.execPath, [cli, "data", "--from-result", baseline.directory, "--data-endpoint", "/api/query"],
    { cwd: project, env: { ...process.env, APP_STORYBOARD_CODEX: agent } });
  const prepared = JSON.parse(await readFile(data.stdout.trim(), "utf8"));
  assert.equal(prepared.dataProfiles.length, 4, data.stderr);
  assert.equal(prepared.dataProfiles[0].contracts.find(({ operation }) => operation === "Library").endpoint, endpoint);
  const output = join(project, ".app-storyboard");
  const calls = join(output, "data-calls");
  const cache = await openAnalysisCache(output, project, { data: true }, false, "fixture-test");
  const unchanged = JSON.parse(await readFile(input, "utf8"));
  const savedAgent = process.env.APP_STORYBOARD_CODEX;
  process.env.APP_STORYBOARD_CODEX = agent;
  process.env.STORYBOARD_FIXTURE_CALLS = calls;
  try {
    const first = await planDataFixtures(unchanged, output, ["library"], "/api/query", undefined, { cache });
    const reused = await planDataFixtures(unchanged, output, ["library"], "/api/query", undefined, { cache });
    assert.equal(first.dataProfiles.length, 4, first.diagnostics.join("\n"));
    assert.deepEqual(reused.dataProfiles, first.dataProfiles);
    assert.equal(await readFile(calls, "utf8"), "data\n");
  } finally {
    if (savedAgent === undefined) delete process.env.APP_STORYBOARD_CODEX;
    else process.env.APP_STORYBOARD_CODEX = savedAgent;
    delete process.env.STORYBOARD_FIXTURE_CALLS;
  }
  const graphEdge = prepared.structure.transitions.find(({ from, to, surface }) => from === "library" && to === "chapter" && surface === "screen");
  assert.deepEqual(graphEdge.operations, ["Library", "Volume"]);
  assert.equal(graphEdge.replay[0].steps[0].transitionId, graphEdge.id);
  assert.equal(prepared.dataProfiles[0].scenario, null);
  const contract = indexDataContracts([{ path: "reads.ts", content: reads }]);
  assert.equal(contract.size, 2);
  const bad = structuredClone(prepared.dataProfiles[0]);
  bad.fixtures[1].variables = '{"id":"other-volume"}';
  assert.match(compileDataProfiles(project, [bad]).diagnostics[0], /do not share/);
  bad.fixtures[1].json = '{"data":{"book":{"id":314,"chapter":"Tracing the Coast"}}}';
  assert.match(compileDataProfiles(project, [bad]).diagnostics[0], /not assignable/);

  const beforeRender = liveReads;
  const { manifest, directory } = await analyzeProject({ project, url }, "--plan", data.stdout.trim(), "--plan-only");
  assert.equal(liveReads, beforeRender);
  const states = manifest.screens[0].instances[0].states;
  assert.equal(states[0].dataVariant, "populated");
  assert.equal(manifest.discovery.dataProfiles[0].flow[0].name, "LibraryDocument");
  assert.ok(states[0].network.responses.some(({ operation, source }) => operation === "Library" && source === "generated-mock"));
  assert.deepEqual(manifest.discovery.dataProfiles.map(({ status }) => status), ["verified", "verified", "verified", "verified"]);
  const observed = manifest.transitions.find(({ trigger, label }) => trigger === "scenario-click" && label === "Open the volume");
  assert.ok(observed);
  assert.equal(observed.transitionId, graphEdge.id);
  assert.equal(manifest.discovery.structure.transitions.find(({ id }) => id === graphEdge.id).execution.status, "verified");
  const destination = states.find(({ id }) => id === observed.to.stateId);
  assert.equal(destination.heading, "Tracing the Coast");
  assert.ok(destination.network.responses.some(({ operation, source }) => operation === "Volume" && source === "generated-mock"));
  const previousPlan = JSON.parse(await readFile(join(directory, "plan.json"), "utf8"));
  const changed = structuredClone(previousPlan);
  changed.dataProfiles.find(({ variant }) => variant === "populated").fixtures.find(({ operation }) => operation === "Volume").json =
    '{"data":{"book":{"id":"demo-volume","chapter":"Updated chapter"}}}';
  const reuse = reuseRendering(changed, { directory, plan: previousPlan, run: manifest }, true);
  const retained = reuse.app.run.screens[0].instances[0].states;
  assert(retained.some(({ id }) => id === states[0].id));
  assert(!retained.some(({ id }) => id === destination.id));
  assert(reuse.invalidatedEdges.has(graphEdge.id));

});

test("indexes typed static fetch and Axios reads without treating writes as contracts", () => {
  const contracts = indexDataContracts([{ path: "catalog.ts", content: `
    import axios from "axios";
    export interface Books { items: Book[] }
    export type Book = { title: string; state: BookState };
    export type BookState = "DRAFT" | "PUBLISHED";
    async function fromFetch() {
      const response = await fetch("/api/fetch");
      const books: Books = await response.json();
      return books;
    }
    const fromAxios = () => axios.get<Books>("/api/axios");
    const write = () => axios.post<Books>("/api/write");
  ` }]);
  assert.deepEqual([...contracts.keys()], ["GET /api/fetch", "GET /api/axios"]);
  assert.equal(contracts.get("GET /api/fetch").responseType, "Books");
  assert.match(contracts.get("GET /api/fetch").typeText, /BookState = "DRAFT" \| "PUBLISHED"/);
});

test("matches each generated detail by its ID and keeps unmatched IDs from reaching a broad test rule", () => {
  const rule = { url: "/api/query", operationName: "Volume", document: "query Volume($id: ID!) { volume(id: $id) { id } }" };
  const read = graphqlReads(networkSettingsSchema.parse({
    allowGraphqlReads: [rule],
    graphqlMocks: ["first", "archived"].map((id) => ({ ...rule, generated: true, variables: { id }, json: { data: { volume: { id } } } })),
  }), (path) => new URL(path, "http://127.0.0.1").href);
  const execute = (id) => read("http://127.0.0.1/api/query", "application/json", JSON.stringify({ query: rule.document, variables: { id } }));
  assert.equal(execute("first").mock.json.data.volume.id, "first");
  assert.equal(execute("archived").mock.json.data.volume.id, "archived");
  assert.match(execute("missing").reason, /request variables/);
});

test("a dynamic REST wrapper is observed and populated fixtures replay the same list and detail ID", { timeout: 55_000 }, async (t) => {
  const main = `import React from "react";
import { createRoot } from "react-dom/client";
import { read, detailById } from "./reexport";
type Record = { id: string; title: string };
function App() {
  const [items, setItems] = React.useState<Record[]>([]);
  const [detail, setDetail] = React.useState<Record>();
  React.useEffect(() => { read<Record[]>("/documents/list").then(setItems).catch(() => {}); }, []);
  const open = (id: string, language: string) => detailById<Record>(id, language).then(setDetail);
  return <main><h1>Archives</h1>{items.map((item) => <button key={item.id} id="record" onClick={() => open(item.id, "en")}>{item.title}</button>)}
    {detail && <section role="dialog" id="record-detail"><h2>{detail.title}</h2></section>}</main>;
}
createRoot(document.querySelector("#root")).render(<App />);`;
  const transport = 'export async function fetchValue<T>(url: string) { const response = await fetch(url, { headers: { accept: "application/json" } }); return await response.json() as T; }\n' +
    'export function fetchDetail<T>(id: string, language: string) { return fetchValue<T>(`/documents/by-id/${id}?${new URLSearchParams({ lang: language }).toString()}`); }';
  const files = { "index.html": html, "main.tsx": main, "transport.ts": transport, "reexport.ts": 'export { fetchValue as read, fetchDetail as detailById } from "./transport";' };
  const app = await startProject(t, files, { plugins: [storyboard(), { name: "empty-local-rest-list", configureServer(server) {
    server.middlewares.use((request, response, next) => {
      if (request.method !== "GET" || request.url !== "/documents/list") return next();
      response.writeHead(200, { "content-type": "application/json" }).end("[]");
    });
  } }] });
  const contracts = indexDataContracts(Object.entries(files).map(([path, content]) => ({ path, content })), app.project);
  const detailRead = "GET /documents/by-id/:id?lang=:language";
  assert.equal(observedReadContract(contracts, "GET /documents/by-id/sample", ["lang"])?.operation, detailRead);
  const location = (quote) => ({ file: "main.tsx", line: main.split("\n").findIndex((line) => line.includes(quote)) + 1, quote });
  const expect = (selector) => ({ visible: [selector], hidden: [], text: [] });
  const base = { group: "Archive", requiresAuth: false, preconditions: [] };
  const home = { ...base, id: "archive", title: "Archives", path: "/", parentId: null, kind: "route", expect: expect("h1"), evidence: [location("function App()")] };
  const detail = { ...base, id: "detail", title: "Record detail", path: null, parentId: home.id, kind: "overlay", expect: expect("#record-detail"),
    evidence: [location('id="record-detail"')] };
  const entryRead = "GET /documents/list";
  const serverConfig = JSON.stringify({ serverUrl: app.url, analysis: { noView: true }, network: { allowReads: [{ url: "/documents/list" }] } });
  await writeFile(join(app.project, "app-storyboard.config.json"), serverConfig);
  const discovery = { app: { summary: "Archive", stack: ["React"], devScript: null }, targets: [home, detail], fixtures: [], scenarios: [],
    files: Object.entries({ ...files, "app-storyboard.config.json": serverConfig }).map(([path, text]) => ({
      path, summary: "Source file", evidence: { file: path, line: 1, quote: text.split("\n")[0] },
    })) };
  const transition = { from: home.id, to: detail.id, label: "Open record", surface: "screen", reason: null,
    event: { component: "App", event: "onClick", handler: "open", arguments: [] }, operations: [detailRead],
    flow: [{ kind: "event", name: "open", evidence: location('id="record"') }], evidence: [location('id="record"')], scenario: null };
  const profile = { targetId: home.id, variant: "populated", reason: "Readable archive", evidence: home.evidence, flow: [], expect: expect("#record"),
    fixtures: [{ operation: entryRead, json: '[{"id":"sample","title":"Index card"}]', variables: null, status: 200 },
      { operation: detailRead, json: '{"id":"sample","title":"Record A"}', variables: '{"id":"sample","language":"en"}', status: 200 }],
    links: [{ fromOperation: entryRead, fromPointer: "/0/id", toOperation: detailRead, toPointer: "/id", valueIn: "variables" },
      { fromOperation: entryRead, fromPointer: "/0/id", toOperation: detailRead, toPointer: "/id", valueIn: "response" }],
    scenario: { id: "open-record", startUrl: "/", requiresAuth: false, steps: [
      { targetId: detail.id, selector: "#record", label: "Open record", expect: { ...expect("#record-detail"), url: "/" } },
    ] } };
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(app.project, ".app-storyboard"), { recursive: true });
  const agent = join(app.project, ".app-storyboard", "rest-agent.cjs");
  await writeFile(agent, `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0, "utf8");
const input = JSON.parse(prompt.split("Input data:\\n").at(-1));
const d = prompt.includes("Mode: data") ? { profiles: [${JSON.stringify(profile)}], diagnostics: [] } :
  prompt.includes("Mode: integrate") ? { reviewed: input.entries?.map(({id}) => id) ?? [], targets: [], transitions: input.observations ? [] : [${JSON.stringify(transition)}] } :
  prompt.includes("Mode: repair") ? { scenarios: [] } : ${JSON.stringify(discovery)};
fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], JSON.stringify(d));`, { mode: 0o700 });
  const analysis = await exec(process.execPath, [cli, "analyze"], { cwd: app.project, env: { ...process.env, APP_STORYBOARD_CODEX: agent } });
  const run = JSON.parse(await readFile(join(analysis.stdout.trim(), "result.json"), "utf8"));
  const first = JSON.parse(await readFile(join(analysis.stdout.trim(), "..", run.discovery.feedback.passes[0].capture, "result.json"), "utf8"));
  assert(first.screens.some(({ instances }) => instances.some(({ states }) => states.some(({ network }) =>
    network?.responses?.some(({ source, collection }) => source === "test-api" && collection === "empty")))));
  const frames = run.screens.flatMap(({ instances }) => instances.flatMap(({ states }) => states));
  const rendered = frames.find(({ heading }) => heading === "Record A");
  assert(rendered, analysis.stderr + JSON.stringify({ profiles: run.discovery.dataProfiles, diagnostics: run.diagnostics,
    transitions: run.discovery.structure.transitions.map(({ id, replay, operations, execution }) => ({ id, replay, operations, execution })) }));
  assert(rendered.network.responses.some(({ source, operation }) => source === "generated-mock" && operation === detailRead));
  assert(run.transitions.some(({ trigger, scenario }) => trigger === "scenario-click" && scenario === "open-record"));
});
