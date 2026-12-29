// 앱을 두 번 열어 정답표를 브라우저에서 먼저 검증한 뒤 엔진이 자체 탐색한 결과만 채점한다.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { createServer } from "vite";
import { fixtures } from "./react-fixtures.mjs";
import { evaluate, variation } from "./react-score.mjs";
import { markdown } from "./react-report.mjs";

const {values} = parseArgs({options:{
  engine:{type:"string",default:"."}, output:{type:"string"}, phase:{type:"string",default:"after"},
  runs:{type:"string",default:"3"}, score:{type:"boolean"},
  "goal-directed":{type:"boolean"}, mode:{type:"string"}, independent:{type:"boolean"}, freeze:{type:"boolean"},
}});
const {phase,mode} = values;
assert(!mode || ["fast","full"].includes(mode));
const repetitions = Number(values.runs);
assert(["before","after"].includes(phase) && Number.isSafeInteger(repetitions) && repetitions > 0 && repetitions <= 20);
const base = resolve(".app-storyboard/accuracy/react-general");
await mkdir(base,{recursive:true});
const folder = values.output ? resolve(values.output) : await mkdtemp(join(base,"benchmark-"));
await mkdir(folder,{recursive:true});
const output = join(folder,phase);
const save = (file,obj) => writeFile(file,JSON.stringify(obj,null,2)+"\n",{flag:"wx"});
const read = async file => JSON.parse(await readFile(file,"utf8"));
const cases = values.independent ? [(await import("./react-independent.mjs")).independent()] : fixtures();
const settings = {viewport:"mobile", maxNodes:40, maxStateDepth:6, maxDataDepth:6, maxDataActionsPerFrame:10,
  maxDurationMs:900000, readiness:{stableForMs:220,maxWaitMs:4000}, isolatedExploration:true};
const truth = {cases,settings,repetitions};
const lock = join(folder,"truth.json");
if (!existsSync(lock) && !values.score) await save(lock,truth);
assert.deepEqual(await read(lock), truth, "Benchmark definition changed");
const fingerprint = text => createHash("sha256").update(text).digest("hex");
const digest = fingerprint(readFileSync(lock));

// 채점 대상의 네트워크 응답 외에 경로 목록, 클릭 순서, 선택자, 제목을 분석기에 전달하지 않는다.
async function capture(app, project, origin, engine, directory) {
  const config = {settings:{...settings,goalDirected:values["goal-directed"],explorationMode:mode,network:{mocks:app.mocks}}, outputDirectory:directory,
    configDirectory:project, projectPath:project};
  const options = engine.resolveCaptureOptions({}, project, config, origin, project);
  assert.deepEqual(options.startUrls.map(u=>u.href),[origin+"/"]);
  assert.equal(options.scenarios.length,0);
  const {directory:result} = await engine.captureStoryboard(options);
  return relative(directory,result);
}

// 각 버튼의 출발 상태는 기존 사용자 클릭의 최단 경로로 재현한다. 시작 주소는 루트 하나로 고정한다.
async function verify(app, origin, browser) {
  const paths = new Map([[Object.keys(app.states)[0],[]]]);
  for (const [from,steps] of paths) for (const edge of app.edges) {
    if (edge.from === from && edge.to && !paths.has(edge.to)) paths.set(edge.to,[...steps,edge]);
  }
  assert.equal(paths.size,Object.keys(app.states).length);
  const context = await browser.newContext({serviceWorkers:"block",viewport:{width:390,height:844}});
  const requests = [];
  try {
    await context.routeWebSocket("**/*",socket=>socket.close());
    await context.route("**/*", route=>{
      const req = route.request(), url = new URL(req.url());
      if (url.origin!==origin || req.method()!=="GET") return route.abort();
      const mock = app.mocks.find(item=>item.url===url.pathname+url.search);
      if (mock) {
        requests.push(mock.url);
        return route.fulfill({json:mock.json});
      }
      if (url.pathname.startsWith("/api/")) return route.abort();
      return route.continue();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on("pageerror",e=>errors.push(e.name));
    async function state(name) {
      await page.getByRole("heading",{level:1,name,exact:true}).waitFor();
      const url = new URL(page.url());
      assert.equal(url.hash.startsWith("#/") ? url.hash.slice(1) : url.pathname+url.search,app.states[name]);
      if(app.reads[name]) assert(requests.includes(app.reads[name]));
    }
    const results = [];
    for(const edge of app.edges){
      requests.length=0;
      await page.goto(origin);
      for(const step of [...paths.get(edge.from),edge]){
        await state(step.from);
        const button = page.getByRole(step.effect==="link"?"link":"button",{name:step.label,exact:true});
        if(step.effect==="disabled") assert(await button.isDisabled());
        else await button.click();
        await state(step.to ?? step.from);
      }
      assert.deepEqual(errors,[]);
      results.push({id:edge.id,via:paths.get(edge.from).map(x=>x.id),observed:edge.to ?? edge.from,reads:[...requests]});
    }
    return results;
  } finally { await context.close(); }
}

async function measure(){
  const packages = resolve(values.engine,"packages");
  const moduleAt = (pkg,file)=>import(pathToFileURL(join(packages,pkg,"dist",file+".js")));
  const {resolveCaptureOptions} = await moduleAt("cli","config");
  const {captureStoryboard} = await moduleAt("core","capture");
  const {storyboard} = await moduleAt("vite-plugin","index");
  const files = ["core","vite-plugin","cli"].flatMap(pkg=>readdirSync(join(packages,pkg,"dist"))
    .filter(f=>f.endsWith(".js")).sort().map(f=>[pkg,f,fingerprint(readFileSync(join(packages,pkg,"dist",f)))]));
  const engine = fingerprint(JSON.stringify(files));
  await mkdir(output);
  const browser = await chromium.launch();
  try {
    await save(join(output,"environment.json"),{engine,digest,mode,goalDirected:!!values["goal-directed"],node:process.version,chromium:browser.version(),phase});
    for(const app of cases){
      const directory = join(output,app.group);
      const project = join(directory,"project");
      await mkdir(project,{recursive:true});
      for(const [name,content] of Object.entries(app.files)) await writeFile(join(project,name),content,{flag:"wx"});
      const vite = await createServer({root:project,configFile:false,envDir:false,envPrefix:"BENCHMARK_ONLY_",
        server:{host:"127.0.0.1",hmr:false,watch:null}, cacheDir:"node_modules/.vite",logLevel:"error",plugins:[storyboard(project)]});
      try{
        await vite.listen();
        const url = new URL(vite.resolvedUrls.local[0]);
        assert.equal(url.hostname,"127.0.0.1");
        await save(join(directory,"oracle.json"),await verify(app,url.origin,browser));
        for(let i=1;i<=repetitions;i++){
          let row;
          try{
            const run = await capture(app,project,url.origin,{resolveCaptureOptions,captureStoryboard},directory);
            row = {run,hash:fingerprint(readFileSync(join(directory,run,"result.json")))};
          } catch(error){
            row={error:error.name};
            console.error(app.group,i,error.name,error.message.slice(0,175));
            process.exitCode=1;
          }
          await save(join(directory,i+".json"),row);
          console.log(app.group,i,row.error ?? "captured");
        }
      } finally { await vite.close(); }
    }
  } finally { await browser.close(); }
}
console.log("Benchmark",folder,phase,digest);
if(values.freeze) process.exit(0);
if(!values.score) await measure();

// 각 회차의 원본과 정답표를 대조한다. 같은 결과 디렉터리나 이전 회차로 빈 결과를 메우지 않는다.
const environment = await read(join(output,"environment.json"));
assert.equal(environment.digest,digest);
assert.equal(environment.phase,phase);
const report = {environment,groups:{}};
const seen = new Set();
for(const app of cases){
  const directory = join(output,app.group);
  const oracle = await read(join(directory,"oracle.json"));
  assert.deepEqual(oracle.map(r=>[r.id,r.observed]),app.edges.map(e=>[e.id,e.to??e.from]));
  const runs = [];
  for(let i=1;i<=repetitions;i++){
    try{
      const {run,hash,error} = await read(join(directory,i+".json"));
      if(error) throw new Error(error);
      assert(/^run-[\w-]+$/.test(run) && !seen.has(hash));
      const raw=readFileSync(join(directory,run,"result.json"));
      assert.equal(fingerprint(raw),hash);
      seen.add(hash);
      const result=JSON.parse(raw);
      assert.equal(result.projectPath,join(directory,"project"));
      assert.equal(result.transitions.some(t=>t.trigger==="scenario-click"),false);
      runs.push({run,...evaluate(app,result)});
    } catch(error){
      runs.push({error:error.code??error.name});
      process.exitCode=1;
    }
  }
  report.groups[app.group]={runs,summary:variation(runs)};
  console.log(app.group,"screens, controls, actions, source effects, props, REST (TP/FP/FN)");
  for(const r of runs) console.log(r.error??Object.values(r.metrics).map(m=>[m.tp,m.fp,m.fn].join("/")).join(" · "));
}
const reportPath=join(output,"report.json");
if(!existsSync(reportPath)) await save(reportPath,report);
else assert.deepEqual(await read(reportPath),JSON.parse(JSON.stringify(report)));
console.log("Report",reportPath);
const reports=[report];
const earlier=join(folder,"before","report.json");
if(phase==="after" && existsSync(earlier)){
  const before=await read(earlier);
  assert.equal(before.environment.phase,"before");
  for(const key of ["digest","node","chromium"]) assert.equal(before.environment[key],environment[key]);
  reports.unshift(before);
}
const summaryPath=join(output,"report.md");
const summary=markdown(reports);
if(!existsSync(summaryPath)) await writeFile(summaryPath,summary,{flag:"wx"});
else assert.equal(await readFile(summaryPath,"utf8"),summary);
