// 고정된 사용자 동선 중 실제 클릭으로 다른 상태에 도달하는 단계만 captureStoryboard에 넘긴다.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { networkSettingsSchema } from "@app-storyboard/core/result";
import { resolveCaptureOptions } from "../../packages/cli/dist/config.js";
import { dayloFixtures, dayloReadRules } from "../daylo-data-fixtures.mjs";
import { checkScreenLinks } from "../check-screen-links.mjs";
import { cases } from "./daylo.mjs";

const phase = process.argv[2];
assert(["before", "final"].includes(phase));
const folder = resolve(process.argv[3] ?? ".app-storyboard/accuracy/v2");
const retry = process.argv[4] === "--retry";
const maxWaitMs = retry ? 10000 : 4000;
const projectPath = resolve("../focus-hybrid");
const web = join(projectPath, "apps/web-ui");
const outputDirectory = join(folder, "daylo-captures-" + phase);
const dist = phase === "before" ? join(folder, "original") : resolve("packages/core/dist");
const { captureStoryboard } = await import(pathToFileURL(join(dist, "capture.js")));
const truth = JSON.parse(await readFile(join(folder, "daylo-truth.json"), "utf8"));
assert.deepEqual(truth.cases.map(({column,...c}) => c), JSON.parse(JSON.stringify(cases)));

// 정답표와 기존 세션 준비 함수가 비공개이므로 원본 파일은 유지하고 실행별 임시 모듈에서만 내보낸다.
async function helpers(temp) {
  const preview = await readFile("examples/daylo-auth-preview.mjs", "utf8");
  const daylo = await readFile("examples/accuracy/daylo.mjs", "utf8");
  const module = join(temp, "helpers.mjs");
  const definitions = preview.slice(0, preview.indexOf("function dayloScenarios("))
    .replaceAll('from "./', 'from "' + pathToFileURL(resolve("examples")).href + "/")
    .replaceAll('from "../packages/', 'from "' + pathToFileURL(resolve("packages")).href + "/");
  await writeFile(module, definitions + daylo.slice(daylo.indexOf("const clock ="), daylo.indexOf("export const cases =")) +
    "\nexport { localWeb, checks, sessionFile, flows, clock, today };\n");
  return import(pathToFileURL(module));
}

const temp = await mkdtemp(join(folder, "daylo-helper-"));
const work = await mkdtemp(join(tmpdir(), "daylo-manifest-"));
let server;
try {
  const { localWeb, checks, sessionFile, flows, clock, today } = await helpers(temp);
  const fixtures = dayloFixtures(clock);
  assert.equal(fixtures.dateKey, today);
  const script = `{ const Base = Date; window.Date = class extends Base {
    constructor(...args) { super(...(args.length ? args : [${clock.getTime()}])); }
    static now() { return ${clock.getTime()}; }
  }; }`;
  server = await localWeb(projectPath, web, work, {script});
  await server.listen();
  const origin = new URL(server.resolvedUrls.local[0]).origin;
  assert.equal(new URL(origin).hostname, "127.0.0.1");
  const scenarios = flows.map(({path, steps}, i) => ({
    name: "daylo-" + i, startUrl: "/#" + path,
    steps: steps.filter(s => s.change && s.kind !== "form").map(s => ({
      label: (s.setup ? "setup-" : "") + s.id, selector: s.selector,
      expect: { url: "/#" + s.to, visible: [s.marker] },
    })),
  })).filter(s => s.steps.length);
  const ids = scenarios.flatMap(s => s.steps.map(step => step.label).filter(id => !id.startsWith("setup-")));
  assert.deepEqual(ids, cases.filter(c => c.change && c.kind !== "form").map(c => c.id));
  const runs = [], results = [];
  const token = randomUUID();
  for (const guest of [false, true]) {
    const {screens} = checks(guest, fixtures);
    const settings = {
      startUrls: [...new Set([...screens.map(s => "/#" + s.path), ...guest ? [] : scenarios.map(s => s.startUrl)])],
      viewport: "mobile", maxDurationMs: 14400000, maxNodes: 145, maxStatesPerScreen: 48,
      scenarios: guest ? [] : scenarios, maxStateDepth: 0, maxDataDepth: 0,
      readiness: { stableForMs: 480, maxWaitMs, screens },
      network: { graphqlMocks: guest ? [] : fixtures.graphqlMocks },
    };
    const options = resolveCaptureOptions({}, resolve("."), {projectPath, settings, outputDirectory, configDirectory:work}, origin, web);
    if (!guest) {
      options.storageStatePath = await sessionFile(work, origin, token);
      const dated = networkSettingsSchema.parse({graphqlMocks:fixtures.dateMocks}).graphqlMocks;
      options.network = networkSettingsSchema.parse({...options.network,
        graphqlMocks:dayloReadRules(options.network.graphqlMocks, dated, fixtures.pending)});
    }
    const { directory } = await captureStoryboard({...options, explore: !guest});
    const raw = await readFile(join(directory, "result.json"), "utf8");
    assert(!raw.includes(token));
    const result = JSON.parse(raw);
    results.push(result);
    runs.push({directory, ids:guest ? [] : ids, steps:result.scenarioChecks});
    console.log(phase, guest ? "guest" : "member", directory, result.scenarioChecks);
  }
  const summary = {app:"daylo", phase, runs, date:today, ...checkScreenLinks("daylo", today, results)};
  const file = "daylo-manifest-" + phase + (retry ? "-retry" : "") + ".json";
  await writeFile(join(folder, file), JSON.stringify(summary,null,2) + "\n",{flag:"wx"});
} finally {
  await server?.close();
  await rm(work,{recursive:true,force:true});
  await rm(temp,{recursive:true,force:true});
}
