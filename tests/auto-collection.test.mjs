import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { collectionProfiles } from "../packages/cli/dist/config.js";
import { analyzeProject, startProject } from "./support/project.mjs";

const server = new URL("http://localhost:5173/");
const item = { id: "demo-1", title: "강릉 여행" };
const document = "query Favorites { list: favorites { nodes { ...Card } totalCount pageInfo { hasNextPage endCursor } } } fragment Card on Trip { id title }";
const pair = { path: "/", operationName: "Favorites",
  populated: { visible: ["main", "article"] }, empty: { visible: ["main", "#empty"] } };
const response = (nodes) => ({ data: { list: { nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null } } } });
const mock = { operationName: "Favorites", document, url: "/graphql", status: 200, json: response([item]), variables: { region: "KR" } };
function profiles(example = pair, rule = mock) {
  return collectionProfiles([example], { server, startUrls: [new URL(example.path, server)], network: { graphqlMocks: [rule] } });
}

test("auto collection uses a registered populated query and derives an isolated empty response", () => {
  const original = structuredClone(mock);
  const [populated, empty] = profiles();
  assert.deepEqual(populated.mocks[0].json, original.json);
  assert.deepEqual(empty.mocks[0].json, response([]));
  assert.deepEqual(empty.required.collection.path, ["list", "nodes"]);
  assert.deepEqual(populated.expect.hidden, ["#empty"]);
  assert.deepEqual(empty.expect.hidden, ["article"]);
  assert.deepEqual(empty.mocks[0].variables, original.variables);
  assert.equal(empty.mocks[0].document, document);
  assert.equal(empty.mocks[0].generated, true);
  populated.mocks[0].json.data.list.nodes[0].title = "changed";
  assert.deepEqual(mock, original);
});

test("auto collection inserts a supplied item into an empty mock and supports a single manual response", () => {
  const empty = { ...mock, json: response([]) };
  const [fromItem, baseline] = profiles({ ...pair, populated: { ...pair.populated, item } }, empty);
  assert.deepEqual(fromItem.mocks[0].json, response([item]));
  assert.deepEqual(baseline.mocks[0].json, response([]));
  assert.deepEqual(empty.json, response([]));
  const [manual, derived] = profiles({ ...pair, populated: { ...pair.populated, json: response([item]) } }, empty);
  assert.deepEqual(manual.mocks[0].json, response([item]));
  assert.deepEqual(derived.mocks[0].json, response([]));
  const [existing] = profiles({ ...pair, empty: { ...pair.empty, json: response([]) } });
  assert.deepEqual(existing.mocks[0].json, response([item]));
});

test("auto collection refuses missing data, unknown shapes, ambiguous arrays and unapproved reads", () => {
  const empty = { ...mock, json: response([]) };
  assert.throws(() => profiles(pair, empty), /populated.item/);
  for (const wrong of [{ title: "missing id" }, { ...item, other: "unselected" }, null]) {
    assert.throws(() => profiles({ ...pair, populated: { ...pair.populated, item: wrong } }, empty), /selected fields|item/);
  }
  const extra = structuredClone(mock);
  extra.document = extra.document.replace("query Favorites {", "query Favorites { recommendations");
  extra.json.data.recommendations = [1];
  assert.throws(() => profiles(pair, extra), /collectionPath/);
  const [, cleared] = profiles({ ...pair, collectionPath: ["list", "nodes"] }, extra);
  assert.deepEqual(cleared.mocks[0].json.data.recommendations, [1]);
  assert.throws(() => profiles(pair, { ...mock, document: "query Favorites { other { id } }" }), /selected|collectionPath/);
  assert.throws(() => profiles(pair, { ...mock, document: document.replace("query", "mutation") }), /query/);
  assert.throws(() => profiles(pair, { ...mock, status: 403 }), /successful/);
  assert.throws(() => profiles(pair, { ...mock, url: "https://example.invalid/graphql" }), /local/);
  assert.throws(() => profiles({ ...pair, path: "/#heading" }), /Invalid local/);
  assert.throws(() => profiles({ ...pair, path: "/#//example.invalid/" }), /Invalid local/);
});

test("auto collection never substitutes malformed input or guesses derived counts and pagination", () => {
  assert.throws(() => profiles({ ...pair, populated: { ...pair.populated, json: null } }), /successful/);
  const withTotals = structuredClone(mock);
  withTotals.json.data.list.doneCount = 1;
  assert.throws(() => profiles(pair, withTotals), /dependent counts/);
  const paged = structuredClone(mock);
  paged.json.data.list.pageInfo.hasNextPage = true;
  assert.throws(() => profiles(pair, paged), /pagination/);
});

test("auto collection captures only the selected hash screen and rejects simultaneous state markers", async t => {
  const calls = [];
  const app = await startProject(t, { "index.html": `<main></main><script type="module">
    const response = await fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({query: ${JSON.stringify(document)}, variables: {region:"KR"}}) });
    const {data} = await response.json();
    const root = document.querySelector("main");
    root.innerHTML = data.list.nodes.length ? "<article>" + data.list.nodes[0].title + "</article>" : '<p id="empty">아직 없어요</p>';
    if (location.hash === "#/conflict" && data.list.nodes.length) root.insertAdjacentHTML("beforeend", '<p id="empty">아직 없어요</p>');
  </script>` }, { plugins: [{ name: "mock-only", configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (req.url !== "/graphql") return next();
      calls.push(req.method);
      res.writeHead(400).end();
    });
  } }] });
  const startUrls = ["/#/favorites", "/#/conflict"];
  await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({
    startUrls, network: { graphqlMocks: [{ ...mock, json: response([]) }] }, readiness: { maxWaitMs: 800 },
    collectionVariants: startUrls.map(path => ({ ...pair, path, populated: { ...pair.populated, item } })),
  }));
  const { manifest } = await analyzeProject(app);
  assert.deepEqual(calls, []);
  assert.deepEqual(manifest.collectionChecks.map(c => [c.path, c.variant, c.status]), [
    ["/#/favorites", "populated", "verified"], ["/#/favorites", "empty", "verified"],
    ["/#/conflict", "populated", "incomplete"], ["/#/conflict", "empty", "verified"],
  ]);
});
