// 실행 예시 node examples/accuracy/pairs-score.mjs check daylo daylo report
// APP_STORYBOARD_PAIR_TRUTH는 고정한 두 앱의 정답 JSON 디렉터리다.
// 저장된 자동 클릭만 대조한다. 기준 URL은 해시 내부 경로, 모든 쿼리까지 정확히 일치해야 한다.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { score } from "./score.mjs";
import { interactionEvidence, frameReady } from "@app-storyboard/core/exploration-stats";
const [phase, app, profiles, tag = phase] = process.argv.slice(2);
assert(["routeone", "daylo"].includes(app));
assert(/^[a-z0-9-]+$/.test(phase) && /^[a-z0-9-]+$/.test(tag));
const scope = profiles.split(",");
assert(
  scope.length === new Set(scope).size &&
    scope.every((id) => (app === "daylo" ? id === "daylo" : ["USER", "OWNER", "guest", "empty"].includes(id))),
);
const dir = resolve(".app-storyboard/accuracy/explorer/pairs");
const read = (p) => JSON.parse(readFileSync(p));
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const truthFile = join(process.env.APP_STORYBOARD_PAIR_TRUTH ?? join(dir, "../../v4/reference"), app + "-truth.json");
const truth = read(truthFile);
assert.equal(truth.cases.length, app === "daylo" ? 80 : 79);
assert.equal(new Set(truth.cases.map((c) => c.id)).size, truth.cases.length);
const profile = (c) => (c.empty ? "empty" : (c.role ?? "daylo"));
const key = (p) => JSON.stringify([p.screenId, p.instanceId, p.stateId]);
const addr = (raw) => {
  const u = new URL(raw);
  return u.hash.startsWith("#/") ? u.hash.slice(1) : u.pathname + u.search;
};
const loc = (p) => p && JSON.stringify([p.file, p.line, p.column]);
const counts = (list) =>
  Object.fromEntries(Object.entries(Object.groupBy(list, (x) => x)).map(([k, v]) => [k, v.length]));
const runs = {};
for (const id of scope) {
  const root = join(dir, phase, id),
    info = read(join(root, "conditions.json"));
  assert.equal(info.revision, truth.revision);
  assert.equal(info.profile, id);
  const files = readdirSync(join(root, "runs"))
    .map((d) => join(root, "runs", d, "result.json"))
    .filter(existsSync);
  assert.equal(files.length, 1);
  const file = files[0],
    run = read(file);
  assert.equal(run.exploration.mode, info.mode === "balanced" ? undefined : info.mode);
  assert.deepEqual(run.limits, info.limits);
  assert.deepEqual(run.viewport, info.viewport);
  assert.equal(run.isolatedExploration, true);
  assert.equal(run.limits.maxDurationMs, 220000);
  assert(!run.scenarioChecks);
  assert.deepEqual(run.startUrls.map(addr), ["/"]);
  assert.equal(run.session, id === "guest" ? "guest" : "storage-state");
  assert.equal(run.sessionRole, id === "empty" ? "USER" : id === "guest" || id === "daylo" ? undefined : id);
  assert(run.transitions.every((t) => t.trigger === "element-click"));
  const { states, rows, clicks } = interactionEvidence(run);
  const frames = [...states.entries()].filter(([, f]) => frameReady(f));
  runs[id] = { run, info, file, states, frames, rows, clicks };
}
assert.equal(new Set(Object.values(runs).map((r) => r.info.engine)).size, 1, "Do not combine different builds.");
// 같은 JSX에서 여러 항목을 렌더링할 때는 링크 또는 관측된 이름으로 분리한다.
function control(c, e, s) {
  if (!e.bounds || loc(c) !== loc(e.source)) return false;
  const selector = c.selector ?? c.target;
  const date = selector.match(/(?:datetime|data-log-date)="(\d{4})-(\d{2})-(\d{2})"/);
  if (date && !e.name.includes(+date[2] + "월 " + +date[3] + "일")) return false;
  const href = selector.match(/\[href(\^?)="([^"]+)"\]/);
  if (href && (!e.href || (href[1] ? !addr(e.href).startsWith(href[2]) : addr(e.href) !== href[2]))) return false;
  const aria = selector.match(/\[aria-label="([^"]+)"\]$/)?.[1];
  if (aria && e.name !== aria) return false;
  const text = [...selector.matchAll(/:(has-text|text-is)\("([^"]+)"\)/g)].at(-1);
  if (
    text &&
    !selector.includes("section:has(") &&
    (text[1] === "text-is" ? e.name !== text[2] : !e.name.includes(text[2]))
  )
    return false;
  if (
    c.setup?.length &&
    c.target.startsWith("dialog[open]") &&
    (!s.overlay || !c.setup[0].includes('"' + s.heading + '"'))
  )
    return false;
  if (c.id === "menu" || c.id === "hide-menu") return e.name === c.target;
  if (c.id === "manage" || c.id === "calendar") return !s.overlay;
  if (c.id === "brief") return !!s.overlay && s.heading === "페이지 관리";
  if (c.id === "schedule" || c.id === "repeat") return !!s.overlay && s.heading?.includes("아침 브리핑");
  if (app === "routeone" && !c.setup?.length && s.overlay && c.from !== "/notifications") return false;
  return true;
}
// 매니페스트에 없는 작성자명은 실제 도착 PNG를 독립적으로 판독한 기록과 다시 대조한다.
const visualFile = join(dir, "visual-evidence.json");
const visual = existsSync(visualFile) ? read(visualFile) : {};
const marker = (c, s, t, file, row) => {
  if (c.expected.startsWith(".shared-route-identity:")) {
    const sha256 = sha(join(dirname(file), t.capture.file));
    const evidence = visual[sha256];
    const ok =
      evidence && c.expected.includes('"' + evidence.author + '"') && c.target.endsWith('("' + evidence.title + '")');
    if (ok) row.visual = sha256;
    return !!ok;
  }
  if (c.to !== c.from) return true;
  const labels = t.elements.filter((e) => e.bounds).map((e) => e.name);
  const dialog = c.expected.match(/^dialog\[open\] h2:text-is\("([^"]+)"\)/);
  if (dialog) return !!t.overlay && t.heading === dialog[1];
  if (c.target.startsWith("dialog[open]") && s.overlay) return !t.overlay && labels.includes(s.heading);
  if (c.id === "manage") return !!t.overlay && t.heading === "페이지 관리" && labels.includes("새 페이지");
  if (c.id === "brief")
    return (
      !!t.overlay && t.heading?.includes("아침 브리핑") && labels.includes("반복 할 일") && labels.includes("일정 조정")
    );
  if (c.id === "menu") return labels.includes("메뉴 닫기") && labels.includes("설정");
  if (c.id === "hide-menu") return labels.includes("메뉴 열기") && !labels.includes("설정");
  if (c.id === "expand" || c.id === "collapse")
    return labels.includes(c.id === "expand" ? "날짜 목록 접기" : "날짜 목록 펼치기");
  return false;
};
const positive = truth.cases.filter((c) => c.action === "click" && c.change !== false);
assert.equal(positive.length, app === "daylo" ? 72 : 75);
const selected = new Set();
const rows = positive.map((c) => {
  const id = profile(c),
    r = runs[id],
    row = { id: c.id, group: c.group, profile: id };
  const miss = (reason) => ({ ...row, missing: reason });
  if (!r) return miss("profile-not-run");
  const frames = r.frames.filter(([, f]) => addr(f.url) === c.from);
  if (!frames.length) {
    const path = c.from.split("?")[0];
    const samePath = r.frames.some(([, f]) => addr(f.url).split("?")[0] === path);
    return miss(samePath ? "start-query-different" : "start-not-ready");
  }
  const controls = frames.flatMap(([k, f]) => f.elements.filter((e) => control(c, e, f)).map((e) => [k, e.id]));
  if (!controls.length) return miss("control-or-state-not-matched");
  row.mapped = true;
  const matches = (t) => controls.some(([k, el]) => k === key(t.from) && el === t.elementId);
  const events = r.rows.filter(matches);
  row.reasons = [
    ...new Set(
      events.map((e) =>
        [e.status, e.failureStage ?? e.cause, e.cause === "budget" ? e.reason?.match(/^max\w+/)?.[0] : null]
          .filter(Boolean)
          .join("/"),
      ),
    ),
  ];
  const candidates = r.clicks.filter(matches);
  if (!candidates.length)
    return miss(!row.reasons.length ? "no-event" : row.reasons.length === 1 ? row.reasons[0] : "multiple-status");
  const correct = [],
    wrong = [],
    unconfirmed = [];
  for (const t of candidates) {
    const dest = r.states.get(key(t.to)),
      idx = r.run.transitions.indexOf(t);
    if (addr(dest.url) !== c.to) wrong.push(idx);
    else if (marker(c, r.states.get(key(t.from)), dest, r.file, row)) correct.push(idx);
    else unconfirmed.push(idx);
  }
  row.candidates = candidates.map((t) => r.run.transitions.indexOf(t));
  if (wrong.length) row.wrong = wrong;
  if (unconfirmed.length) row.unconfirmed = unconfirmed;
  if (!correct.length) return miss(wrong.length ? "wrong-destination" : "state-marker-unverified");
  const unique = correct.find((i) => !selected.has(id + "/" + i));
  if (unique === undefined) return miss("ambiguous-shared-record");
  selected.add(id + "/" + unique);
  return { ...row, proof: unique };
});
function stats(items) {
  const pairs = items.map((row) => ({ truth: "match", predicted: row.proof != null ? "match" : null }));
  const fp = new Set(items.flatMap((row) => row.wrong?.map((i) => row.profile + "/" + i) ?? []));
  for (const k of fp) if (!selected.has(k)) pairs.push({ truth: null, predicted: "wrong" });
  return {
    cases: items.length,
    mapped: items.filter((r) => r.mapped).length,
    ...score(pairs),
    missing: counts(items.map((r) => r.missing).filter(Boolean)),
  };
}
const summary = {
  scorer: sha(new URL(import.meta.url)),
  truth: sha(truthFile),
  app,
  phase,
  all: truth.cases.length,
  excluded: truth.cases
    .filter((c) => !positive.includes(c))
    .map((c) => ({ id: c.id, reason: c.change === false ? "no-change" : "non-click" })),
  total: stats(rows),
  coveredProfiles: stats(rows.filter((r) => runs[r.profile])),
  dev: stats(rows.filter((r) => r.group === "dev")),
  holdout: stats(rows.filter((r) => r.group === "holdout")),
  runs: Object.fromEntries(
    Object.entries(runs).map(([id, { file, info, run, frames, clicks, rows: events }]) => [
      id,
      {
        file: relative(dir, file),
        sha256: sha(file),
        info,
        states: frames.length,
        wallMs: run.captureMetrics.wallMs,
        raw: run.transitions.length,
        eligible: clicks.length,
        unassigned:
          clicks.length -
          rows.filter((r) => r.profile === id && r.proof != null).length -
          new Set(rows.filter((r) => r.profile === id).flatMap((r) => r.wrong ?? [])).size,
        events: counts(events.map((e) => [e.status, e.failureStage ?? e.cause].filter(Boolean).join("/"))),
        completion: run.exploration.completion,
      },
    ]),
  ),
  rows,
};
writeFileSync(join(dir, tag + "-" + app + ".json"), JSON.stringify(summary, null, 2) + "\n", { flag: "wx" });
console.log(
  tag,
  app,
  summary.total,
  rows.filter((r) => r.proof != null).map((r) => r.id),
);
