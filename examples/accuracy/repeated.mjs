// 세 번의 계획된 실행을 순서대로 보존한다. 원본을 잃은 쌍은 분모에서 사라지지 않도록 실패 사유를 남긴다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { edges } from "./manifest-score.mjs";
import { summarize } from "./score.mjs";

const planned = [1, 2, 3];
const phases = ["before", "final"];
const groups = ["all", "dev", "holdout"];
const apps = ["routeone", "daylo"];
const keys = ["positives", "tp", "fp", "fn", "tn", "precision", "recall", "f1"];
const map = (items, fn) => Object.fromEntries(items.map(item => [item, fn(item)]));
const ratio = (a, b) => b ? a / b : null;
const read = file => JSON.parse(readFileSync(file, "utf8"));
const scoped = (rows, group) => group === "all" ? rows : rows.filter(r => r.group === group);

// 분모가 없어 정의되지 않은 지표는 0으로 대체하지 않는다. SD는 관찰된 실행 집합 자체의 표준편차다.
export function stats(values) {
  const finite = values.filter(Number.isFinite);
  const n = finite.length;
  const mean = ratio(finite.reduce((sum, x) => sum + x, 0), n);
  return {n, mean, min:n ? Math.min(...finite) : null,
    sd:n ? Math.sqrt(finite.reduce((sum, x) => sum + (x - mean) ** 2, 0) / n) : null};
}

function guided(folder, app, truth) {
  const pair = map(phases, phase => {
    const item = read(join(folder, app + "-" + phase + ".json"));
    for (const key of ["app", "inputs", "revision"]) assert.equal(item[key], truth[key], key);
    assert.equal(item.phase, phase);
    assert.equal(item.rows.length, truth.cases.length);
    for (const [i, row] of item.rows.entries()) {
      for (const [key, value] of Object.entries(truth.cases[i])) assert.deepEqual(row[key], value, key);
      assert(["checked","unexecuted","indeterminate"].includes(row.status));
      if (row.status === "checked") {
        assert(typeof row.address === "string" && typeof row.distinct === "boolean" && typeof row.element === "boolean");
        assert(row.source === null || typeof row.source === "string");
      }
    }
    return item;
  });
  for (const key of ["viewport", "browser", "head"]) assert.deepEqual(pair.before[key], pair.final[key], key);
  return pair;
}

// 저장된 클릭의 판정과 실행 환경 검증은 개별 보고서와 동일한 CLI를 사용한다.
function stored(folder, app, directories, allowDocs) {
  const suffix = app === "daylo" ? "-retry" : "-ready";
  const paths = phases.flatMap(phase => {
    const file = read(join(folder, app + "-manifest-" + phase + suffix + ".json"));
    assert.equal(file.phase, phase);
    return file.runs.map(r => realpathSync(r.directory));
  });
  assert.equal(new Set(paths).size, paths.length);
  assert(!paths.some(p => directories.has(p)), "reused capture directory");
  const hashes = paths.map(path => createHash("sha256").update(readFileSync(join(path,"result.json"))).digest("hex"));
  assert.equal(new Set(hashes).size, paths.length, "duplicate capture");
  assert(!hashes.some(hash => directories.has(hash)), "copied capture");
  const command = fileURLToPath(new URL("./manifest-score.mjs", import.meta.url));
  const result = JSON.parse(execFileSync(process.execPath, [command, folder, app, suffix, ...(allowDocs ? ["--docs-only"] : [])],
    { encoding:"utf8", stdio:"pipe", maxBuffer:16 * 1024 * 1024 }));
  [...paths,...hashes].forEach(path => directories.add(path));
  return result;
}

function groupScores(rows, channel) {
  if (channel === "guided") return summarize(rows);
  const eligible = rows.every(r => typeof r.eligible === "boolean");
  const click = edges(rows);
  return {cases:rows.length, collected:click.recorded, collectionRate:ratio(click.recorded, rows.length), click,
    ...(eligible && rows.length ? {eligibleClick:edges(rows.filter(r => r.eligible))} : {})};
}

function describe(report, channel) {
  const {rows, engine, browser, viewport, profiles} = report;
  const paths = report.paths ?? {paths:report.required, missingPaths:report.missingPaths};
  const scores = map(groups, group => groupScores(scoped(rows, group), channel));
  const issues = [];
  const outcomes = {};
  for (const r of rows) {
    if (channel === "stored") {
      const click = [...r.observations].sort();
      outcomes[r.id] = {group:r.group, click, eligible:r.eligible};
      if (click.length !== 1 || click[0] !== "correct") issues.push({id:r.id, reason:r.missing, click});
    } else if (r.status === "checked") {
      outcomes[r.id] = {group:r.group, screen:r.distinct ? r.address : null, source:r.source,
        action:r.distinct && r.element ? r.address : null};
    } else {
      outcomes[r.id] = {group:r.group, status:r.status};
      issues.push({id:r.id, status:r.status, reason:r.reason});
    }
  }
  return {version:report.version, engine, browser, viewport, profiles, paths, scores, issues, outcomes};
}

// 미판정은 불일치로 세지 않는다. 비교 가능한 횟수와 모든 실행에서 관찰된 사례 수를 따로 공개한다.
function disagreement(reports, group, metric) {
  const byCase = new Map();
  for (const report of reports) {
    for (const [id, row] of Object.entries(report.outcomes)) {
      if (group !== "all" && row.group !== group || row.status || metric === "eligibleClick" && !row.eligible) continue;
      const observations = byCase.get(id) ?? [];
      observations.push(JSON.stringify(row[metric === "eligibleClick" ? "click" : metric]));
      byCase.set(id, observations);
    }
  }
  const comparable = [...byCase].filter(([,values]) => values.length > 1);
  const ids = comparable.filter(([,values]) => new Set(values).size > 1).map(([id]) => id);
  return {comparable:comparable.length, allRuns:comparable.filter(([,v]) => v.length === planned.length).length,
    different:ids.length, rate:ratio(ids.length, comparable.length), ids};
}

export function aggregate(runs, channel) {
  const valid = runs.filter(r => r.before && r.final);
  const summary = map(phases, phase => {
    const reports = valid.map(r => r[phase]);
    return map(groups, group => {
      const scores = reports.map(report => report.scores[group]);
      const metrics = channel === "guided" ? ["screen", "source", "action"] : ["click"];
      if (scores.some(s => s.eligibleClick)) metrics.push("eligibleClick");
      return {
        collected:stats(scores.map(s => s.collected)), collectionRate:stats(scores.map(s => s.collectionRate)),
        ...map(metrics, key => ({
          ...map(keys, field => stats(scores.map(s => s[key]?.[field]))),
          disagreement:disagreement(reports, group, key),
        })),
      };
    });
  });
  return {pairs:valid.length, runs, summary};
}

// 두 단계 중 하나라도 사라졌거나 정답표가 달라진 경우, 다른 회차나 다른 단계의 수치를 빌리지 않는다.
export function repeated(root, allowDocs = false) {
  return {planned, apps:map(apps, app => {
    const reference = join(root, "reference", app + "-truth.json");
    const baseline = existsSync(reference) ? reference : join(root, "1", app + "-truth.json");
    const channels = map(["guided", "stored"], channel => {
      const directories = new Set();
      let conditions;
      const runs = planned.map(rep => {
        const folder = join(root, String(rep));
        try {
          const truth = read(join(folder, app + "-truth.json"));
          assert.deepEqual(truth, read(baseline), "truth mismatch");
          assert.equal(truth.app, app);
          assert.equal(new Set(truth.cases.map(c => c.id)).size, truth.cases.length);
          const pair = channel === "guided" ? guided(folder, app, truth) : stored(folder, app, directories, allowDocs);
          const current = phases.map(phase => {
            const {engine, browser, viewport, profiles, head} = pair[phase];
            return {engine, browser, viewport, profiles, head};
          });
          conditions ??= current;
          assert.deepEqual(current, conditions, "run conditions mismatch");
          return {rep, revision:truth.revision, inputs:truth.inputs, excluded:pair.before.excluded ?? [],
            before:describe(pair.before, channel), final:describe(pair.final, channel)};
        } catch (error) {
          const detail = error.code === "ENOENT" ? "missing " + error.path.split("/").pop() :
            error instanceof SyntaxError ? "invalid JSON" : error.status ? "manifest-score exit " + error.status :
            error instanceof assert.AssertionError ? error.message.split("\n")[0] : error.name;
          return {rep, error:detail};
        }
      });
      return aggregate(runs, channel);
    });
    return channels;
  })};
}

const fmt = (v, factor = 1) => v == null ? "—" : (v * factor).toFixed(2);
const metricCell = (m, percent) => [m.mean, m.min, m.sd].map(v => fmt(v, percent ? 100 : 1)).join(" / ") + " (" + m.n + ")";

export function markdown(data) {
  const lines = ["# 반복 측정 결과", "",
    "세 회차를 각각 비교했다. 직접 관찰은 브라우저에서 판정한 사례만 집계한다. 저장 클릭은 계획한 양성 클릭에서 실제 전환을 찾고, 없는 전환은 FN으로 센다.",
    "요약 표의 각 지표는 평균 / 최솟값 / 모집단 표준편차 (정의된 회차 수) 순이다. 분모가 없으면 —로 표시한다. 불일치는 두 번 이상 판정한 같은 사례의 관측 결과가 달라진 건수다.", ""];
  for (const app of apps) for (const channel of ["guided","stored"]) {
    const {pairs, runs, summary} = data.apps[app][channel];
    lines.push("## " + app + " · " + (channel === "guided" ? "직접 관찰" : "저장 클릭") + " · " + pairs + "/" + planned.length + "쌍", "");
    for (const run of runs) {
      if (run.error) { lines.push("- " + run.rep + "회 비교 제외 · " + run.error); continue; }
      for (const phase of phases) {
        const {scores:{all:s}, paths} = run[phase];
        const counts = channel === "guided" ? "판정 " + s.checked + " · 미실행 " + s.unexecuted + " · 판정 불가 " + s.indeterminate :
          "제외 " + run.excluded.length + " · 미기록 " + (s.cases - s.collected);
        lines.push("- " + run.rep + "회 " + phase + " · 수집 " + s.collected + "/" + s.cases + " (" + fmt(s.collectionRate,100) +
          "%) · " + counts + " · 누락 경로 " + paths.missingPaths.length + "/" + paths.paths +
          (paths.links ? " · 누락 이동 " + paths.missingLinks.length + "/" + paths.links : ""));
      }
    }
    if (!pairs) { lines.push(""); continue; }
    lines.push("", "### 회차별 판정", "",
      "|회차|단계|표본|항목|양성|TP|FP|FN|TN|P %|R %|F1 %|", "|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const run of runs) {
      if (run.error) continue;
      for (const phase of phases) for (const group of groups) {
        const scores = run[phase].scores[group];
        for (const key of channel === "guided" ? ["screen","source","action"] : ["click"]) {
          const m = scores[key];
          lines.push("|" + [run.rep,phase,group,key,m.positives,m.tp,m.fp,m.fn,m.tn,
            fmt(m.precision,100),fmt(m.recall,100),fmt(m.f1,100)].join("|") + "|");
        }
      }
    }
    lines.push("", "### 반복 요약", "", "|단계|표본|항목|TP|FP|FN|P %|R %|F1 %|불일치/비교 가능|", "|---|---|---|---|---|---|---|---|---|---|");
    for (const phase of phases) for (const group of groups) {
      for (const [key,m] of Object.entries(summary[phase][group])) {
        if (!m.disagreement) continue;
        lines.push("|" + [phase,group,key,...["tp","fp","fn","precision","recall","f1"].map((k,i)=>metricCell(m[k], i >= 3)),
          m.disagreement.different + "/" + m.disagreement.comparable].join("|") + "|");
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , root, mode] = process.argv.filter(arg => arg !== "--docs-only");
  assert(root && (!mode || mode === "--markdown"), "node examples/accuracy/repeated.mjs ROOT [--markdown] [--docs-only]");
  const data = repeated(root, process.argv.includes("--docs-only"));
  console.log(mode ? markdown(data) : JSON.stringify(data, null, 2));
}
