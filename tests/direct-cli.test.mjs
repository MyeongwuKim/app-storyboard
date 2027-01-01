import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = join(process.cwd(), "packages/cli/bin/app-storyboard.js");

test("direct QA needs the cited component lines at the same version, even after a router read", async () => {
  const { checkSourceEvidence } = await import("../packages/cli/dist/direct-command.js");
  const board = {
    metadata: { sourceHashes: { "App.jsx": "current" } },
    sources: [{ id: "router", file: "App.jsx", line: 1 }, { id: "jsx", file: "App.jsx", line: 4, end: 5 }],
    components: [{ id: "app", sourceRefs: ["jsx"] }],
    screens: [{ id: "page", componentRef: "app", sourceRefs: ["router"] }]
  };
  const read = (lines, hash = "current") => JSON.stringify({ visited: [{ file: "App.jsx", hash, lines }] });
  for (const reads of [read([1]), read([1,4]), read([1,4,5], "old")])
    assert.throws(() => checkSourceEvidence(board, reads), /QA missing source/);
  checkSourceEvidence(board, read([1,4]) + "\n" + read([5]));
});

async function fixture(t, env = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "direct-cli-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "web app");
  await mkdir(project);
  await writeFile(join(project, "App.jsx"), "export const App = () => <button>Back</button>");
  const run = async (...args) => {
    const { stdout } = await exec(process.execPath, [cli, "direct", "--project", project, ...args], {
      env: { ...process.env, HOME: root, APP_STORYBOARD_CODEX: join(root, "no-provider"), ...env }
    });
    return JSON.parse(stdout);
  };
  return { root, project, run };
}

test("zero AI budget stops direct before Codex starts", async t => {
  const { run } = await fixture(t, { APP_STORYBOARD_MAX_AI_CALLS: "0" });
  await assert.rejects(run(), /AI call limit reached/);
});

test("direct keeps the Codex work area separate and refuses an input or redirected destination", async t => {
  const { root, project, run } = await fixture(t);
  const started = await run("--prepare");
  assert.equal(started.draftHit, false);
  assert.equal(started.hit, false);
  assert.equal((await run("--status")).work, started.work);
  assert.ok(!started.work.startsWith(project));
  await symlink(project, join(root, "link"));
  await assert.rejects(run("--prepare", "--output", join(project, "results")), /outside/i);
  await assert.rejects(run("--prepare", "--output", join(root, "link", "redirected")), /outside|symbolic/i);
  await assert.rejects(run("--export", join(root, "empty.html")), /draft/i);
  await assert.rejects(run("--verify"), /draft/i);
});

test("a cold direct run needs Codex and never marks an unavailable provider as a cache hit", async t => {
  const { run } = await fixture(t);
  await assert.rejects(run(), /Codex.*unavailable/i);
  const report = await run("--status");
  assert.deepEqual([report.hit, report.draftHit, report.html], [false, false, null]);
});

test("a session draft reopens and exports offline but cannot be exported after an input edit", async t => {
  const { root, project, run } = await fixture(t, { APP_STORYBOARD_MAX_AI_CALLS: "0" });
  await writeFile(join(project, "theme.css"), ".button { color: red }");
  const { runner, work } = await run("--prepare");
  await exec(process.execPath, [join(runner, "files.mjs"), work, "read", "App.jsx", "theme.css"]);
  const ref = { sourceRefs: ["src"] };
  const unit = {
    id: "page", files: [], dependsOn: [],
    project: { id: "example", name: "Test", stack: ["React"], width: 390, height: 844, notes: "Test" },
    sources: [{ id: "src", file: "App.jsx", line: 1 }, { id: "css", file: "theme.css", line: 1 }],
    routes: [{ ...ref, id: "route", path: "/", componentRef: "app" }],
    components: [{ ...ref, id: "app", name: "App" }],
    screens: [{ ...ref, id: "home", routeRef: "route", componentRef: "app", name: "Home",
      defaultStateRef: "start", states: ["start"], status: "partial", reason: "No handler" }],
    states: [{ ...ref, id: "start", name: "Home", screenRef: "home", rootRef: "btn", status: "partial", reason: "No handler" }],
    elements: [{ sourceRefs: ["src", "css"], id: "btn", tag: "button", text: "Back",
      visual: { sheets: ["css"], classes: "button" } }]
  };
  await writeFile(join(work, "units/page.json"), JSON.stringify(unit));
  const draft = await run("--assemble");
  assert.equal(draft.hit, false);
  assert.equal(draft.pages[0].stage, "blocked");
  assert.equal((await run()).boardHash, draft.boardHash);
  const out = join(root, "saved.html");
  await run("--export", out);
  assert.deepEqual(await readFile(out), await readFile(draft.html));
  await assert.rejects(run("--export", out), /EEXIST/);
  await writeFile(join(project, "theme.css"), ".button { color: blue }");
  const pending = await run("--status");
  assert.equal(pending.designOnly, true);
  assert.deepEqual(pending.plan.changes.map(c => [c.kind, c.file]), [["modified","theme.css"]]);
  assert.deepEqual(pending.plan.reuse, ["page"]);
  const refresh = await run();
  assert.notEqual(refresh.boardHash, draft.boardHash);
  assert.equal(refresh.hit, false);
  assert.equal(JSON.parse(await readFile(refresh.board, "utf8")).elements[0].computed.style.color, "blue");
  assert.equal((await run()).boardHash, refresh.boardHash);
  await writeFile(join(project, "App.jsx"), "export const App = () => null");
  const modified = await run("--status");
  assert.deepEqual(modified.stale, ["page"]);
  assert.ok(modified.plan.pages.includes("home"));
  const lastGood = await readFile(refresh.html);
  await assert.rejects(run(), /AI call limit reached/);
  assert.deepEqual(await readFile(refresh.html), lastGood);
  await assert.rejects(run("--export", join(root, "changed.html")), /draft/i);
});

test("a direct draft preserves citations and submit semantics without creating a live form control", async () => {
  const { normalizeDirectUnit } = await import("../packages/cli/dist/direct-command.js");
  const original = JSON.stringify({
    elements: [
      { tag: "button", attrs: { type: "submit" }, sourceRefs: ["first", "second", "first"] },
      { tag: "input", attrs: { type: "submit" }, sourceRefs: ["missing"] }
    ],
    actions: [{ id: "save", trigger: "submit" }]
  });
  const result = JSON.parse(normalizeDirectUnit(original));
  assert.deepEqual(result.elements[0].sourceRefs, ["first", "second"]);
  assert.equal(result.elements[0].attrs.type, "button");
  assert.equal(result.elements[0].props.type, "submit");
  assert.deepEqual(result.elements[1], JSON.parse(original).elements[1]);
  assert.deepEqual(result.actions, JSON.parse(original).actions);
  const unchanged = JSON.stringify(result, null, 2);
  assert.equal(normalizeDirectUnit(unchanged), unchanged);
});

test("providers never share analysis or fall back silently", async t => {
  const { run } = await fixture(t);
  const codex = await run("--prepare");
  const claude = await run("--provider","claude","--prepare");
  assert.notEqual(codex.store,claude.store);
  assert.match(JSON.parse(await readFile(join(claude.store,"session.json"))).model,/Claude/);
  await assert.rejects(run("--provider","unknown","--prepare"),/unsupported provider/i);
  await assert.rejects(run("--provider","claude","--verify"),/independent/i);
});

test("file tools mask private literals and retain evidence positions", async t => {
  const { project,run } = await fixture(t);
  const { work, runner } = await run("--prepare");
  await writeFile(join(project,"App.jsx"), 'const config = {apiKey: "test-value-abc"}\nconst mail = "person@example.org"\nconst Home = () => <main/>');
  const {stdout} = await exec(process.execPath,[join(runner,"files.mjs"),work,"read","App.jsx"]);
  assert.doesNotMatch(stdout,/test-value-abc|person@/);
  assert.match(stdout,/3 const Home/);
  await writeFile(join(project,"config.yaml"),"apiKey: sample-test\nsecret: |\n  hidden-block");
  await writeFile(join(project,"storage.json"),'{"cookies":[],"origins":[]}');
  const read = (...args) => exec(process.execPath,[join(runner,"files.mjs"),work,...args]);
  await assert.rejects(read("read","config.yaml"),/Excluded sensitive/);
  await assert.rejects(read("read","storage.json"),/Excluded sensitive/);
  assert.match((await read("search","Home")).stdout,/3 const Home/);
});

test("commit comparison checks source hashes, keeps HEAD and embeds independent offline frames", async t => {
  const {root,project,run} = await fixture(t,{APP_STORYBOARD_MAX_AI_CALLS:"0"});
  const git = async (...args) => (await exec("git",["-C",project,"-c","user.name=Test","-c","user.email=test@example.invalid","-c","commit.gpgSign=false","-c","core.hooksPath=/dev/null",...args])).stdout.trim();
  await git("init","-q");
  const css = color => "button{color:"+color+";background-image:url('./assets/logo.png')}";
  await mkdir(join(project,"assets"));
  const logo = join(project,"assets/logo.png");
  await writeFile(logo,Buffer.from("89504e470d0a1a0a","hex"));
  await git("add","assets/logo.png");
  const change = async color => {
    await writeFile(join(project,"app.css"), css(color));
    await git("add","App.jsx","app.css");
    await git("commit","-qm",color);
    return git("rev-parse","HEAD");
  };
  const from = await change("red");
  const {runner,work} = await run("--prepare");
  const ref = {sourceRefs:["jsx"]};
  const unit = {id:"page",files:[],dependsOn:[],project:{id:"project",name:"test",stack:["React"],width:390,height:844,notes:"Fixture"},
    sources:[{id:"jsx",file:"App.jsx",line:1},{id:"css",file:"app.css",line:1}],
    routes:[{...ref,id:"r",path:"/",componentRef:"app"}],components:[{...ref,id:"app",name:"App"}],
    screens:[{...ref,id:"s",routeRef:"r",componentRef:"app",name:"Home",states:["home"],defaultStateRef:"home",status:"partial",reason:"fixture"}],
    states:[{...ref,id:"home",name:"Home",screenRef:"s",rootRef:"b",status:"partial",reason:"fixture"}],
    elements:[{id:"b",tag:"button",text:"Back",sourceRefs:["jsx","css"],visual:{sheets:["css"]}}]};
  await exec(process.execPath,[join(runner,"files.mjs"),work,"read","App.jsx","app.css"]);
  await writeFile(join(work,"units/page.json"), JSON.stringify(unit));
  await run("--assemble");
  // 감시 실행이 커밋 직전이라도 실제 파일이 일치하면 그 보드를 찾는다.
  await writeFile(join(project,"app.css"),css("blue"));
  const {store} = await run();
  const to = await change("blue");
  const out = join(root,"diff.html");
  const compare = (a,b) => exec(process.execPath,[cli,"compare","--project",project,"--store",store,"--from="+a,"--to",b,"--output",out]);
  await assert.rejects(compare("--help","HEAD"),/revision/i);
  await assert.rejects(compare(from,"none"),/revision/i);
  const {stdout} = await compare(from,"HEAD");
  assert.equal(JSON.parse(stdout).to,to);
  assert.match(await readFile(out,"utf8"),/sandbox="allow-scripts"/);
  await assert.rejects(compare(from,to),/EEXIST/);
  assert.equal(await git("status","--short"),"");
  assert.equal(await git("rev-parse","HEAD"),to);
  // Git 기록의 이미지와 다른 분석본을 같은 커밋으로 채택하지 않는다.
  const isolated = await run("--prepare","--output",join(root,"test-private"));
  await writeFile(logo,Buffer.from("89504e470d0a1a0a0001","hex"));
  await exec(process.execPath,[join(runner,"files.mjs"),isolated.work,"read","App.jsx","app.css"]);
  await writeFile(join(isolated.work,"units/page.json"),JSON.stringify(unit));
  const dirty = await run("--output",isolated.store,"--assemble");
  assert.ok(JSON.parse(await readFile(dirty.board)).design.resources.some(r=>r.file==="assets/logo.png"));
  await assert.rejects(exec(process.execPath,[cli,"compare","--project",project,"--store",isolated.store,
    "--from",to,"--to","HEAD","--output",join(root,"dirty.html")]),/No verified saved input/);
});

test("interrupted provider preserves only cited units and yields a draft, not a QA receipt, after restart",async t=>{
  const {root,project}=await fixture(t);
  const provider=join(root,"simulate.cjs");
  const output=join(root,"proof");
  const reader=join(process.cwd(),"experiments/ai-source-analysis/runner/files.mjs");
  const {chmod}=await import("node:fs/promises");
  await writeFile(provider,`#!/usr/bin/env node
const fs=require("node:fs"), ref={sourceRefs:["source"]}
process.stdin.resume()
process.stdin.on("end",()=>{
 if (!fs.existsSync("units/inventory.json")) {
   require("node:child_process").execFileSync(process.execPath,[${JSON.stringify(reader)},".","read","App.jsx"])
   const u={id:"inventory",dependsOn:[],files:["App.jsx"],sources:[{id:"source",file:"App.jsx",line:1}],
     project:{id:"demo",name:"Demo",stack:["React"],width:390,height:844,notes:"test"},
     routes:[{...ref,id:"r",path:"/",componentRef:"app"}]}
   fs.writeFileSync("units/inventory.json",JSON.stringify(u))
   fs.writeFileSync("units/page.json","{")
   process.exit(1)
 }
 if(fs.existsSync("units/page.json"))process.exit(2)
 fs.writeFileSync("units/page.json",JSON.stringify({id:"page",dependsOn:["inventory"],files:["App.jsx"],
   components:[{...ref,id:"app",name:"App"}],
   screens:[{...ref,id:"home",routeRef:"r",componentRef:"app",name:"Home",defaultStateRef:"start",states:["start"],status:"partial",reason:"No handler"}],
   states:[{...ref,id:"start",screenRef:"home",name:"Home",rootRef:"btn",status:"partial",reason:"No handler"}],
   elements:[{...ref,id:"btn",tag:"button",text:"Back"}]}))
})
`);
  await chmod(provider,0o700);
  const run=async(...args)=>JSON.parse((await exec(process.execPath,[cli,"direct","--project",project,"--output",output,...args],
    {env:{...process.env,APP_STORYBOARD_CODEX:provider,APP_STORYBOARD_MAX_AI_CALLS:"1"}})).stdout);
  await assert.rejects(run(),/Codex analysis failed .*exit 1/);
  const info=await run("--status");
  assert.deepEqual(info.recovery.continued,["inventory"]);
  assert.deepEqual(info.recovery.pending,["r"]);
  assert.equal(info.recovery.repair.length,1);
  assert.equal(info.draftHit,false);
  assert.deepEqual(info.unitProgress.map(x=>x.stage).sort(),["analyzed","failed","pending"]);
  await writeFile(join(output,"writer.lock"),String(process.pid));
  await assert.rejects(run(),/writer owns/);
  await writeFile(join(output,"writer.lock"),"99999999");
  const resumed=await run();
  assert.equal(resumed.draftHit,true);
  assert.equal(resumed.hit,false);
  assert.equal(resumed.sourceReads.readLines,0);
  assert.deepEqual(resumed.unitProgress.map(x=>x.stage),["awaiting-review","awaiting-review"]);
  const board=JSON.parse(await readFile(resumed.board,"utf8"));
  assert.equal(board.metadata.usage.readOperations,0);
  assert.equal((await run()).boardHash,resumed.boardHash);

  // 검증 세션에서 원본 열람 전, 예측본 복사 실패 후, 표본 변경 후의 공개를 각각 거부한다.
  await writeFile(provider,`#!/usr/bin/env node
const fs=require("node:fs")
let text=""
process.stdin.on("data",chunk=>text+=chunk)
process.stdin.on("end",async()=>{
 const url=text.match(/http:\\/\\/127[.]0[.]0[.]1:[0-9]+\\/[^ ]+[.]html/)[0]
 const get=async()=>{const response=await fetch(url);await response.text();return response.status}
 const truth={samples:[{file:"App.jsx",line:1,expected:"App"}]}
 fs.writeFileSync("truth.json",JSON.stringify(truth))
 const statuses=[await get()]
 require("node:child_process").execFileSync(process.execPath,[${JSON.stringify(reader)},".","read","App.jsx"])
 fs.writeFileSync("prediction.json","occupied")
 statuses.push(await get(),await get())
 fs.unlinkSync("prediction.json")
 statuses.push(await get())
 truth.samples[0].expected="edited"
 fs.writeFileSync("truth.json",JSON.stringify(truth))
 statuses.push(await get())
 fs.writeFileSync("statuses.json",JSON.stringify(statuses))
 fs.writeFileSync("isolation.json",JSON.stringify(process.argv.slice(2)))
})
`);
  const {readdir}=await import("node:fs/promises");
  const prior=new Set(await readdir(resumed.work));
  await assert.rejects(run("--verify"),/Missing independent Playwright/);
  const review=(await readdir(resumed.work)).find(name=>name.startsWith("review-")&&!prior.has(name));
  assert.deepEqual(JSON.parse(await readFile(join(resumed.work,review,"statuses.json"),"utf8")),[403,403,403,200,403]);
  const args=JSON.parse(await readFile(join(resumed.work,review,"isolation.json"),"utf8"));
  const progress=JSON.parse(await readFile(join(resumed.work,review+".progress.json"),"utf8"));
  assert.equal(progress.stage,"unverified");
  assert.equal(progress.boardHash,resumed.boardHash);
  assert.ok(progress.saved.includes("truth.json"));
  assert.ok(args.includes("--ignore-user-config"));
  assert.ok(args.some(arg=>arg.includes("--isolated")&&arg.includes("--executable-path")&&arg.includes("--allowed-origins")&&!arg.includes("cdp-endpoint")));
  assert.equal((await run("--status")).hit,false);
});
