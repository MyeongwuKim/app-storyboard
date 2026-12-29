// 자동 탐색 중 발견한 다른 버튼이나 다른 실행에서 얻은 이동을 이번 사례의 근거로 쓰지 않는다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { frameReady } from "@app-storyboard/core/exploration-stats";
import { checkScreenLinks } from "../check-screen-links.mjs";
import { score } from "./score.mjs";

const key = p => JSON.stringify([p.screenId, p.instanceId, p.stateId]);
const address = frame => {
  const u = new URL(frame.url);
  return u.hash.startsWith("#/") ? u.hash.slice(1) : u.pathname + u.search;
};
const location = s => s && [s.file,s.line,s.column].join(":");

// label은 시도한 사례만 식별한다. 출발·도착 양쪽과 실제 클릭한 요소의 JSX까지 검증해야 정답이다.
export function evaluateRun(run, cases) {
  const states = new Map();
  for (const s of run.screens) for (const i of s.instances) for (const f of i.states) {
    states.set(key({screenId:s.id,instanceId:i.id,stateId:f.id}), f);
  }
  return cases.map(c => {
    const hits = run.transitions.filter(t => t.trigger === "scenario-click" && t.label === c.id);
    const observations = hits.map(t => {
      const start = states.get(key(t.from)), end = states.get(key(t.to));
      if (!start || !end || !frameReady(start) || !frameReady(end)) return "invalid-frame";
      if (key(t.from) === key(t.to)) return "same-state";
      if (new URL(start.url).origin !== new URL(run.startUrl).origin || new URL(start.url).origin !== new URL(end.url).origin || address(start) !== c.from) return "wrong-start";
      const element = start.elements?.find(el => el.id === t.elementId);
      if (!element?.source) return "unlinked-source";
      if (location(element.source) !== location(c)) return "wrong-source";
      return address(end) === c.to ? "correct" : "wrong-destination";
    });
    const blocked = run.diagnostics?.some(d => d.code === "scenario-start-incomplete" &&
      d.message.startsWith(c.id + " "));
    const reason = run.diagnostics?.some(d => d.code === "scenario-step" && d.message.includes(" · " + c.id + ":"));
    return { id:c.id, group:c.group, kind:c.kind, observations, missing:hits.length ? undefined :
      blocked ? "start incomplete" : reason ? "step failed" : "no recorded edge (including blocked prerequisites)" };
  });
}

export function edges(rows) {
  const pairs = [];
  for (const row of rows) {
    // 한 사례에 여러 기록이 있으면 맞는 연결 하나만 인정하고 나머지는 추가 출력으로 센다.
    const extra = [...row.observations];
    const [first] = extra.splice(Math.max(0, extra.indexOf("correct")), 1);
    pairs.push({truth:"correct", predicted:first ?? null});
    for (const predicted of extra) pairs.push({truth:null,predicted});
  }
  return {planned:rows.length, recorded:rows.filter(r => r.observations.length).length, ...score(pairs)};
}

// 측정 도중 문서만 바뀐 경우도 명시적으로 허용한 비교에서만 이력을 남기고 진행한다.
export function verifyRevision(git, revision, allowDocs = false) {
  const head = git("rev-parse","HEAD");
  const status = git("status","--porcelain=v1","-z","--untracked-files=all").split("\0").filter(Boolean);
  // 문서 본문의 단순 수정만 허용한다. 이름 변경, 추가, 충돌은 다시 확인해야 한다.
  assert(!status.length || allowDocs && status.every(row => /^ M docs\/.+\.md$/.test(row)), "working tree mismatch");
  const edits = status.length ? {workingDocs:status.map(row => row.slice(3))} : {};
  if (head === revision) return {revision, head, docs:[], ...edits};
  assert(allowDocs, "app revision mismatch");
  const docs = git("diff","--no-renames","--name-only","-z",revision,head,"--").split("\0").filter(Boolean);
  assert(docs.length && docs.every(file => /^docs\/.+\.md$/.test(file)), "app source mismatch");
  return {revision, head, docs, ...edits};
}

function report(folder, app, phase, suffix) {
  const read = path => JSON.parse(readFileSync(path));
  const {cases, revision} = read(join(folder, app + "-truth.json"));
  const {runs} = read(join(folder, app + "-manifest-" + phase + suffix + ".json"));
  const project = resolve("..", app === "daylo" ? "focus-hybrid" : "routeone");
  const git = (...args) => execFileSync("git", ["-C",project,...args],{encoding:"utf8"}).trimEnd();
  const version = verifyRevision(git, revision, process.argv[5] === "--docs-only");
  const manifests = runs.map(r => {
    const run = read(join(r.directory, "result.json"));
    assert.equal(run.projectPath, project);
    if (r.role) assert.equal(run.sessionRole ?? "guest", r.role);
    if (r.ids.length) assert.equal(run.session, r.role === "guest" ? "guest" : "storage-state");
    return run;
  });
  const rows = runs.flatMap((r, i) => evaluateRun(manifests[i], r.ids.map(id => {
    const c = cases.find(c => c.id === id);
    assert(c && c.action === "click", id);
    if (r.role) assert(c.role === r.role && !!c.empty === !!r.empty, id);
    return c;
  }).filter(c => c.change !== false)));
  const ids = new Set(rows.map(r => r.id));
  assert.equal(ids.size, rows.length);
  assert.deepEqual(ids, new Set(cases.filter(c => c.action === "click" && c.change !== false).map(c => c.id)),
    "Every positive click must be scheduled, including inaccessible branches");
  return {app, phase, version, directories:runs.map(r => resolve(r.directory)),
    profiles:runs.map((r,i) => [r.role, r.empty, manifests[i].session, manifests[i].viewport]),
    paths:checkScreenLinks(app, "2026-12-27", manifests),
    total:edges(rows), dev:edges(rows.filter(r => r.group === "dev")),
    holdout:edges(rows.filter(r => r.group === "holdout")),
    excluded:cases.filter(c => !ids.has(c.id)).map(c => ({id:c.id,kind:c.kind})), rows};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , folder, app, suffix = ""] = process.argv;
  assert(["daylo", "routeone"].includes(app) && /^[-a-z]*$/.test(suffix));
  const before = report(folder, app, "before", suffix), final = report(folder, app, "final", suffix);
  assert.equal(new Set([...before.directories, ...final.directories]).size, before.directories.length + final.directories.length);
  assert.deepEqual(before.profiles, final.profiles);
  delete before.directories;
  delete final.directories;
  assert.deepEqual(before.rows.map(r => r.id), final.rows.map(r => r.id));
  const changed = final.rows.filter((r,i) => JSON.stringify(r) !== JSON.stringify(before.rows[i]));
  console.log(JSON.stringify({before,final,changed}, null, 2));
}
