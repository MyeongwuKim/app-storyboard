import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, realpath, rm, symlink, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { claudeStatus, runClaude } from "../packages/cli/dist/direct-claude.js";
import { measureAnalysis, sourceUsage } from "../packages/cli/dist/progress.js";

const runner = join(process.cwd(), "experiments/ai-source-analysis/runner");
async function fixture(t) {
  const store = await realpath(await mkdtemp(join(tmpdir(), "direct-claude-")));
  const work = join(store, "analysis");
  const root = join(store, "web");
  const executable = join(store, "fake.cjs");
  const before = { ...process.env };
  t.after(async () => {
    for (const key of ["APP_STORYBOARD_CLAUDE", "APP_STORYBOARD_MAX_AI_CALLS", "STORYBOARD_CLAUDE_MODEL"]) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    await rm(store, { recursive: true, force: true });
  });
  process.env.APP_STORYBOARD_CLAUDE = executable;
  process.env.STORYBOARD_CLAUDE_MODEL = "fixture-model";
  process.env.APP_STORYBOARD_MAX_AI_CALLS = "1";
  await mkdir(join(work, "units"), { recursive: true });
  await mkdir(root);
  await writeFile(join(root, "App.jsx"), "throw Error('NEVER EXECUTE')\nexport const App = () => <b>Hello</b>");
  await writeFile(join(root, "secret.json"), "PRIVATE");
  await symlink(join(root, "secret.json"), join(root, "link.json"));
  await writeFile(join(work, "session.json"), JSON.stringify({ root }));
  return { store, work, run: (deadline = Date.now() + 15000) => runClaude(store, work, "Analyze", deadline, runner),
    fake: script => writeFile(executable, "#!/usr/bin/env node\n" + script, { mode: 0o700 }) };
}

test("Claude Code reports unavailable, signed out, unknown and authenticated without returning private data", async t => {
  const { fake } = await fixture(t);
  assert.deepEqual(await claudeStatus(), { installed: false, authenticated: null });
  for (const loggedIn of [false, null, true]) {
    await fake(`require("node:assert/strict").deepEqual(process.argv.slice(2),["auth","status"]);
      console.log(JSON.stringify({loggedIn:${loggedIn},email:"PRIVATE"}));
      process.exitCode = ${loggedIn ? 0 : 1};`);
    assert.deepEqual(await claudeStatus(), { installed: true, authenticated: loggedIn });
  }
});

test("the Claude adapter exposes only the source reader and draft units via local stdio", async t => {
  const { fake, store, work, run } = await fixture(t);
  await fake(`
    const fs = require("node:fs");
    const args = process.argv.slice(2), option = k => args[args.indexOf(k)+1];
    const params = (name,op,data) => ({name, arguments:{op,...data}});
    const requests = [
      ["initialize",{protocolVersion:"2025-06-18"}], ["tools/list"],
      ...[
        params("source","list",{args:[]}),params("source","search",{args:["Hello"]}),
        params("source","read",{args:["App.jsx:2"]}),params("source","read",{args:["secret.json"]}),
        params("source","read",{args:["link.json"]}),params("source","read",{args:["../analysis/session.json"]}),
        params("source","exec",{args:["App.jsx"]}),params("Bash","list",{args:[]}),
        params("units","write",{unit:{id:"../session",files:[],dependsOn:[]}}),
        params("units","read",{id:"../session"}),params("units","remove",{id:"../session"}),
        params("units","write",{unit:{id:"unsafe",script:"run"}}),
        params("units","write",{unit:{id:"page",files:["App.jsx"],dependsOn:[]}}),
        params("units","read",{id:"page"}),params("units","list",{})
      ].map(data=>["tools/call",data])
    ].map(([method,params],id)=>JSON.stringify({jsonrpc:"2.0",method,id,params})).join("\\n")+"\\n";
    const {command,args:argv} = JSON.parse(option("--mcp-config")).mcpServers.storyboard;
    const result = require("node:child_process").execFileSync(command,argv,{input:requests,encoding:"utf8"});
    fs.writeFileSync("trace.json",JSON.stringify({args,prompt:fs.readFileSync(0,"utf8"),result:result.trim().split("\\n").map(JSON.parse)}));
    console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"PRIVATE",
      usage:{input_tokens:9,cache_creation_input_tokens:4,cache_read_input_tokens:3,output_tokens:5,secret:"PRIVATE"}}));
  `);
  const usage = await measureAnalysis(async () => { await run(); return sourceUsage(); });
  assert.deepEqual(usage, { calls: 1, cached: 0, input: 16, output: 5 });
  const { args, prompt, result } = JSON.parse(await readFile(join(work, "trace.json"), "utf8"));
  assert.ok(args.includes("--strict-mcp-config") && args.includes("--restricted") && args.includes("--no-session-persistence"));
  assert.equal(args[args.indexOf("--tools")+1], "");
  assert.equal(args[args.indexOf("--permission-mode")+1], "dontAsk");
  assert.equal(args[args.indexOf("--model")+1], "fixture-model");
  assert.deepEqual(args.slice(args.indexOf("--allowedTools")+1,args.indexOf("--disallowedTools")),
    ["mcp__storyboard__source","mcp__storyboard__units"]);
  assert.match(prompt, /Analyze/);
  assert.match(prompt, /JSON author contract/);
  assert.deepEqual(result[1].result.tools.map(t => t.name), ["source", "units"]);
  const outputs = result.slice(2).map(row => row.result);
  assert.equal(outputs[0].content[0].text.trim(), "App.jsx");
  for (const r of outputs.slice(1,3)) assert.match(r.content[0].text, /2 export const App/);
  for (const r of outputs.slice(3,12)) assert.equal(r.isError, true);
  assert.equal(outputs[12].content[0].text, "ok");
  assert.equal(JSON.parse(outputs[13].content[0].text).id, "page");
  assert.equal(outputs[14].content[0].text, "page.json");
  assert.deepEqual(await readdir(join(work,"units")), ["page.json"]);
  assert.deepEqual(JSON.parse((await readFile(join(work, "reads.ndjson"),"utf8")).trim().split("\n").at(-1)).visited[0].lines,[2]);
  const log = await readFile(join(store,"usage.ndjson"),"utf8");
  assert.doesNotMatch(log,/PRIVATE|Hello/);
  assert.equal(JSON.parse(log).success,true);
});

test("time and shared AI budgets stop Claude before spawning, provider errors stay private", async t => {
  const { store, fake, run } = await fixture(t);
  await assert.rejects(run(Date.now()), /time budget/);
  process.env.APP_STORYBOARD_MAX_AI_CALLS = "0";
  await assert.rejects(measureAnalysis(() => run()), /AI call limit/);
  assert.deepEqual((await readdir(store)).sort(), ["analysis","web"]);
  process.env.APP_STORYBOARD_MAX_AI_CALLS = "1";
  await fake('console.log(JSON.stringify({type:"result",subtype:"success",is_error:true,result:"PRIVATE"}))');
  await assert.rejects(measureAnalysis(() => run()), /Claude analysis did not succeed/);
  const log = await readFile(join(store, "usage.ndjson"), "utf8");
  assert.doesNotMatch(log,/PRIVATE/);
  assert.equal(JSON.parse(log).success,false);
});

test("direct assembles a source-cited Claude draft and reuses it offline without issuing QA proof", async t => {
  const { store, fake } = await fixture(t);
  const ref = { sourceRefs: ["source"] };
  const unit = {
    id: "page", files: [], dependsOn: [],
    project: { id: "example", name: "Test", stack: ["React"], width: 390, height: 844, notes: "Test" },
    sources: [{ id: "source", file: "App.jsx", line: 2 }],
    routes: [{ ...ref, id: "route", path: "/", componentRef: "app" }],
    components: [{ ...ref, id: "app", name: "App" }],
    screens: [{ ...ref, id: "home", routeRef: "route", componentRef: "app", name: "Home",
      defaultStateRef: "start", states: ["start"], status: "reconstructed" }],
    states: [{ ...ref, id: "start", name: "Home", screenRef: "home", rootRef: "label", status: "reconstructed" }],
    elements: [{ ...ref, id: "label", tag: "b", text: "Hello" }]
  };
  await fake(`
    const args = process.argv.slice(2);
    const config = JSON.parse(args[args.indexOf("--mcp-config")+1]).mcpServers.storyboard;
    const input = [
      {name:"source", arguments:{op:"read",args:["App.jsx:2"]}},
      {name:"units", arguments:{op:"write",unit:${JSON.stringify(unit)}}}
    ].map((params,id)=>JSON.stringify({jsonrpc:"2.0",id,method:"tools/call",params})).join("\\n")+"\\n";
    require("node:fs").readFileSync(0);
    require("node:child_process").execFileSync(config.command, config.args, {input});
    console.log(JSON.stringify({type:"result",subtype:"success",is_error:false}));
  `);
  const run = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      "packages/cli/bin/app-storyboard.js", "direct", "--project", join(store, "web"),
      "--output", join(store, "cache"), "--provider", "claude"
    ], { env: { ...process.env, APP_STORYBOARD_CODEX: join(store,"no-codex") } });
    return JSON.parse(stdout);
  };
  const first = await run();
  assert.equal(first.draftHit, true);
  assert.equal(first.hit, false);
  assert.match(first.incomplete, /Claude draft/i);
  assert.ok(!(await readdir(first.work)).includes("completed.json"));
  process.env.APP_STORYBOARD_MAX_AI_CALLS = "0";
  process.env.APP_STORYBOARD_CLAUDE = join(store, "no-claude");
  const cached = await run();
  assert.equal(cached.boardHash, first.boardHash);
  assert.equal(cached.hit, false);
});
