import { planningChecks } from "./daylo-planning.mjs";
import { recoveryChecks } from "./daylo-recovery.mjs";
import { checkScreenLinks } from "./check-screen-links.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { captureStoryboard } from "@app-storyboard/core/capture";
import { frameReady } from "@app-storyboard/core/exploration-stats";
import { analysisRunSchema, networkSettingsSchema } from "@app-storyboard/core/result";
import { matchesEntry } from "@app-storyboard/core/router-location";
import { serveStoryboard } from "@app-storyboard/viewer/server";
import { storyboard } from "@app-storyboard/vite-plugin";
import { collectionProfiles, resolveCaptureOptions } from "../packages/cli/dist/config.js";
import { dayloFixtures, dayloReadRules, user } from "./daylo-data-fixtures.mjs";
import { verifyActivityRows } from "./verify-child-actions.mjs";

const board = fileURLToPath(new URL("../", import.meta.url));
const outputDirectory = join(board, ".app-storyboard/evidence/daylo-auth");

/** 앱 프록시와 환경 파일을 제외하고 루프백 주소에서 화면 리소스만 제공한다. */
async function localWeb(projectPath, web, work, recovery) {
  const fromWeb = createRequire(join(web, "package.json"));
  const { createServer } = await import(pathToFileURL(fromWeb.resolve("vite")));
  return createServer({
    root: web, configFile: join(web, "vite.config.ts"), configLoader: "runner",
    cacheDir: join(work, "node_modules/.vite"), envDir: false, envPrefix: "STORYBOARD_TEST_",
    // 한 번 수집한 JSX와 이후 재생 화면의 원본을 유지한다.
    server: { host: "127.0.0.1", hmr: false, watch: null, port: 0 },
    plugins: [storyboard(projectPath), {
      name: "storyboard-daylo-readonly", enforce: "pre",
      configResolved(config) { config.server.proxy = undefined; },
      transformIndexHtml() {
        if (recovery) return [{ tag: "script", injectTo: "head-prepend", children: recovery.script }];
      },
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          const { pathname } = new URL(request.url, "http://127.0.0.1");
          if (!["GET", "HEAD"].includes(request.method) || /^\/(graphql|api|auth|daily-logs?)(\/|$)/.test(pathname)) {
            return response.writeHead(403).end();
          }
          next();
        });
      },
    }],
  });
}

/** 인증 서버 없이 이 실행의 Vite 주소에서만 인식하는 웹 테스트 세션을 만든다. */
async function sessionFile(work, origin, token) {
  const file = join(work, "storage.json");
  const state = { token, user, provider: null, apiOrigin: origin };
  const localStorage = [
    { name: "focus-web-auth", value: JSON.stringify({ state, version: 0 }) },
    { name: "focus-settings-guide-prompted-v1:" + user.id, value: "1" },
  ];
  await writeFile(file, JSON.stringify({ cookies: [], origins: [{ origin, localStorage }] }), { mode: 0o600, flag: "wx" });
  return file;
}

/** 배경에 남아 있는 홈 요소 대신 현재 해시 경로의 열린 화면과 해당 조회를 확인한다. */
function checks(guest, { dateKey, empty }) {
  const screens = [];
  const variants = [];
  if (guest) return { screens: [{ path: "/login", visible: [".daylo-login-shell"] }], variants };
  const overlay = ".daylo-overlay-active:not([inert]) ";
  function screen(path, visible, reads = []) {
    screens.push({ path, visible, requiredGraphql: ["Me", ...reads],
      hidden: [overlay + '[role="alert"]', ".daylo-login-shell", '.daylo-home [role="alert"]'] });
  }
  function compare(path, operationName, populated, missing) {
    // 할 일뿐 아니라 페이지와 메모도 함께 비워야 하므로 홈만 빈 응답을 직접 지정한다.
    const home = operationName === "DailyLogByDate";
    variants.push({ path: "/#" + path, operationName, populated: { visible: populated },
      collectionPath: home ? ["dailyLog", "todos"] : undefined,
      empty: { visible: missing, json: home ? { data: empty.DailyLogByDate } : undefined } });
  }
  screen("/date-tasks", [".daylo-home-wrap:not([inert]) .daylo-current-page, #daylo-pop-navigation:not([inert]) button"], ["DailyLogByDate", "DayloExecution"]);
  compare("/date-tasks", "DailyLogByDate",
    ['.daylo-current-page:has-text("책 한 장 읽기"):has-text("주간 계획 정리"):has-text("저녁 산책")'],
    ['.daylo-empty h2:text-is("아직 할 일이 없어요")']);
  screen("/calendar", [overlay + '[role="dialog"][aria-label="날짜 선택"]'], ["DailyLogsByMonth"]);
  const current = ".day-index-row[aria-current=date] strong";
  compare("/calendar", "DailyLogsByMonth", [current + ':text-is("1/3")'], [current + ':text-is("0/0")']);
  screen("/stats", [overlay + 'h1:text-is("활동 기록")', overlay + ":is(.log-totals[aria-busy=false], .activity-metrics)"],
    ["ActivityDates", "RecapDates", "DailyLogsByMonth"]);
  const count = overlay + 'button[data-log-date="' + dateKey + '"] .log-count';
  compare("/stats", "DailyLogsByMonth", [count + ':text-is("1/3")'], [count + ':text-is("—")']);
  screen("/thinking-space", ['[role=dialog][aria-label="Thinking Space"] textarea',
    '[role=dialog][aria-label="Thinking Space"] button:has-text("정리하기")']);
  screen("/later", [overlay + 'h1:text-is("나중에")', overlay + ".later-list"], ["LaterThoughts"]);
  compare("/later", "LaterThoughts", [overlay + '.later-row:has-text("도서관에서 여행책 빌리기")',
    overlay + '.later-row:has-text("산책 코스 찾아보기")'], [overlay + '.later-empty h2:text-is("나중에 할 일이 없어요")']);
  // 통합 검색은 목록 조회 없이 열리며, 생각 탭에서는 별도로 ThoughtArchive를 검증한다.
  screen("/memo", [overlay + 'h1:text-is("생각 보관함")', overlay + ".daylo-thought-archive"]);
  compare("/memo", "ThoughtArchive", [overlay + '.daylo-archive-preview:has-text("주말에 도서관")',
    overlay + '.daylo-archive-preview:has-text("창가에서 책을")'], [overlay + 'h2:text-is("보관한 생각이 없어요")']);
  for (const [slug, title, body] of [
    ["", "설정", "계정 관리"], ["/account", "계정 관리", "로그아웃"], ["/notifications", "알림 설정", "미완료 작업 리마인드"],
    ["/timer", "집중 및 휴식 시간 설정", "집중 시간"], ["/theme", "테마 설정", "Folio"],
    ["/privacy", "AI 사용 및 개인정보 관리", "저장된 기록"], ["/about", "앱 정보", "웹 버전"],
  ]) screen("/settings" + slug, [overlay + 'h1:text-is("' + title + '")', overlay + '.daylo-overlay-body:has-text("' + body + '")'],
    slug === "/notifications" ? ["NotificationSettings"] : []);
  const later = variants.find(variant => variant.operationName === "LaterThoughts");
  later.loading = { visible: [overlay + '.later-list [role=status]:has-text("불러오는 중")'] };
  later.error = { visible: [overlay + '.later-list [role=alert]:has-text("목록을 불러오지 못했어요")'] };
  return { screens, variants };
}

/** 앱의 읽기 전용 동선을 실제로 누르고 활성 탭이나 열린 창 안의 결과를 확인한다. */
function dayloScenarios({ dateKey, dateKeys, logs }, linksOnly) {
  const active = ".daylo-overlay-active:not([inert]) ";
  const step = (label, selector, visible, path, requiredOperations) =>
    ({ label, selector, expect: { visible: [visible], url: path && "/#" + path }, requiredOperations });
  const flow = (name, path, ...steps) => ({ name, startUrl: "/#" + path, steps });
  const menu = step("메뉴 열기", '.daylo-pop-trigger[aria-label="메뉴 열기"]', "#daylo-pop-navigation button");
  const archive = active + ".daylo-archive-navigation button";
  const home = '.daylo-home-wrap:not([inert]) .daylo-current-page:has-text("주간 계획 정리")';
  const calendar = step("날짜 선택", ".daylo-date-heading",
    '[aria-label="날짜 선택"] [aria-current="date"] strong:text-is("1/3")', "/calendar");
  const [year, month] = dateKey.split("-").map(Number);
  const today = '.day-index-row[aria-current=date]:has(time[datetime="' + dateKey + '"])';
  // 월 제목만 바뀐 로딩 프레임과 빈 달의 조회가 끝난 화면을 구분한다.
  function changeMonth(label, offset) {
    const date = new Date(year, month - 1 + offset, 1);
    const key = date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0");
    const row = offset ? '.day-index-row:has(time[datetime="' + key + '-01"]) strong:text-is("0/0")' :
      today + ' strong:text-is("1/3")';
    return step(label, active + '.day-index-toolbar button[aria-label="' + label + '"]',
      active + '.day-index-list[aria-busy=false] ' + row, "/calendar?date=" + dateKey, ["DailyLogsByMonth"]);
  }
  // 반복되는 행마다 실제 클릭한 날짜, 도착 주소, 본문 데이터가 함께 일치해야 한다.
  const days = dateKeys.flatMap(key => {
    const log = logs.find(item => item.dateKey === key);
    const count = log ? log.doneCount + "/" + log.todoCount : "0/0";
    const page = '.daylo-home-wrap:not([inert]) .daylo-home[data-daylo-date="' + key + '"]';
    const content = log ? '.daylo-current-page[data-daylo-page-id="' + log.pages[0].id + '"]:has-text("주간 계획 정리")' :
      '.daylo-current-page .daylo-empty h2:text-is("아직 할 일이 없어요")';
    const select = step("날짜 선택 " + key, active + '.day-index-row:has(time[datetime="' + key + '"]):has(strong:text-is("' + count + '"))',
      page + ' .daylo-date-heading time[datetime="' + key + '"]', "/date-tasks?date=" + key, ["DailyLogByDate"]);
    select.expect.visible.push(page + " " + content);
    select.expect.mockQuery = [{ operation: "DailyLogByDate", variable: "dateKey", param: "date" }];
    const backToToday = step("오늘로 돌아가기 " + key, page + " .daylo-back-today",
      '.daylo-home-wrap:not([inert]) .daylo-home[data-daylo-date="' + dateKey + '"] .daylo-current-page:has-text("주간 계획 정리")',
      "/date-tasks?date=" + dateKey);
    const flows = [flow(select.label, "/calendar", select, ...(key === dateKey ? [] : [backToToday]))];
    if (key <= dateKey) {
      const details = step("활동 상세 " + key, active + 'button[data-log-date="' + key + '"]:has(.log-count:text-is("' + (log ? count : "—") + '"))',
        active + '.activity-date time[datetime="' + key + '"]', "/stats?detail=" + key, ["DailyLogByDate", "DailyRecap", "TodoCarries"]);
      details.expect.visible.push(active + '.activity-metrics > div:first-child dd:text-is("' + count + '")',
        active + '.activity-recap ' + (key === dateKey ? '.daylo-summary' : 'button:text-is("회고 만들기")'));
      details.expect.mockQuery = details.requiredOperations.map(operation => ({ operation, variable: "dateKey", param: "detail" }));
      flows.push(flow(details.label, "/stats", details, step("활동 목록으로 " + key,
        active + '.activity-date:has(time[datetime="' + key + '"])',
        active + 'button[data-log-date="' + key + '"] .log-count:text-is("' + (log ? count : "—") + '")', "/stats")));
    }
    return flows;
  });
  // 활동 상세와 이전 생각 기록에서 날짜를 유지한 채 다른 화면으로 이동한다.
  const todayDetails = days.find(item => item.name === "활동 상세 " + dateKey).steps[0];
  const tasks = step("할 일 페이지 열기", active + ".activity-home-link",
    '.daylo-home-wrap:not([inert]) .daylo-home[data-daylo-date="' + dateKey + '"] .daylo-current-page:has-text("주간 계획 정리")',
    "/date-tasks?date=" + dateKey, ["DailyLogByDate"]);
  tasks.expect.mockQuery = [{ operation: "DailyLogByDate", variable: "dateKey", param: "date" }];
  const thoughts = step("이날 쓴 생각 보기", active + ".activity-thought-link",
    active + '.daylo-archive-action:has-text("모든 날짜 보기")', "/memo?date=" + dateKey, ["ThoughtArchive"]);
  thoughts.expect.mockQuery = [{ operation: "ThoughtArchive", variable: "dateKey", param: "date" }];
  const links = [
    flow(tasks.label, "/stats", { ...todayDetails, label: "할 일 이동 전 활동 상세" }, tasks),
    flow(thoughts.label, "/stats", { ...todayDetails, label: "생각 이동 전 활동 상세" }, thoughts),
    flow("이전 생각에서 할 일 열기", "/memo",
      step("이전 생각 열기", active + '.daylo-archive-preview:has-text("창가에서 책을")',
        active + '.daylo-archive-source:has-text("창가에서 책을")', "/memo"),
      { ...tasks, label: "해당 날짜의 할 일 보기", selector: active + '.daylo-archive-action:has-text("해당 날짜의 할 일 보기")' }),
  ];
  if (linksOnly) return links;
  return [
    ...days, ...links,
    flow("달력 열고 날짜 목록 크기 변경", "/date-tasks", calendar,
      step("날짜 목록 펼치기", active + 'button[aria-label="날짜 목록 펼치기"]',
        active + '.day-index[data-expanded=true] button[aria-label="날짜 목록 접기"]', "/calendar"),
      step("날짜 목록 접기", active + 'button[aria-label="날짜 목록 접기"]',
        active + '.day-index[data-expanded=false] button[aria-label="날짜 목록 펼치기"]', "/calendar"),
      step("오늘 날짜 행 선택", active + today, home, "/date-tasks?date=" + dateKey)),
    flow("달력에서 지난달과 다음 달 확인", "/date-tasks", calendar,
      changeMonth("이전 달", -1), changeMonth("다음 달", 0),
      changeMonth("다음 달", 1), changeMonth("이전 달", 0)),
    flow("달력에서 오늘 선택", "/date-tasks", calendar,
      step("오늘로 이동", active + 'button[aria-label="오늘로 이동"]', home, "/date-tasks")),
    flow("달력 닫기", "/date-tasks", calendar,
      step("달력 닫기", active + 'button[aria-label="닫기"]', home, "/date-tasks")),
    flow("메뉴 취소", "/date-tasks", menu,
      step("메뉴 닫기", '.daylo-pop-trigger[aria-label="메뉴 닫기"]', '.daylo-pop-trigger[aria-expanded=false]', "/date-tasks")),
    ...[["Thinking Space", "/thinking-space", '[role=dialog][aria-label="Thinking Space"] textarea'],
      ["나중에", "/later", active + '.later-row:has-text("산책 코스 찾아보기")'],
      ["활동 기록", "/stats", active + '.log-count:text-is("1/3")'],
      ["설정", "/settings", active + '[aria-label="설정 메뉴"]']].map(([title, path, marker]) =>
      flow("메뉴에서 " + title, "/date-tasks", menu, step(title, '#daylo-pop-navigation button:has-text("' + title + '")', marker, path))),
    ...[["account", "계정 관리"], ["notifications", "알림 설정"], ["timer", "집중 및 휴식 시간 설정"],
      ["theme", "테마 설정"], ["privacy", "AI 사용 및 개인정보 관리"], ["about", "앱 정보"]].map(([slug, title]) =>
      flow(title, "/settings", step(title, active + '[aria-label="설정 메뉴"] button:has-text("' + title + '")',
        active + 'h1:text-is("' + title + '")', "/settings/" + slug),
        step("설정으로 돌아가기", active + 'button[aria-label="뒤로 가기"]', active + '[aria-label="설정 메뉴"]', "/settings"))),
    flow("활동 기록에서 검색과 필터", "/stats",
      step("통합 검색", active + 'button[aria-label="통합 검색"]', archive + '[aria-pressed=true]:has-text("통합 검색")', "/memo"),
      step("생각", archive + ':text-is("생각")', active + '.daylo-archive-preview:has-text("주말에 도서관")', "/memo", ["ThoughtArchive"]),
      step("미정리", archive + ':text-is("미정리")',
        active + '.daylo-thought-archive:has(button[aria-pressed=true]:text-is("미정리")):not(:has(.daylo-archive-preview:has-text("창가에서 책을"))) .daylo-archive-preview:has-text("주말에 도서관")', "/memo", ["ThoughtArchive"])),
    ...["산책 코스 찾아보기", "도서관에서 여행책 빌리기"].map(title => flow(title, "/later",
      step(title, active + '.later-row:has-text("' + title + '")', 'dialog[open].later-sheet h2:text-is("' + title + '")', "/later"),
      step("나중에 목록으로", 'dialog[open].later-sheet button[aria-label="닫기"]', active + '.later-list:not(:has(dialog[open])) .later-row', "/later"))),
    ...["주말에 도서관", "창가에서 책을"].map(title => flow(title, "/memo",
      step(title, active + '.daylo-archive-preview:has-text("' + title + '")', active + '.daylo-archive-source:has-text("' + title + '")', "/memo"),
      step("생각 목록으로", active + '.daylo-archive-back', active + '.daylo-archive-preview:has-text("' + title + '")', "/memo"))),
  ];
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true,
    options: { planning: { type: "boolean" }, recovery: { type: "boolean" }, "links-only": { type: "boolean" }, guest: { type: "boolean" }, "no-view": { type: "boolean" } } });
  const linksOnly = values["links-only"];
  if (positionals.length !== 1 || [linksOnly, values.guest, values.recovery, values.planning].filter(Boolean).length > 1) throw new Error("Usage: node examples/daylo-auth-preview.mjs ../focus-hybrid [--guest | --links-only | --recovery | --planning] [--no-view]");
  const projectPath = resolve(positionals[0]);
  const web = join(projectPath, "apps/web-ui");
  const work = await mkdtemp(join(tmpdir(), "storyboard-daylo-"));
  let vite;
  let directory;
  try {
    const fixtures = dayloFixtures();
    const recovery = values.recovery && recoveryChecks(fixtures);
    const focused = recovery || (values.planning ? planningChecks(fixtures) : undefined);
    vite = await localWeb(projectPath, web, work, recovery);
    await vite.listen();
    const origin = new URL(vite.resolvedUrls.local[0]).origin;
    assert.equal(new URL(origin).hostname, "127.0.0.1");
    const token = randomUUID();
    const { screens, variants } = checks(values.guest, fixtures);
    if (focused) {
      variants.length = 0;
      screens.splice(0, screens.length, ...(focused.screens ?? screens.filter(item => focused.startUrls.includes("/#" + item.path))));
    } else if (linksOnly) {
      variants.length = 0;
      screens.splice(0, screens.length, ...screens.filter(s => ["/memo", "/date-tasks", "/stats"].includes(s.path)));
    }
    const settings = { startUrls: focused?.startUrls ?? screens.map(screen => "/#" + screen.path), viewport: "mobile", maxDurationMs: 900000,
      maxNodes: 145, maxStatesPerScreen: 48, maxDataActionsPerFrame: 4, scenarios: values.guest ? [] : focused?.scenarios ?? dayloScenarios(fixtures, linksOnly),
      ...(linksOnly || focused ? { maxStateDepth: 0, maxDataDepth: 0 } : {}),
      readiness: { stableForMs: recovery ? 650 : 480, maxWaitMs: recovery ? 10000 : 4000, screens },
      network: { graphqlMocks: values.guest ? [] : fixtures.graphqlMocks } };
    const options = resolveCaptureOptions({}, board, { projectPath, settings, outputDirectory, configDirectory: work }, origin, web);
    if (!values.guest) options.storageStatePath = await sessionFile(work, origin, token);
    const profiles = collectionProfiles(variants, options);
    const initialMocks = options.network.graphqlMocks;
    if (!values.guest) {
      // 비교용 기준일을 고른 뒤 날짜별 조회를 추가한다. 생성 응답이 있는 작업은 동일 범위의 변수만 사용한다.
      const dated = networkSettingsSchema.parse({ graphqlMocks: fixtures.dateMocks }).graphqlMocks;
      options.network = networkSettingsSchema.parse({ ...options.network, graphqlMocks: dayloReadRules(initialMocks, dated, fixtures.pending) });
      for (const profile of profiles.filter(p => p.report.variant === "populated")) {
        profile.mocks.push(...dated.filter(rule => rule.operationName === profile.report.operations[0])
          .map(rule => ({ ...rule, generated: true })));
      }
    }
    // 홈·캘린더·통계가 함께 읽는 날짜별 데이터도 같은 빈 상태로 맞춘다.
    for (const profile of profiles.filter(p => p.report.variant === "empty")) {
      for (const rule of initialMocks) {
        const data = fixtures.empty[rule.operationName];
        if (data && rule.operationName !== profile.report.operations[0]) profile.mocks.push({ ...rule, generated: true, json: { data } });
      }
    }
    ({ directory } = await captureStoryboard({ ...options, explore: !values.guest, dataProfiles: profiles }));
    console.log("Result: " + directory);
    const text = await readFile(join(directory, "result.json"), "utf8");
    assert.ok(!text.includes(token), "A session token appeared in the saved result.");
    const run = analysisRunSchema.parse(JSON.parse(text));
    assert.equal(run.session, values.guest ? "guest" : "storage-state");
    const frames = run.screens.flatMap(s => s.instances.flatMap(i => i.states));
    const missing = options.startUrls.filter(url => !frames.some(frame =>
      frame.dataVariant !== "empty" && frameReady(frame) && matchesEntry(url, new URL(frame.url))));
    const results = run.collectionChecks ?? [];
    const failed = results.filter(c => c.status !== "verified");
    console.log(JSON.stringify({ screens: run.screens.length, frames: frames.length, verified: results.length - failed.length,
      variants: results.length, steps: run.scenarioChecks, missing: missing.map(url => url.hash), failed: failed.map(c => [c.path, c.variant, c.failure]) }));
    assert.equal(missing.length, 0, "Some Daylo screens did not render.");
    assert.equal(results.length, profiles.length);
    if (!values.guest) {
      assert.equal(run.scenarioChecks.done, run.scenarioChecks.total, "Some Daylo interactions did not complete.");
      if (!focused) assert.deepEqual(checkScreenLinks("daylo", fixtures.dateKey, [run]).missingLinks, []);
      if (!linksOnly && !focused) verifyActivityRows(run, fixtures.dateKeys.filter(key => key <= fixtures.dateKey));
    }
    assert.equal(failed.length, 0, "Some Daylo collection checks failed.");
    assert.ok(frames.every(frame => !(frame.network?.responses ?? []).some(response => response.source === "test-api")));
  } finally {
    try { await vite?.close(); } finally { await rm(work, { recursive: true, force: true }); }
  }
  if (!values["no-view"]) console.log("Viewer: " + (await serveStoryboard(directory)).url + "/?lang=ko");
}

await main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
