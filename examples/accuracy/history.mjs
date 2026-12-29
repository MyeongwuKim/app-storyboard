// 12월 27일 감사 목록에 있던 실행만 다시 읽는다. 현재 브라우저 측정에는 과거 클릭을 합치지 않는다.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { frameReady } from "@app-storyboard/core/exploration-stats";
import { sourceFingerprint } from "../../packages/core/dist/source-id.js";
import { auditSites, clickSites } from "../audit-click-sites.mjs";
import { checkScreenLinks } from "../check-screen-links.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = path => readFileSync(path, "utf8");
const evidence = path => JSON.parse(read(join(root, ".app-storyboard/evidence", path + ".json")));
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
const revision = dir => ({
  head: git(dir, "rev-parse", "HEAD").trim(),
  dirty: Boolean(git(dir, "status", "--short")),
});

// 기존 audit-click-sites CLI와 동일한 분모를 사용하고, 미커밋 변경까지 포함한 입력 지문을 남긴다.
function collect(dir, src) {
  const hash = createHash("sha256");
  const sites = [];
  const files = readdirSync(join(dir, src), { recursive: true, withFileTypes: true })
    .filter(f => f.isFile() && !f.parentPath.includes("/__tests__"))
    .map(f => relative(dir, join(f.parentPath, f.name))).sort();
  for (const path of files) {
    if (!/\.[jt]sx$/.test(path) || /\.(test|spec|stories)\./.test(path)) continue;
    const text = read(join(dir, path));
    hash.update(JSON.stringify([path, sourceFingerprint(text)]));
    sites.push(...clickSites(path, text));
  }
  return { sites, jsxDigest: hash.digest("hex") };
}

function coverage(sites, runs) {
  const { total, counts } = auditSites(sites, runs);
  return { runs: runs.length, declarations: total, matched: counts.clicked + counts.seen, ...counts };
}

// 과거 스냅샷과 현재 소스에서 단일 파일만 바꿔 대조한다. 복원된 수치는 현재 측정값에 반영하지 않는다.
function dayloProbe(dir, sites, latest, all) {
  const file = "apps/web-ui/src/features/daylo/DayloHomeContent.tsx";
  const revision = "0843fbe66b8bf1095b354d95901118a96a3c14bd";
  const old = git(dir, "show", revision + ":" + file);
  const current = read(join(dir, file));
  const oldSites = clickSites(file, old);
  const substituted = sites.filter(s => s.file !== file).concat(oldSites);
  // 같은 JSX 구간 전체가 한 번만 나타날 때만 줄 이동을 제시한다.
  const block = old.split("\n").slice(396, 440).join("\n");
  const start = current.indexOf(block);
  const shift = start >= 0 && current.lastIndexOf(block) === start
    ? current.slice(0, start).split("\n").length - 397 : null;
  return {
    file, revision, previousFingerprint: sourceFingerprint(old), currentFingerprint: sourceFingerprint(current),
    clicks: auditSites(oldSites, latest).rows.filter(r => r.status === "clicked").map(({ line }) =>
      ({ line, currentLine: shift === null || line < 397 || line > 440 ? null : line + shift })),
    latest: coverage(substituted, latest), combined: coverage(substituted, all),
  };
}

function assess(app, project, src) {
  const dir = join(root, "..", project);
  const { ids, folder } = evidence("current-audit/viewer")[app];
  const { runs } = evidence("current-audit/" + app);
  const recent = ids.map(id => "run-" + id);
  if (new Set(runs).size !== runs.length || recent.some(id => !runs.includes(id))) throw Error("Invalid run list");
  const load = id => {
    const run = evidence(join(folder, id, "result"));
    if (relative(dir, run.projectPath)) throw Error("Unexpected project");
    return run;
  };
  const latest = recent.map(load);
  const previous = runs.filter(id => !recent.includes(id)).map(load);
  const all = [...latest, ...previous];
  const { sites, jsxDigest } = collect(dir, src);
  const frames = latest.flatMap(r => r.screens.flatMap(s => s.instances.flatMap(i => i.states)));
  return {
    current: { ...revision(dir), jsxDigest },
    latestRuns: latest.map(({ startedAt, schemaVersion, viewport, limits, session, scenarioChecks }) =>
      ({ startedAt, schemaVersion, viewport, limits, session: ["storage-state", "guest"].includes(session) ? session : null, scenarioChecks })),
    frames: frames.length, ready: frames.filter(frameReady).length,
    registered: checkScreenLinks(app, "2026-12-27", latest),
    latest: coverage(sites, latest), previous: coverage(sites, previous), combined: coverage(sites, all),
    ...(app === "daylo" && { fileProbe: dayloProbe(dir, sites, latest, all) }),
  };
}

console.log(JSON.stringify({
  mode: "stored-runs-only", originalEngineRevision: null, originalAppRevisions: null,
  currentEngine: revision(root), node: process.version,
  routeone: assess("routeone", "routeone", "apps/web/src"),
  daylo: assess("daylo", "focus-hybrid", "apps/web-ui/src"),
}, null, 2));
