// 목표 그래프의 내부 연결을 저장 전환의 출발·요소·도착과 다시 대조한다. 정답표 점수와 별도다.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { interactionEvidence } from "@app-storyboard/core/exploration-stats";
const [tag, app] = process.argv.slice(2);
assert(/^[a-z0-9-]+$/.test(tag) && ["daylo", "routeone"].includes(app));
const dir = resolve(".app-storyboard/accuracy/explorer/pairs"),
  root = join(dir, tag + "-" + app);
const s = JSON.parse(readFileSync(root + ".json"));
const q = s.runs[app === "daylo" ? "daylo" : "USER"];
assert(q.info.goalDirected && q.file.startsWith(tag + "/" + q.info.profile + "/runs/") && !q.file.includes(".."));
const bytes = readFileSync(join(dir, q.file));
assert.equal(createHash("sha256").update(bytes).digest("hex"), q.sha256);
const run = JSON.parse(bytes),
  graph = run.goalGraph;
assert.equal(graph.ai, "off");
const { states, rows, clicks } = interactionEvidence(run);
const goals = new Map(graph.goals.map((g) => [g.id, g]));
const observations = new Map(graph.observations.map((o) => [o.event, o]));
assert.equal(graph.observations.length, observations.size);
const key = (p) => JSON.stringify([p.screenId, p.instanceId, p.stateId]);
const point = (p) => p && JSON.stringify([p.file, p.line, p.column]);
const transitionKey = (t) => JSON.stringify([key(t.from), t.elementId, key(t.to)]);
const proofs = new Map();
const visited = new Set(),
  saved = new Set();
const count = (list) =>
  Object.fromEntries(Object.entries(Object.groupBy(list, (x) => x)).map(([k, v]) => [k, v.length]));
let linked = 0,
  mismatchedSource = 0,
  handlerMismatch = 0;
for (const row of rows) {
  const obs = observations.get(row.id);
  if (!obs) continue;
  const goal = goals.get(obs.goal),
    element = states.get(key(row.from))?.elements?.find((e) => e.id === row.elementId);
  if (!goal || !element?.source || point(goal.source) !== point(element.source)) {
    mismatchedSource++;
    continue;
  }
  if (goal.handler && element.handler && point(goal.handler) !== point(element.handler)) {
    handlerMismatch++;
    continue;
  }
  linked++;
  visited.add(goal.id);
  if (row.status !== "verified" || !row.to || obs.outcome === "unverified") continue;
  assert(obs.via.every((id) => goals.has(id)));
  const signature = transitionKey(row);
  proofs.set(signature, {
    event: row.id,
    goal: goal.id,
    outcome: obs.outcome,
    via: obs.via.length,
    before: row.traversal?.actions.length,
  });
}
const original = new Set(s.rows.flatMap((r) => (r.proof == null ? [] : [r.proof])));
const records = clicks.map((t) => {
  const p = proofs.get(transitionKey(t)),
    index = run.transitions.indexOf(t);
  if (p) saved.add(p.goal);
  return { index, original: original.has(index), ...p };
});
const matches = records.filter((t) => t.goal);
const pairs = (n, d) => ({ n, d, ratio: d ? n / d : null });
const multiple = rows.filter((r) => r.status === "verified" && r.traversal?.actions.length);
// 저장 전환과 일대일로 대조 가능한 실행 단서만 집계한다. 컴포넌트나 함수 연결은 동작의 정답 판정과 구별한다.
function traceSummary() {
  const verified = Object.groupBy(
    rows.filter((row) => row.status === "verified" && row.to),
    transitionKey,
  );
  const traces = clicks.flatMap((t) => {
    const candidates = verified[transitionKey(t)];
    return candidates?.length === 1 ? candidates : [];
  });
  const owner = (row) => {
    const index = row.runtime?.owner;
    return (
      Number.isInteger(index) &&
      states.get(key(row.from))?.renderedComponents?.nodes[index]?.controls.includes(row.elementId)
    );
  };
  const inferred = (row) => {
    const goal = goals.get(row.runtime?.inferredGoal);
    const element = states.get(key(row.from))?.elements?.find((e) => e.id === row.elementId);
    return row.runtime?.candidates === 1 && goal && element?.source && point(element.source) === point(goal.source);
  };
  return {
    hints: graph.hints,
    denominator: clicks.length,
    unique: traces.length,
    owner: traces.filter(owner).length,
    entered: traces.filter((r) => r.runtime?.entered === true).length,
    callee: traces.filter((r) => r.runtime?.entered && r.runtime.callee).length,
    inferred: traces.filter(inferred).length,
    joint: traces.filter((r) => owner(r) && inferred(r) && r.runtime.entered).length,
    hinted: rows.filter((r) => r.runtime?.hinted).length,
  };
}
const summary = {
  sourceRun: q.sha256,
  files: graph.files,
  truncated: graph.truncated,
  unexpanded: graph.unexpanded,
  ai: graph.ai,
  allEvents: pairs(linked, rows.length),
  storedClicks: pairs(matches.length, clicks.length),
  fixedTruthTP: pairs(matches.filter((t) => t.original).length, original.size),
  goalsWithEvents: pairs(visited.size, goals.size),
  goalsWithClicks: pairs(saved.size, goals.size),
  clickOutcomes: count(matches.map((t) => t.outcome)),
  multiStepWithPrior: pairs(matches.filter((t) => t.before && t.via > 0).length, multiple.length),
  multiStepWithAllPrior: pairs(matches.filter((t) => t.before && t.via === t.before).length, multiple.length),
  mismatchedSource,
  handlerMismatch,
  ...(q.info.hybrid !== undefined ? { trace: traceSummary() } : {}),
  records,
};
writeFileSync(root + ".goals.json", JSON.stringify(summary, null, 2), { flag: "wx" });
const { records: _, ...info } = summary;
console.log(tag, app, info);
