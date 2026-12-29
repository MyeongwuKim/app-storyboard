import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);

// 분석 프로세스와 대역을 격리해 다른 테스트의 환경 변수에 영향을 주지 않는다.
async function fixture(t) {
  const work = await mkdtemp(join(tmpdir(), "storyboard-budget-"));
  t.after(() => rm(work,{recursive:true,force:true}));
  const agent = join(work,"fake.cjs");
  const attempts = join(work,"attempts");
  await writeFile(attempts,"");
  await writeFile(agent,`#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0,"utf8");
fs.appendFileSync(process.env.ATTEMPTS, Buffer.byteLength(prompt) + "\\n");
if (prompt.includes("SIMULATE_FAILURE")) process.exit(1);
if (process.argv.includes("--json")) {
  const usage = { input_tokens: 42, cached_input_tokens: 12, output_tokens: 9 };
  console.log(JSON.stringify({type:"item.completed",item:{text:"PRIVATE_TEXT"},usage}));
  if (prompt.includes("INVALID")) usage.input_tokens = -1;
  if (!prompt.includes("ABSENT")) console.log(JSON.stringify({type:"turn.completed",usage}));
}
const {files} = JSON.parse(prompt.split("Input data:\\n").at(-1));
const answer = files ? {
  app:{summary:"Fixture",stack:["React"],devScript:null},targets:[],scenarios:[],fixtures:[],
  files:files.map(f=>({path:f.path,summary:"Original declaration",
    evidence:{file:f.sourcePath,line:1,quote:f.content.split("\\t")[1].trim()}}))
} : {ok:true};
fs.writeFileSync(process.argv[process.argv.indexOf("--output-last-message")+1], JSON.stringify(answer));
`,{mode:0o700});
  return async (limit, body) => {
    const env = {...process.env,APP_STORYBOARD_CODEX:agent,ATTEMPTS:attempts,WORK:work};
    if (limit === undefined) delete env.APP_STORYBOARD_MAX_AI_CALLS;
    else env.APP_STORYBOARD_MAX_AI_CALLS = limit;
    const code = `
      import {askCodex,discoverProject} from "./packages/cli/dist/discovery.js";
      import {measureAnalysis} from "./packages/cli/dist/progress.js";
      import {openAnalysisCache} from "./packages/cli/dist/analysis-cache.js";
      const ask = (text = "산책") => askCodex("discover", "test", {text});
      const main = async () => { ${body} };
      console.log(JSON.stringify(await main()));
    `;
    const {stdout,stderr} = await exec(process.execPath,["--input-type=module","-e",code],{env});
    return {result:JSON.parse(stdout), stderr,
      metrics:stderr.split("\n").filter(s => s.startsWith("Analysis metrics: ")).map(s=>JSON.parse(s.slice(18))),
      calls:(await readFile(attempts,"utf8")).split("\n").filter(Boolean).map(Number)};
  };
}

test("one shared limit covers concurrent calls and retries, and resets per analysis", async t => {
  const run = await fixture(t);
  const {result,metrics,calls} = await run("2",`
    await measureAnalysis(async () => {
      await ask("SIMULATE_FAILURE").catch(() => {});
      const wave = await Promise.allSettled(Array.from({length:6},()=>ask()));
      globalThis.failures = wave.filter(r=>r.status==="rejected").map(r=>r.reason.message);
    });
    await measureAnalysis(()=>ask());
    return failures;
  `);
  assert.equal(calls.length,3);
  assert.equal(result.length,5);
  assert(result.every(s=>s.includes("APP_STORYBOARD_MAX_AI_CALLS")));
  assert.deepEqual(metrics.map(m=>m.aiCalls),[2,1]);
  assert.equal(metrics[0].stages.cache.aiInputBytes,calls[0]+calls[1]);
});

test("zero permits memo reuse, blocks fresh reviews and leaves a resumable partial checkpoint", async t => {
  const run = await fixture(t);
  const {calls,result,metrics,stderr} = await run("0",`
    return measureAnalysis(async () => {
      const root = process.env.WORK;
      const fs = await import("node:fs/promises");
      const cache = await openAnalysisCache(root,root,{},false,"fake");
      await cache.writeMemo("warm",{ok:true});
      const warm = await cache.remembered("warm", x=>x, ask, v=>v.ok);
      const project = root + "/source";
      await fs.mkdir(project);
      await fs.writeFile(project + "/App.tsx", "export default function App(){return <main>Example</main>}");
      let saved;
      const plan = await discoverProject(project, root, {jobs:2,sourceOnly:true,cache,
        checkpoint:async snapshot=>{ saved=structuredClone(snapshot); }});
      return {warm,files:saved.inventory.files,diagnostics:plan.diagnostics};
    });
  `);
  assert.deepEqual(calls,[]);
  assert.deepEqual(result.warm,{ok:true});
  assert.equal(result.files.find(f=>f.path==="App.tsx").status,"unanalyzed");
  assert.equal(metrics[0].aiCacheHits,1);
  assert.equal(metrics[0].aiCalls,0);
  assert.equal(metrics[0].batches,1,stderr);
  assert.equal(metrics[0].aiLimitReached,true);
  assert.match(result.diagnostics.join(" "),/APP_STORYBOARD_MAX_AI_CALLS=0/);
  assert.doesNotMatch(result.diagnostics.join(" "),/unusable structured/);
});

test("without a limit only reported turn usage is aggregated, never agent text or a fabricated zero", async t => {
  const run = await fixture(t);
  const {metrics,stderr,calls} = await run(undefined,`
    await measureAnalysis(()=>Promise.all([ask(),ask(),ask("INVALID"),ask("ABSENT")]));
    return measureAnalysis(()=>ask("ABSENT"));
  `);
  assert.equal(calls.length,5);
  assert.equal(metrics[0].aiCalls,4);
  assert.equal(metrics[0].aiInputBytes,calls.slice(0,4).reduce((n,x)=>n+x,0));
  assert.deepEqual(metrics[0].aiUsage,{calls:2,inputTokens:84,cachedInputTokens:24,outputTokens:18});
  assert.deepEqual(metrics[0].stages.cache.aiUsage,metrics[0].aiUsage);
  assert.equal(metrics[1].aiUsage,undefined);
  assert.doesNotMatch(stderr,/PRIVATE_TEXT/);
});

test("an invalid limit fails before any subprocess starts", async t => {
  const run = await fixture(t);
  const {result,calls} = await run("0",`
    const errors = [];
    for (const limit of ["-1", "0.5", "1e2", "", "9007199254740992"]) {
      process.env.APP_STORYBOARD_MAX_AI_CALLS = limit;
      try { await measureAnalysis(()=>ask()); } catch(e) { errors.push(e.message); }
    }
    return errors;
  `);
  assert.equal(result.length,5);
  assert(result.every(s=>s.includes("APP_STORYBOARD_MAX_AI_CALLS")));
  assert.deepEqual(calls,[]);
});

test("a partially admitted discovery wave saves successful reviews for the next analysis", async t => {
  const run = await fixture(t);
  const {result,metrics,calls} = await run("1",`
    const fs = await import("node:fs/promises");
    const root = process.env.WORK;
    const project = root + "/app";
    await fs.mkdir(project);
    for (let i=0;i<31;i++) await fs.writeFile(project + "/unit-" + i + ".ts", "export const item = " + i + ";");
    let saved;
    const discover = () => measureAnalysis(()=>discoverProject(project,root,{resume:saved,jobs:2,sourceOnly:true,
      checkpoint:async p=>{ saved=structuredClone(p); }}));
    const reviewed = () => saved.inventory.files.filter(f=>f.status==="analyzed").length;
    await discover();
    const partial = reviewed();
    await discover();
    return {partial,total:reviewed()};
  `);
  assert(result.partial>0 && result.partial<31);
  assert.equal(result.total,31);
  assert.deepEqual(metrics.map(m=>m.aiCalls),[1,1]);
  assert.equal(calls.length,2);
});
