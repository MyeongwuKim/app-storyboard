// 기존 정답표에서 미배정인 유효 클릭만 별도 브라우저 관측과 대조한다. 원 점수는 수정하지 않는다.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { interactionEvidence } from "@app-storyboard/core/exploration-stats";
const [tag, app, observed, out = tag] = process.argv.slice(2);
assert(["routeone", "daylo"].includes(app) && [tag, observed, out].every((t) => /^[a-z0-9-]+$/.test(t)));
const dir = resolve(".app-storyboard/accuracy/explorer/pairs");
const read = (file) => JSON.parse(readFileSync(file));
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const scored = read(join(dir, tag + "-" + app + ".json"));
const profile = app === "daylo" ? "daylo" : "USER";
const runInfo = scored.runs[profile];
assert.equal(Object.keys(scored.runs).length, 1);
assert(runInfo.file.startsWith(scored.phase + "/" + profile + "/runs/") && !runInfo.file.includes(".."));
const file = join(dir, runInfo.file);
assert.equal(hash(file), runInfo.sha256);
const run = read(file);
const proofDir = join(dir, observed, profile);
const info = read(join(proofDir, "conditions.json")),
  planFile = join(proofDir, "plan.json"),
  resultFile = join(proofDir, "observed.json");
assert.equal(info.independent, true);
for (const key of ["profile", "revision", "mock", "clock", "viewport"]) assert.deepEqual(info[key], runInfo.info[key]);
const { planHash, results } = read(resultFile),
  plan = read(planFile);
assert.equal(hash(planFile), planHash);
assert.deepEqual(
  plan.map((c) => c.id),
  results.map((r) => r.id),
);
assert.equal(new Set(plan.map((c) => c.id)).size, plan.length);
const reference = plan.map((c, i) => ({ ...c, actual: results[i] }));
const visualFile = join(dir, "observed-details.json");
const visual = existsSync(visualFile) ? read(visualFile) : {};
const key = (p) => JSON.stringify([p.screenId, p.instanceId, p.stateId]);
const address = (s) => {
  const u = new URL(s.url);
  return app === "daylo" ? u.hash.slice(1) : u.pathname + u.search;
};
const names = (s) => s.elements.filter((x) => x.bounds).map((e) => e.name);
const covers = (s) => s.elements.filter((e) => e.bounds && e.source?.file.endsWith("/MyRouteHistoryCover.tsx"));
function originMatches(c, s, e) {
  if (c.from !== address(s) || c.actual.name !== e.name || !e.bounds) return false;
  if (c.file !== e.source?.file || c.line !== e.source?.line || c.column !== e.source?.column) return false;
  const labels = names(s);
  if (c.id === "close-duration") return labels.includes("당일치기") && labels.includes("1박 2일");
  if (c.expanded != null) return labels.includes(c.expanded ? "날짜 목록 접기" : "날짜 목록 펼치기");
  if (c.district) return labels.includes("전체 · 적용");
  if (c.from === "/home" && Boolean(c.themeOpen) !== labels.includes("숲·산")) return false;
  if (c.id.startsWith("history-Cover")) {
    // 같은 선언의 반복 표지는 바로 다음 제목과 함께 확인한다.
    const index = s.elements.indexOf(e);
    return s.elements[index + 1]?.name.startsWith(c.title);
  }
  if (c.id === "close-manager" || c.id === "suggest") return s.heading === "페이지 관리";
  if (c.id.startsWith("select-filter")) return s.heading === "필터 옵션" && !labels.includes("확인 1");
  if (c.from.startsWith("/home") && s.overlay) return false;
  if (c.id.startsWith("shared-") || c.id === "expand-card" || c.id.startsWith("filter/"))
    return !s.overlay && !labels.includes("차단 · 신고");
  return true;
}
function destinationMatches(c, s, t, row) {
  const labels = names(t);
  if (c.id.startsWith("manager-on-"))
    return t.heading === "페이지 관리" && labels.includes("닫기") && labels.includes("새 페이지");
  if (c.id.startsWith("menu-on-"))
    return labels.includes("메뉴 닫기") && labels.includes("설정") && labels.includes("활동 기록");
  if (c.id.startsWith("select-") && c.date)
    return labels.some((x) => x.startsWith("2026년 12월 " + Number(c.date.slice(-2)) + "일 "));
  if (c.id.startsWith("reopen-")) return t.heading === "날짜 선택" && labels.includes("날짜 목록 펼치기");
  if (c.id.startsWith("task-")) return t.heading === c.title && labels.includes("제목 수정");
  if (c.id === "close-manager") return !t.overlay && labels.includes("페이지 관리");
  if (c.id === "suggest") return t.heading === c.title && labels.includes("15분");
  if (c.id.startsWith("stats-") || c.id.startsWith("later-")) return t.heading === c.title && labels.includes("닫기");
  if (c.district) return labels.includes(c.district + " · 적용");
  if (c.id.includes("region-")) return t.heading === c.title && labels.includes("전체 · 적용");
  if (c.id.includes("tab-")) return t.heading === c.title;
  if (c.id.includes("theme-"))
    return c.themeOpen
      ? !labels.includes("숲·산") && labels.includes("테마 전체")
      : labels.includes("숲·산") && labels.includes("바다");
  if (c.id.startsWith("language-")) return t.heading === "언어" && labels.includes("한국어Korean");
  if (c.id === "history") return t.heading === "여행 기록" && covers(t).length > 0;
  if (c.id.startsWith("filter/")) return t.heading === c.title && labels.includes("당일치기");
  if (c.id.startsWith("select-filter")) return t.heading === "필터 옵션" && labels.includes("확인 1");
  if (c.id === "close-duration")
    return labels.includes("기간") && !labels.includes("당일치기") && !labels.includes("1박 2일");
  if (c.id.startsWith("duration")) return labels.includes("당일치기") && labels.includes("1박 2일");
  if (c.id === "expand-card") return labels.includes("접기") && labels.includes("#당일치기");
  if (c.id.startsWith("scope/"))
    return t.heading === "가져올 일정 선택" && labels.some((x) => x.includes("스토리보드 테스트 해변"));
  if (c.id.startsWith("tag/")) return t.heading === "필터 옵션" && labels.includes("확인 1");
  if (c.id.startsWith("fold/")) return labels.includes("장소와 태그 모두 보기") && !labels.includes("#당일치기");
  if (c.id === "compact") {
    const ratio = (s, r) =>
      covers(s).length > 0 && covers(s).every((e) => Math.abs(e.bounds.width / e.bounds.height - r) < 0.01);
    return ratio(s, 1.74) && ratio(t, 2.6);
  }
  if (c.place) return labels.includes("일차 경로 닫기") && labels.includes(c.place);
  if (c.author) {
    assert(/^captures\/screen-\d+\.png$/.test(t.capture.file));
    row.visual = hash(join(dirname(file), t.capture.file));
    return visual[row.visual]?.author === c.author && visual[row.visual]?.title === c.title;
  }
  return false;
}
const { states, clicks } = interactionEvidence(run);
const assigned = new Set(scored.rows.flatMap((r) => [r.proof, ...(r.wrong ?? [])].filter(Number.isInteger)));
const rows = [];
for (const t of clicks) {
  const index = run.transitions.indexOf(t);
  if (assigned.has(index)) continue;
  const s = states.get(key(t.from)),
    d = states.get(key(t.to));
  const e = s.elements.find((e) => e.id === t.elementId);
  const matches = reference.filter((c) => originMatches(c, s, e));
  const row = { index };
  rows.push(row);
  if (matches.length !== 1) {
    row.verdict = matches.length ? "ambiguous" : "outside-sample";
    continue;
  }
  const c = matches[0];
  row.caseId = c.id;
  if (c.actual.stage !== "verified") {
    row.verdict = "unexecuted";
    continue;
  }
  assert.equal(c.actual.from, c.from);
  assert.equal(c.actual.to, c.to);
  row.verdict =
    address(d) !== c.to ? "wrong-address" : destinationMatches(c, s, d, row) ? "confirmed" : "state-not-proven";
}
assert.equal(rows.length, runInfo.unassigned);
const counts = Object.fromEntries(
  Object.entries(Object.groupBy(rows, (r) => r.verdict)).map(([k, v]) => [k, v.length]),
);
const output = {
  app,
  tag,
  observed,
  sourceRun: runInfo.sha256,
  planHash,
  observations: hash(resultFile),
  planned: plan.length,
  verified: results.filter((r) => r.stage === "verified").length,
  counts,
  uniqueConfirmed: new Set(rows.filter((r) => r.verdict === "confirmed").map((r) => r.caseId)).size,
  rows,
};
writeFileSync(join(dir, out + "-" + app + ".review.json"), JSON.stringify(output, null, 2), { flag: "wx" });
console.log(
  app,
  counts,
  rows.filter((r) => r.verdict !== "confirmed"),
);
