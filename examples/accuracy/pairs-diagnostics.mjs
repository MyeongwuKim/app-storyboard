// 실행 예시 node examples/accuracy/pairs-diagnostics.mjs full-1-routeone
// 고정 정답의 누락, 분석기의 미검증 노출, 판정하지 않은 저장 클릭을 별개로 집계한다.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { coverageReport, interactionEvidence } from "@app-storyboard/core/exploration-stats";

const [tag] = process.argv.slice(2);
assert(/^[a-z0-9-]+-(routeone|daylo)$/.test(tag));
const dir = resolve(".app-storyboard/accuracy/explorer/pairs");
const read = (file, expected) => {
  const data = readFileSync(file);
  if (expected) assert.equal(createHash("sha256").update(data).digest("hex"), expected);
  return JSON.parse(data);
};
const score = read(join(dir, tag + ".json"));
const { cases } = read(
  join(process.env.APP_STORYBOARD_PAIR_TRUTH ?? join(dir, "../../v4/reference"), score.app + "-truth.json"),
  score.truth,
);
assert.equal(Object.keys(score.runs).length, 1);
const [profile, details] = Object.entries(score.runs)[0];
assert(details.file.startsWith(score.phase + "/" + profile + "/runs/") && !details.file.includes(".."));
const run = read(join(dir, details.file), details.sha256);
const { rows, clicks, states } = interactionEvidence(run);
const { events, activity, controls } = coverageReport(run);
const counts = (data) =>
  Object.fromEntries(Object.entries(Object.groupBy(data, (x) => x)).map(([k, v]) => [k, v.length]));
const addr = (raw) => {
  const u = new URL(raw);
  return u.hash.startsWith("#/") ? u.hash.slice(1) : u.pathname + u.search;
};
const key = (p) => JSON.stringify([p.screenId, p.instanceId, p.stateId]);
const loc = (p) => p && JSON.stringify([p.file, p.line, p.column]);
const sample = cases.filter((c) => score.rows.some((r) => r.id === c.id && r.profile === profile));
const proofs = new Set(score.rows.flatMap((r) => [r.proof, ...(r.wrong ?? [])].filter(Number.isInteger)));
const candidates = new Set(score.rows.flatMap((r) => r.candidates ?? []));
const unconfirmed = new Set(score.rows.flatMap((r) => r.unconfirmed ?? []));
const unassigned = clicks.filter((t) => !proofs.has(run.transitions.indexOf(t)));
assert.equal(unassigned.length, details.unassigned);
// 원본 좌표부터 조건을 좁혀 분류한다. 일치하지 않는 예측을 오탐으로 추정하지 않는다.
function category(t) {
  const index = run.transitions.indexOf(t);
  if (unconfirmed.has(index)) return "missing-state-marker";
  if (candidates.has(index)) return "additional-candidate";
  const frame = states.get(key(t.from)),
    source = frame.elements.find((e) => e.id === t.elementId)?.source;
  if (!source) return "missing-source";
  const matching = sample.filter((c) => loc(c) === loc(source));
  if (!matching.length) return "no-sampled-source";
  const address = addr(frame.url);
  if (matching.some((c) => c.from === address)) return "different-control-or-state";
  if (matching.some((c) => c.from.split("?")[0] === address.split("?")[0])) return "different-query";
  return "different-start-path";
}
const verified = rows.filter((r) => r.status === "verified");
const unknown = events.total - events.done - events.unchanged;
assert.equal(
  unknown,
  Object.values(events.pendingByCause).reduce((a, b) => a + b, 0),
);
const diagnostics = {
  resultHash: details.sha256,
  wallMs: details.wallMs,
  ready: details.states,
  nodes: run.exploration.usedNodes,
  stopReason: run.exploration.stopReason,
  pending: run.exploration.pendingActions,
  events,
  unknown,
  controls,
  activity,
  budget: counts(rows.filter((r) => r.cause === "budget").map((r) => r.reason?.match(/^max\w+/)?.[0] ?? "other")),
  sequenceLengths: counts(verified.map((r) => (r.traversal ? 1 + r.traversal.actions.length : "unknown"))),
  unassigned: counts(unassigned.map(category)),
  stages: Object.fromEntries(
    ["visit", "readiness", "prefixClicks", "savedPrefixClicks", "duplicateFrames", "shorterPaths"].map((k) => [
      k,
      run.captureMetrics.stages[k],
    ]),
  ),
};
writeFileSync(join(dir, tag + ".diagnostics.json"), JSON.stringify(diagnostics, null, 2) + "\n", { flag: "wx" });
console.log(tag, {
  unknown,
  pending: diagnostics.pending,
  budget: diagnostics.budget,
  unassigned: diagnostics.unassigned,
});
