// 비교 조건이나 사례가 달라지면 총점이 같더라도 비교를 중단한다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { summarize } from "./score.mjs";

const [, , folder, phase = "after"] = process.argv;
const pct = value => value === null ? "—" : (value * 100).toFixed(2);
function table(rows, label) {
  const total = summarize(rows);
  const {cases, checked, collected, unexecuted, indeterminate} = total;
  console.log("\n### " + label);
  console.log("\n" + checked + "/" + cases + "건 판정, 미실행 " + unexecuted + "건, 판정 불가 " + indeterminate +
    "건, 요소 수집 " + collected + "/" + cases + " (" + pct(total.collectionRate) + "%)\n");
  console.log("|항목|양성|TP|FP|FN|TN|P %|R %|F1 %|출력/양성|\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const key of ["screen","source","action"]) {
    const m = total[key];
    console.log("|" + [key,m.positives,m.tp,m.fp,m.fn,m.tn,pct(m.precision),pct(m.recall),pct(m.f1),
      (m.tp + m.fp) + "/" + m.positives].join("|") + "|");
  }
}

for (const app of ["routeone","daylo"]) {
  const read = key => JSON.parse(readFileSync(join(folder, app + "-" + key + ".json")));
  const before = read("before"), after = read(phase), truth = read("truth");
  for (const key of ["inputs","revision","viewport","browser","head"]) assert.deepEqual(before[key], after[key], key);
  assert.equal(before.inputs, truth.inputs);
  assert.equal(before.rows.length, truth.cases.length);
  assert.equal(after.rows.length, truth.cases.length);
  console.log("\n## " + app + "\n\n" + truth.revision + " · Chromium " + before.browser + "\n");
  console.log("사례 " + truth.cases.length + "개, 서로 다른 JSX 선언 " +
    new Set(truth.cases.map(c => [c.file,c.line,c.column].join(":"))).size + "개");
  for (const report of [before, after]) {
    console.log("\n" + report.phase + " 엔진 " + report.engine + " · 누락 경로 " + (report.missingPaths.join(", ") || "없음"));
    for (const group of ["all","dev","holdout"]) table(report.rows.filter(r => group === "all" || r.group === group), report.phase + " " + group);
    for (const [i, row] of report.rows.entries()) {
      for (const [key, value] of Object.entries(truth.cases[i])) assert.deepEqual(row[key], value);
      if (row.status !== "checked") console.log("\n미판정", row.id, row.reason);
    }
  }
  console.log("\n### 판정이 달라진 사례\n");
  for (const [i, row] of after.rows.entries()) {
    const prev = before.rows[i];
    for (const key of ["screen","source","action"]) {
      const outcome = r => {
        const m = summarize([r])[key];
        return r.status !== "checked" ? r.status : m.tp ? "TP" : m.tn ? "TN" : m.fp && m.fn ? "FP+FN" : m.fp ? "FP" : "FN";
      };
      if (outcome(prev) !== outcome(row)) console.log("-", row.id, row.group, row.kind, key, outcome(prev), "→", outcome(row));
    }
  }
}
