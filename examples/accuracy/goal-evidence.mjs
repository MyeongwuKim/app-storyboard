// 정답표가 없는 실행에서도 정적 목표와 실제 브라우저 증거의 연결 범위를 집계한다.
// 본문, URL, 입력값은 출력하지 않는다. 확인율은 정답표로 측정한 정확도와 별개다.
import {readFileSync} from "node:fs";
import {basename, dirname} from "node:path";

const countBy = (items, read) => {
  const counts = new Map();
  for (const item of items) {
    const key = read(item);
    counts.set(key, 1 + (counts.get(key) ?? 0));
  }
  return Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)));
};
function summarize(file) {
  const run = JSON.parse(readFileSync(file, "utf8"));
  const graph = run.goalGraph;
  const events = run.exploration.events;
  const verified = new Set(events.filter(e => e.status === "verified" && e.to).map(e => e.id));
  const observations = graph?.observations ?? [];
  const matches = observations.filter(o => verified.has(o.event));
  const saved = new Set(matches.map(o => o.goal));
  const stages = run.captureMetrics.stages;
  const states = run.screens.flatMap(s => s.instances.flatMap(i => i.states));
  return {
    run: basename(dirname(file)),
    wallMs: run.captureMetrics.wallMs,
    preparationMs: Object.fromEntries(["sourceGoals","goalContracts","goalReview","checkpoint"]
      .map(name => [name, stages[name]?.elapsedMs ?? 0])),
    stop: run.exploration.stopReason, shorterPaths: stages.shorterPaths?.count ?? 0,
    events: events.length, verifiedEvents: verified.size,
    statuses: countBy(events, e => e.status),
    causes: countBy(events.filter(e => e.status !== "verified"), e => e.cause ?? e.status),
    generatedReadResponses: states.reduce((total, state) =>
      total + (state.network?.responses?.filter(r => r.source === "generated-mock").length ?? 0), 0),
    graph: graph && {
      files: graph.files, truncated: graph.truncated, unresolvedReferences: graph.unexpanded,
      goals: graph.goals.length,
      declarations: new Set(graph.goals.map(g => JSON.stringify(g.source))).size,
      multistep: graph.goals.filter(g => g.scenario.length > 1).length,
      linkedVerifiedEvents: matches.length, verifiedWithoutUniqueGoal: verified.size - matches.length,
      goalsWithVerifiedEvent: saved.size, withoutVerifiedEvent: graph.goals.length - saved.size,
      observationEvidence: countBy(observations, o => o.outcome),
      queryPairs: countBy(graph.queries, q => q.outcome),
      ai: graph.ai, suggestions: graph.suggestions.length
    }
  };
}
if (!process.argv[2]) throw new Error("Provide one or more completed result.json files.");
console.log(JSON.stringify(process.argv.slice(2).map(summarize), null, 2));
