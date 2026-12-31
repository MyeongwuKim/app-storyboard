import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { Ajv } from "ajv";
import { progress } from "../experiments/ai-source-analysis/runner/quality.mjs";

function fixture() {
  const hash = "0".repeat(64), ref = { sourceRefs: ["src"] };
  const board = {
    schemaVersion: "1.1",
    project: { id: "project", name: "샘플", width: 390, height: 844, stack: ["React"], notes: "hiddenRaw" },
    metadata: {
      mode: "test", model: "fixture", revision: "test", contractHash: hash, started: "test", finished: "test",
      units: [{ id: "unit", files: ["App.jsx"], dependsOn: [], key: hash },
        { id: "other", files: [], dependsOn: ["unit"], key: hash }],
      sourceHashes: { "App.jsx": hash }, componentHashes: { app: hash, card: hash },
      usage: { sessions: 1, inputTokens: null, outputTokens: null, readOperations: 0, sourceBytes: 0,
        returnedBytes: 0, distinctFiles: 0, retries: 0, timeouts: 0, failures: 0 },
    },
    sources: [{ id: "src", file: "App.jsx", line: 21, end: 24, symbol: "envHidden" }],
    routes: [{ ...ref, id: "route", path: "/home?x=hiddenRaw", componentRef: "app" }],
    screens: [{ ...ref, id: "home", name: "Home", routeRef: "route", componentRef: "app", status: "sample",
      states: ["start", "end"], defaultStateRef: "start" }],
    states: ["start", "end"].map(id => ({ ...ref, id, name: id, screenRef: "home", rootRef: "btn",
      status: "sample", condition: "Bearer hiddenRaw", controls: { role: "hiddenRaw" } })),
    components: [{ ...ref, id: "app", name: "App", children: ["card"] },
      { ...ref, id: "card", name: "Card", props: ["title", "token=hiddenRaw"] }],
    dependencies: [{ ...ref, id: "api", kind: "API", name: "GET /items", componentRefs: ["app"], fields: ["items"] },
      { ...ref, id: "hook", kind: "Hook", name: "useCards", componentRefs: ["card"], fields: ["title"],
        upstreamRefs: ["api"], status: "inferred" }],
    samples: [{ ...ref, id: "items", name: "Items", dependencyRef: "hook", data: [{ title: "hiddenRaw" }] }],
    elements: [{ ...ref, id: "btn", tag: "button", text: "hiddenRaw", componentRef: "card",
      props: { title: "hiddenRaw" }, actionRefs: ["open"] }],
    actions: [{ ...ref, id: "open", elementRef: "btn", label: "열기", trigger: "click", kind: "state", handler: "hiddenRaw" }],
    transitions: [{ ...ref, id: "next", from: "start", to: "end", status: "source", actionRef: "open",
      change: "hiddenRaw", query: { key: "hiddenRaw" } }],
    layouts: [], assets: [], styles: [],
  };
  board.metadata.progress = progress(board);
  return board;
}

// 요청마다 실제 프로세스의 stdout 한 줄을 기다려 알림 응답과 프로토콜 외 출력도 검출한다.
async function client(t, board = fixture()) {
  const cwd = await mkdtemp(join(tmpdir(), "mcp-board-"));
  const initial = JSON.stringify(board);
  const file = join(cwd, "saved.json");
  await writeFile(file, initial);
  const child = spawn(process.execPath, [join(process.cwd(), "packages/cli/bin/app-storyboard.js"), "mcp", "--board", file],
    { cwd, env: { ...process.env, TEST_API_KEY: "envHidden", APP_STORYBOARD_MAX_AI_CALLS: "0" } });
  const exit = once(child, "close");
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  t.after(async () => {
    child.stdin.end();
    const [code] = await exit;
    try {
      assert.equal(code, 0, stderr);
      assert.equal(stderr, "");
      assert.deepEqual(await readdir(cwd), ["saved.json"]);
      assert.equal(await readFile(file, "utf8"), initial);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
  let serial = 0;
  const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  async function receive() {
    const { value } = await reader.next();
    assert.ok(value, stderr);
    assert.ok(!value.includes(cwd));
    assert.doesNotMatch(value, /hiddenRaw|envHidden|\.\.\/other|passwordReset/i);
    return JSON.parse(value);
  }
  async function rpc(method, params) {
    const id = "요청" + ++serial;
    send({ method, params, id });
    const reply = await receive();
    assert.equal(reply.jsonrpc, "2.0");
    assert.equal(reply.id, id);
    return reply;
  }
  async function start(protocolVersion) {
    const { result } = await rpc("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(result.protocolVersion, protocolVersion);
    send({ method: "notifications/initialized" });
  }
  return { start, rpc, call: (name, args = {}) => rpc("tools/call", { name, arguments: args }),
    raw: line => { child.stdin.write(line + "\n"); return receive(); } };
}

test("MCP advertises and returns schema-checked read-only board data without raw values", async t => {
  const { start, rpc, call } = await client(t);
  await start("2025-11-25");
  const { result: { tools } } = await rpc("tools/list");
  const outputs = {}, ajv = new Ajv();
  const args = { get_props_and_data: { componentId: "card" }, get_evidence: { id: "next" },
    get_impact: { id: "api" }, preview_reanalysis: { id: "src" } };
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.inputSchema.additionalProperties, false);
    const input = args[tool.name] ?? (tool.inputSchema.properties.screenId ? { screenId: "home" } : {});
    assert.ok(ajv.validate(tool.inputSchema, input));
    const { result } = await call(tool.name, input);
    assert.ok(!result.isError, tool.name);
    assert.ok(ajv.validate(tool.outputSchema, result.structuredContent));
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    outputs[tool.name] = result.structuredContent;
  }
  assert.equal(outputs.get_project.name, "샘플");
  assert.equal(outputs.list_pages.items[0].id, "home");
  assert.equal(outputs.list_routes.items[0].path, "/home");
  assert.equal(outputs.get_screen.defaultStateRef, "start");
  assert.deepEqual(outputs.get_component_tree.items.map(x => x.id), ["app", "card"]);
  assert.deepEqual(outputs.get_props_and_data.props, ["title"]);
  assert.deepEqual(outputs.get_props_and_data.dependencies.map(d => [d.id, d.direct]), [["hook", true], ["api", false]]);
  assert.equal(outputs.list_states.total, 2);
  assert.equal(outputs.list_flows.items[0].to, "end");
  assert.equal(outputs.get_impact.items[0].id, "home");
  assert.equal(outputs.get_evidence.items[0].line, 21);
  assert.equal(outputs.get_storyboard_location.filename, "saved.json");
  assert.deepEqual(outputs.preview_reanalysis, { previewOnly: true, screenIds: ["home"], unitIds: ["unit", "other"],
    screenCount: 1, unitCount: 2 });
  const slice = await call("list_states", { screenId: "home", offset: 1, limit: 1 });
  assert.deepEqual(slice.result.structuredContent.items.map(s => s.id), ["end"]);
});

test("MCP handles malformed lines, unknown IDs and path injection and remains usable", async t => {
  const { start, rpc, raw, call } = await client(t);
  assert.ok((await rpc("tools/list")).error);
  await start("2025-06-18");
  for (const bad of ["{", "a".repeat(65537)]) assert.equal((await raw(bad)).error.code, -32700);
  assert.equal((await rpc("resources/read", { uri: "file:///etc/passwd" })).error.code, -32601);
  for (const [name, input] of [["get_screen", {}], ["get_impact", { id: "../other" }], ["__proto__", {}],
    ["get_project", { file: "../other" }], ["list_pages", { limit: 26 }], ["list_pages", { limit: "1" }],
    ["preview_reanalysis", { id: "app", write: true }], ["get_screen", null]])
    assert.equal((await call(name, input)).error.code, -32602);
  assert.equal((await call("get_screen", { screenId: "missing" })).result.isError, true);
  assert.deepEqual((await rpc("ping")).result, {});
});

test("redacted IDs remain distinct and usable across screen, evidence, tree, impact and preview lookups", async t => {
  const board = fixture();
  board.project.id = "ref-1";
  board.screens[0].id = board.screens[0].name = "passwordReset";
  for (const state of board.states) state.screenRef = "passwordReset";
  board.components[0].id = board.routes[0].componentRef = board.screens[0].componentRef = "passwordResetPage";
  board.dependencies[0].componentRefs = ["passwordResetPage"];
  board.metadata.componentHashes.passwordResetPage = board.metadata.componentHashes.app;
  delete board.metadata.componentHashes.app;
  board.metadata.progress = progress(board);
  const { start, call } = await client(t, board);
  await start("2025-11-25");
  const query = async (name, args) => (await call(name, args)).result.structuredContent;
  const [{ id: screenId, componentRef: componentId }] = (await query("list_pages")).items;
  assert.equal(new Set([board.project.id, screenId, componentId]).size, 3);
  assert.equal((await query("get_screen", { screenId })).componentRef, componentId);
  assert.equal((await query("get_component_tree", { screenId })).items[0].id, componentId);
  assert.equal((await query("get_props_and_data", { componentId })).id, componentId);
  assert.equal((await query("get_evidence", { id: screenId })).items[0].id, "src");
  assert.equal((await query("get_impact", { id: componentId })).items[0].id, screenId);
  assert.deepEqual((await query("preview_reanalysis", { id: componentId })).screenIds, [screenId]);
  assert.equal((await call("get_screen", { screenId: "passwordReset" })).result.isError, true);
});
