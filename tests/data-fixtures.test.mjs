import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { indexDataContracts } from "@app-storyboard/core/data-contracts";
import { networkSettingsSchema } from "@app-storyboard/core/result";
import { graphqlReads } from "../packages/core/dist/graphql-reads.js";
import { compileDataProfiles } from "../packages/cli/dist/data-profiles.js";
import { analyzeProject, html, startProject } from "./support/project.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));

test("agent data profiles replay a coherent list/detail and distinguish real UI data states", async (t) => {
  const app = `
    import { LibraryDocument, VolumeDocument } from "./reads";
    const root = document.querySelector("#root")!;
    root.innerHTML = '<main><h1>Library</h1><p role="progressbar">Loading collection</p></main>';
    async function read(query: string, variables = {}) {
      const response = await fetch("/api/query", { method: "POST", headers: { "content-type": "application/json" },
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
      network: { graphqlMocks: [{ url: "/api/query", operationName: "Library", document: "query Library { books { id title } }",
        json: { data: { books: [] } } }] } }) });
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
    process.stdin.on("end", () => fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], ${JSON.stringify(JSON.stringify(answer))}));`);
  await chmod(agent, 0o700);
  const baseline = await analyzeProject({ project, url }, "--plan", input);
  assert.equal(baseline.manifest.screens[0].instances[0].states[0].network.responses[0].collection, "empty");
  const data = await exec(process.execPath, [cli, "data", "--from-result", baseline.directory, "--data-endpoint", "/api/query"],
    { cwd: project, env: { ...process.env, APP_STORYBOARD_CODEX: agent } });
  const prepared = JSON.parse(await readFile(data.stdout.trim(), "utf8"));
  assert.equal(prepared.dataProfiles.length, 4, data.stderr);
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

  const { manifest } = await analyzeProject({ project, url }, "--plan", data.stdout.trim(), "--plan-only");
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
