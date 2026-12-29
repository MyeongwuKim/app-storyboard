import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { collectionProfiles } from "../packages/cli/dist/config.js";
import * as masil from "../examples/masil-data-fixtures.mjs";
import { analyzeProject, startProject } from "./support/project.mjs";

const server = new URL("http://localhost:5173/");
const schema = `
  type Query { favorites: Page!, trip(id: ID!): Trip }
  type Page { nodes: [Trip!]!, totalCount: Int! }
  type Trip { id: ID!, title: String!, stops: [Stop!]!, liked: Boolean!, status: Status!, duration: Float!, count: Int! }
  type Stop { title: String!, id: ID! }
  enum Status { READY DONE }
`;
const page = nodes => ({ data: { list: { nodes, totalCount: nodes.length } } });
const list = { url: "/graphql", operationName: "Favorites", status: 200, json: page([]),
  document: `query Favorites { list: favorites { nodes { ...Card } totalCount } }
    fragment Card on Trip { __typename id title liked stops { title } status duration count }` };
const detail = { url: "/graphql", operationName: "Trip", status: 200, json: { data: { view: null } },
  document: "query Trip($key: ID!) { view: trip(id: $key) { id label: title stops { id title } } }" };
const config = { path: "/favorites", operationName: list.operationName,
  populated: { visible: ["article"], generate: { schema, count: 2 } }, empty: { visible: ["#empty"] },
  detail: { operationName: detail.operationName, variable: "key" } };
const profiles = (entry = config, mocks = [list, detail]) => collectionProfiles([entry], {
  server, startUrls: [new URL(entry.path, server)], network: { graphqlMocks: mocks },
});

test("an empty registered read produces typed rows and ID-specific detail reads from its query and schema", () => {
  const [populated, empty] = profiles();
  assert.deepEqual(empty.mocks.map(mock => mock.json), [page([])]);
  const [collection, ...details] = populated.mocks;
  const { nodes, totalCount } = collection.json.data.list;
  assert.equal(nodes.length, 2);
  assert.equal(totalCount, 2);
  assert.equal(new Set(nodes.map(row => row.id)).size, 2);
  assert.equal(details.length, 2);
  for (const row of nodes) {
    const mock = details.find(entry => entry.variables.key === row.id);
    assert.equal(mock.operationName, "Trip");
    assert.equal(mock.generated, true);
    assert.equal(mock.document, detail.document);
    const { view } = mock.json.data;
    assert.deepEqual([view.id, view.label, view.stops[0].title], [row.id, row.title, row.stops[0].title]);
    assert.equal(typeof view.stops[0].id, "string");
    assert.ok(!("id" in row.stops[0]));
    assert.equal(typeof row.liked, "boolean");
    assert.equal(typeof row.duration, "number");
    assert.ok(Number.isInteger(row.count));
    assert.equal(row.status, "READY");
    assert.equal(row.__typename, "Trip");
  }
  assert.deepEqual(profiles()[0].mocks, populated.mocks);
  assert.deepEqual(list.json, page([]));
  assert.deepEqual(detail.json, { data: { view: null } });
  assert.ok(!JSON.stringify(populated.report).includes(nodes[0].id));
});

test("generation requires an explicit schema, a selected list, supported types and one source of rows", () => {
  const withSchema = schema => profiles({ ...config, populated: { ...config.populated, generate: { schema } } });
  assert.throws(() => withSchema(schema.replace("title: String!", "description: String!")), /schema/i);
  assert.throws(() => withSchema(schema.replace("[Trip!]!", "Trip!")), /list/i);
  assert.throws(() => withSchema(schema.replace("trip(id: ID!): Trip", "trip(id: ID!): Other") +
    "type Other { id: ID!, title: String!, stops: [Stop!]! }"), /same GraphQL item type/);
  assert.throws(() => withSchema("scalar Money " + schema.replace("duration: Float!", "duration: Money!")), /scalar/i);
  assert.throws(() => profiles({ ...config, populated: { ...config.populated, item: {} } }), /choose/i);
  assert.throws(() => profiles({ ...config, populated: { ...config.populated, generate: { schema, count: 11 } } }));
  assert.throws(() => profiles(config, [{ ...list, document: list.document.replace("title liked", "title @skip(if: true) liked") }, detail]), /selected/);
});

test("manual detail mocks must match the requested ID and all fields shared with the selected card", () => {
  const entry = { ...config, populated: { visible: ["article"] }, detail: { operationName: "Trip" } };
  const card = { id: "fixture-a", title: "강릉", stops: [{ title: "해변" }] };
  const cards = { ...list, document: "query Favorites { list { nodes { id title stops { title } } totalCount } }", json: page([card]) };
  const read = { ...detail, document: "query Trip($id: ID!) { view: trip(id: $id) { id title stops { id title } } }",
    variables: { id: card.id }, json: { data: { view: { ...card, stops: [{ id: "stop", title: "해변" }] } } } };
  assert.deepEqual(profiles(entry, [cards, read])[0].mocks[1], { ...read, generated: true });
  const invalid = extra => assert.throws(() => profiles(entry, [cards, ...extra]), /detail|query|local|successful|selected/i);
  invalid([]);
  invalid([read, read]);
  invalid([{ ...read, variables: { id: "missing" } }]);
  invalid([{ ...read, url: "https://example.invalid/graphql" }]);
  invalid([{ ...read, url: "/other-graphql" }]);
  invalid([{ ...read, status: 403 }]);
  invalid([{ ...read, document: read.document.replace("query", "mutation") }]);
  invalid([{ ...read, document: read.document.replace("id: $id", "id: 1") }]);
  invalid([{ ...read, json: { data: { view: { ...read.json.data.view, id: "another" } } } }]);
  invalid([{ ...read, json: { data: { view: { ...read.json.data.view, stops: [{ id: "stop", title: "설악산" }] } } } }]);
  assert.throws(() => profiles(entry, [{ ...cards, json: page([card, card]) }, read]), /unique|duplicate/i);
});

test("Masil liked cards and per-ID shared details describe the same owner, days and stops", () => {
  const cards = masil.populatedReadMocks().LikedSharedRouteConnection.likedRouteConnection.nodes;
  const details = masil.likedRouteDetails();
  assert.deepEqual(details.map(trip => trip.id), cards.map(card => card.id));
  for (const [index, { stops, days, ...summary }] of details.entries()) {
    const { stops: compact, ...card } = cards[index];
    assert.deepEqual(summary, card);
    assert.deepEqual(days[0].stops, stops);
    for (const [position, stop] of stops.entries()) {
      assert.equal(stop.routeId, card.id);
      assert.equal(stop.dayId, days[0].id);
      assert.equal(stop.id, compact[position].id);
      assert.equal(stop.place.title, compact[position].place.title);
      assert.ok(!("verificationLat" in stop) && !("verificationLng" in stop));
    }
  }
});

test("a generated card opens its own detail without sending a GraphQL request to the app server", async t => {
  const calls = [];
  const app = await startProject(t, { "index.html": `<main></main><script type="module">
    async function request(query, variables) {
      const response = await fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ query, variables }) });
      return (await response.json()).data;
    }
    const main = document.querySelector("main");
    const cards = (await request(${JSON.stringify(list.document)})).list.nodes;
    if (cards.length) {
      const card = cards[1];
      main.innerHTML = "<article><button>" + card.title + "</button></article>";
      main.querySelector("button").onclick = async () => {
        const { view } = await request(${JSON.stringify(detail.document)}, { key: card.id });
        if (view.id === card.id && view.label === card.title) main.innerHTML = "<h2>상세 확인</h2>";
      };
    } else main.innerHTML = '<p id="empty">아직 없어요</p>';
  </script>` }, { plugins: [{ name: "mock-only", configureServer(vite) {
    vite.middlewares.use((req, res, next) => {
      if (req.url !== "/graphql") return next();
      calls.push(req.method);
      res.writeHead(400).end();
    });
  } }] });
  await writeFile(join(app.project, "app-storyboard.config.json"), JSON.stringify({
    startUrls: ["/"], network: { graphqlMocks: [list, detail] }, collectionVariants: [{ ...config, path: "/" }],
    scenarios: [{ name: "상세 조회", startUrl: "/", steps: [{ label: "상세 열기", selector: "article button",
      requiredOperations: [detail.operationName], expect: { text: ["상세 확인"] } }] }],
  }));
  const { manifest } = await analyzeProject(app);
  assert.deepEqual(calls, []);
  assert.deepEqual(manifest.collectionChecks.map(check => check.status), ["verified", "verified"]);
  const click = manifest.transitions.find(edge => edge.trigger === "scenario-click");
  assert.ok(click);
  const state = manifest.screens.flatMap(screen => screen.instances.flatMap(instance => instance.states))
    .find(state => state.id === click.to.stateId);
  assert.ok(state.network.responses.some(read => read.operation === "Trip" && read.source === "generated-mock" && read.outcome === "ok"));
});
