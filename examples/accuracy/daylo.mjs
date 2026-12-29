import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { dayloFixtures, dayloReadRules, user } from "../daylo-data-fixtures.mjs";

const project = fileURLToPath(new URL("../../../focus-hybrid", import.meta.url));
const web = join(project, "apps/web-ui");
const clock = new Date("2026-12-27T12:00:00+09:00");
const today = "2026-12-27";
const home = "/date-tasks?date=" + today;
const active = ".daylo-overlay-active:not([inert]) ";
const settings = active + '[aria-label="설정 메뉴"]';
const list = active + ".daylo-archive-preview";
const calendar = active + ".day-index-list[aria-busy=false]";
const homeReady = '.daylo-home-wrap:not([inert]) .daylo-current-page:has-text("주간 계획 정리")';
const monthReady = active + '.log-count:text-is("1/3")';
const menu = ".daylo-pop-trigger";
const archive = active + ".daylo-archive-navigation button";
const sheet = "dialog[open].later-sheet";
const src = name => "apps/web-ui/src/" + (name === "App" || name.startsWith("pages/") ? "" :
  "features/" + (name.includes("/") ? "" : "daylo/")) + name + ".tsx";

// 앱의 JSX와 핸들러를 기준으로 고정한 선언 위치와 도착 조건. 같은 주소에서는 활성 탭이나 대화상자까지 확인한다.
function step(id, kind, target, file, line, selector, to, marker, state, change = true) {
  return { id, kind, target, file: src(file), line, selector, to, marker, state, change };
}
const showMenu = step("menu", "popup", "메뉴 열기", "DayloPopMenu", 34, menu + "[aria-expanded=false]", home, menu + "[aria-expanded=true]", "메뉴 표시");
const showCalendar = step("calendar", "sheet", "날짜 선택", "DayloHomeContent", 411, ".daylo-date-heading", "/calendar?date=" + today,
  calendar + ' [aria-current=date] strong:text-is("1/3")', "날짜 목록");
const selectDate = key => step("select-" + key, "dynamic", key, "DayloCalendarPage", 96,
  calendar + ' button:has(time[datetime="' + key + '"])', "/date-tasks?date=" + key,
  '.daylo-home-wrap:not([inert]) [data-daylo-date="' + key + '"] ' +
    (key === "2026-12-01" || key > today ? ".daylo-empty" : '.daylo-current-page:has-text("주간 계획 정리")'), "선택 일자 할 일");
const showDetail = key => step("detail-" + key, "dynamic", key, "ActivityMonth", 136,
  active + 'button[data-log-date="' + key + '"]', "/stats?detail=" + key,
  active + '.activity-date time[datetime="' + key + '"]', "일별 활동");
const thought = "thought-archive/ThoughtArchive";
const preview = (id, title) => step("read-" + id, "detail", title, thought, 32, list + ':has-text("' + title + '")',
  "/memo", active + '.daylo-archive-source:has-text("' + title + '")', title + " 원문");
const tab = (title, line, path = "/memo") => step("tab-" + line, "tab", title, thought, line,
  archive + ':text-is("' + title + '")', path, archive + '[aria-pressed=true]:text-is("' + title + '")', title + " 탭");
const heading = label => active + 'button[aria-label="' + label + '"]';

/** 검증용 동선은 전체 시퀀스 단위로 분리한다. 공통 준비 동작은 반복 채점하지 않는다. */
function scenarios() {
  const flows = [];
  const add = (group, path, ready, ...steps) => flows.push({ group, path, ready, steps });
  const setup = s => ({ ...s, setup: true });
  add("dev", home, homeReady, showMenu, step("hide-menu", "popup", "메뉴 닫기", "DayloPopMenu", 34, menu + "[aria-expanded=true]", home, menu + "[aria-expanded=false]", "메뉴 숨김"));
  for (const [path, title, marker, group] of [
    ["/settings", "설정", settings, "dev"], ["/stats", "활동 기록", monthReady, "dev"],
    ["/later", "나중에", active + ".later-row", "holdout"], ["/thinking-space", "Thinking Space", '[role=dialog][aria-label="Thinking Space"] textarea', "dev"],
  ]) {
    const steps = [step("open-" + path.slice(1), "menu", title, "DayloPopMenu", 32,
      '#daylo-pop-navigation button:has-text("' + title + '")', path + "?date=" + today + "&page=day-" + today + "-page", marker, title)];
    if (path === "/thinking-space") steps.push(
      step("disabled", "disabled", "빈 생각 저장", "thinking-space/ThinkingSpace", 382, "button.daylo-save-only", steps[0].to, "button.daylo-save-only:disabled", "빈 입력 유지", false),
      step("close-thinking", "sheet", "닫기", "thinking-space/ThinkingSheet", 132, '[role=dialog][aria-label="Thinking Space"] button[aria-label="닫기"]', home, homeReady, "할 일"));
    add(group, home, homeReady, setup(showMenu), ...steps);
  }
  for (const [slug, title, group] of [
    ["account", "계정 관리", "dev"], ["notifications", "알림 설정", "dev"], ["timer", "집중 및 휴식 시간 설정", "holdout"],
    ["theme", "테마 설정", "dev"], ["privacy", "AI 사용 및 개인정보 관리", "holdout"], ["about", "앱 정보", "dev"],
  ]) add(group, "/settings", settings,
    step("pref-" + slug, "route", title, "pages/SettingsPage", 50, settings + ' button:has-text("' + title + '")', "/settings/" + slug, active + 'h1:text-is("' + title + '")', title),
    step("back-" + slug, "back", "뒤로 가기", "App", 579, heading("뒤로 가기"), "/settings", settings, "설정 목록"));
  const calButton = label => active + '.day-index-toolbar button[aria-label="' + label + '"]';
  add("dev", home, homeReady, showCalendar,
    step("expand", "sheet", "날짜 목록 펼치기", "DayloCalendarPage", 72, heading("날짜 목록 펼치기"), showCalendar.to, heading("날짜 목록 접기"), "펼침"),
    step("collapse", "sheet", "날짜 목록 접기", "DayloCalendarPage", 72, heading("날짜 목록 접기"), showCalendar.to, heading("날짜 목록 펼치기"), "접힘"),
    step("dismiss-calendar", "back", "닫기", "DayloCalendarPage", 84, calButton("닫기"), home, homeReady, "할 일"));
  add("holdout", home, homeReady, setup(showCalendar),
    ...[["이전 달", "2026-11"], ["다음 달", "2026-12"], ["다음 달", "2027-01"], ["이전 달", "2026-12"]].map(([label, month], i) =>
      step("month-" + i, "month", label, "DayloCalendarPage", label === "이전 달" ? 77 : 82, calButton(label), showCalendar.to,
        calendar + ' time[datetime="' + month + '-01"]', month)),
    step("today", "route", "오늘로 이동", "DayloCalendarPage", 83, calButton("오늘로 이동"), home, homeReady, "오늘 할 일"));
  for (const key of [today, "2026-12-26", "2026-12-25", "2026-12-01", "2026-12-28"]) {
    add(key.endsWith("25") || key.endsWith("28") ? "holdout" : "dev", "/calendar", calendar, selectDate(key),
      ...key === today ? [] : [step("return-" + key, "conditional", "오늘로 돌아가기", "DayloHomeContent", 423, ".daylo-back-today", home,
        '.daylo-home-wrap:not([inert]) [data-daylo-date="' + today + '"] .daylo-current-page:has-text("주간 계획 정리")', "오늘 할 일")]);
  }
  for (const key of [today, "2026-12-26", "2026-12-25", "2026-12-01"]) {
    add(key.endsWith("25") ? "holdout" : "dev", "/stats", monthReady, showDetail(key),
      step("activity-back-" + key, "back", "날짜별 활동 보기", "ActivityDay", 92, active + ".activity-date", "/stats", monthReady, "활동 목록"));
  }
  add("dev", "/stats", monthReady, setup(showDetail(today)),
    step("activity-tasks", "dynamic", "할 일 페이지 열기", "ActivityDay", 175, active + ".activity-home-link", home, homeReady, "오늘 할 일"));
  const dated = "/memo?date=" + today;
  add("dev", "/stats", monthReady, setup(showDetail(today)),
    step("activity-memo", "dynamic", "이날 쓴 생각 보기", "ActivityDay", 141, active + ".activity-thought-link", dated, active + '.daylo-archive-action:has-text("모든 날짜 보기")', "해당 날짜 기록"),
    step("all", "filter", "모든 날짜 보기", thought, 164, active + ".daylo-archive-action", dated, active + '.daylo-archive-action:has-text("만 보기")', "모든 날짜 기록"),
    step("one", "filter", "이 날짜만 보기", thought, 164, active + ".daylo-archive-action", dated, active + '.daylo-archive-action:has-text("모든 날짜 보기")', "해당 날짜 기록"));
  const search = "/memo?mode=search";
  add("dev", "/stats", monthReady, step("search", "route", "통합 검색", "App", 583, heading("통합 검색"), search, tab("통합 검색", 122).marker, "검색"),
    tab("생각", 120, search), tab("미정리", 121, search), tab("통합 검색", 122, search));
  add("holdout", "/memo", list, { ...tab("생각", 120), id: "same-tab", kind: "unchanged", change: false });
  for (const [id, title] of [["saved", "주말에 도서관"], ["legacy", "창가에서 책을"], ["committed", "도서관에서 여행책"]]) {
    add(id === "committed" ? "holdout" : "dev", "/memo", list, preview(id, title),
      step("memo-back-" + id, "back", "목록으로", thought, 47, active + ".daylo-archive-back", "/memo", list + ':has-text("' + title + '")', "생각 목록"));
  }
  add("dev", "/memo", list, setup(preview("legacy", "창가에서 책을")),
    step("memo-tasks", "dynamic", "해당 날짜의 할 일 보기", thought, 73, active + '.daylo-archive-action:has-text("해당 날짜의 할 일 보기")', home, homeReady, "오늘 할 일"));
  for (const [i, title] of ["산책 코스 찾아보기", "도서관에서 여행책 빌리기"].entries()) {
    const row = active + '.later-row:has-text("' + title + '")';
    add(i ? "holdout" : "dev", "/later", row,
      step("later-" + i, "modal", title, "later/LaterPage", 37, row, "/later", sheet + ' h2:text-is("' + title + '")', title + " 상세"),
      step("confirm-" + i, "confirm", "나중에에서 삭제", "later/LaterSheet", 64, sheet + " .later-remove", "/later", sheet + " .later-confirm", "삭제 확인창"),
      step("cancel-" + i, "confirm", "취소", "later/LaterSheet", 43, sheet + ' .later-confirm button:text-is("취소")', "/later", sheet + " .later-remove", title + " 상세"),
      step("close-" + i, "modal", "닫기", "later/LaterSheet", 37, sheet + ' button[aria-label="닫기"]', "/later", row, "나중에 목록"));
  }
  const manager = step("manage", "modal", "페이지 관리", "DayloPageChrome", 18, ".daylo-page-menu", home, ".page-manager-create", "페이지 관리");
  const brief = step("brief", "modal", "아침 브리핑", "PageManager", 144, '.page-manager button:has-text("아침 브리핑")', home, ".next-brief-title", "브리핑");
  const edit = (id, label, file, line, selector, value, enabled) => ({
    ...step(id, "form", label, "planning/" + file, line, selector, home, ".next-panel .daylo-primary-button:" + (enabled ? "enabled" : "disabled"), enabled ? "실행 가능" : "실행 불가"),
    value,
  });
  const repeat = 'input[aria-label="반복할 내용"]';
  add("dev", home, homeReady, manager, brief,
    step("repeat", "modal", "반복 할 일", "planning/Briefing", 33, '.next-choices button:text-is("반복 할 일")', home, repeat, "반복 설정"),
    edit("repeat-fill", "반복할 내용", "RepeatPanel", 60, repeat, "산책", true),
    edit("repeat-clear", "반복할 내용", "RepeatPanel", 60, repeat, "", false));
  const plan = 'input[aria-label="일정 요청"]';
  const budget = '.pip-fields input[inputmode="numeric"]';
  add("holdout", home, homeReady, setup(manager), setup(brief),
    step("schedule", "modal", "일정 조정", "planning/Briefing", 34, '.next-choices button:text-is("일정 조정")', home, plan, "일정 조정"),
    edit("plan-fill", "일정 요청", "SchedulePanel", 74, plan, "내일 산책", true),
    edit("plan-clear", "일정 요청", "SchedulePanel", 74, plan, "", false),
    edit("budget-fill", "남은 시간", "SchedulePanel", 78, budget, "45", true),
    edit("budget-invalid", "남은 시간", "SchedulePanel", 78, budget, "1441", false));
  return flows;
}

const flows = scenarios();
export const cases = flows.flatMap(({group, path, ready, steps}) =>
  steps.flatMap(({id, kind, target, file, line, selector, to, marker, state, change, setup, value}, i) => setup ? [] : [{
    id, group, kind, target, file, line, selector, to, change,
    from: i ? steps[i - 1].to : path,
    pre: ["회원", path, ready, ...steps.slice(0, i).map(s => s.state)].join(" → "),
    action: kind === "form" ? "fill " + JSON.stringify(value) : kind === "disabled" ? "비활성 버튼 클릭 시도" : "click",
    expected: state + " · " + marker,
  }]));

// 환경 변수, 프록시, 외부 요청을 차단하고 정해진 읽기 응답만 모의한다.
async function localServer(work) {
  const { createServer } = await import(pathToFileURL(createRequire(join(web, "package.json")).resolve("vite")));
  return createServer({
    root: web, configFile: join(web, "vite.config.ts"), configLoader: "runner", envDir: false,
    envPrefix: "STORYBOARD_TEST_", cacheDir: join(work, "vite"), logLevel: "error",
    server: { host: "127.0.0.1", hmr: false, watch: null, port: 0 },
    plugins: [storyboard(project), {
      name: "daylo-fixture-only", enforce: "pre",
      configResolved(config) { config.server.proxy = undefined; },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (!["GET","HEAD"].includes(req.method) || /^\/(api|graphql|auth|daily-logs?)\b/.test(req.url)) return res.writeHead(403).end();
          next();
        });
      },
    }],
  });
}

async function contextFor(browser, origin, member) {
  const fixtures = dayloFixtures(clock);
  assert.equal(fixtures.dateKey, today);
  const rules = dayloReadRules(fixtures.graphqlMocks, fixtures.dateMocks, fixtures.pending);
  const state = { token: randomUUID(), user, provider: null, apiOrigin: origin };
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, serviceWorkers: "block", timezoneId: "Asia/Seoul", locale: "ko-KR",
    storageState: { cookies: [], origins: member ? [{ origin, localStorage: [
      { name: "focus-web-auth", value: JSON.stringify({ state, version: 0 }) },
      { name: "focus-settings-guide-prompted-v1:" + user.id, value: "1" },
    ] }] : [] },
  });
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/graphql" && req.method() === "POST") {
      const { query, variables } = req.postDataJSON();
      const name = /^\s*query\s+(\w+)/.exec(query)?.[1];
      const rule = rules.find(r => r.operationName === name &&
        (r === fixtures.pending) === /pendingOnly:\s*true/.test(query) &&
        Object.entries(r.variables ?? {}).every(([key, value]) => variables?.[key] === value));
      return rule ? route.fulfill({ json: rule.json }) : route.abort();
    }
    return req.method() === "GET" ? route.continue() : route.abort();
  });
  return context;
}

async function play(page, s, locator) {
  if (s.kind === "form") await locator.fill(s.value);
  else if (s.kind === "disabled") {
    assert.ok(await locator.isDisabled());
    await locator.evaluate(el => el.click());
  } else await locator.click();
  await page.locator(s.marker).first().waitFor({state:"visible"});
  if (s.id.startsWith("close-") && s.kind === "modal") await page.locator(sheet).waitFor({state:"hidden"});
  assert.equal(new URL(page.url()).hash.slice(1), s.to);
}

/** 새 문서에서 각 시퀀스를 시작한다. 관측자는 실제 입력 직전과 독립적인 결과 검증 이후에만 접근한다. */
export async function run(visit) {
  const work = await mkdtemp(join(tmpdir(), "daylo-truth-"));
  let server, browser;
  try {
    server = await localServer(work);
    await server.listen();
    const origin = new URL(server.resolvedUrls.local[0]).origin;
    assert.equal(new URL(origin).hostname, "127.0.0.1");
    browser = await chromium.launch();
    const guest = await contextFor(browser, origin, false);
    const login = await guest.newPage();
    await login.goto(origin + "/#/login");
    await login.locator(".daylo-login-note").waitFor({ timeout: 10000 });
    await visit.route?.(login, "/login");
    await guest.close();
    const member = await contextFor(browser, origin, true);
    const page = await member.newPage();
    page.setDefaultTimeout(5000);
    await page.clock.setFixedTime(clock);
    for (const flow of flows) {
      let current = cases.find(c => c.id === flow.steps.find(s => !s.setup).id);
      try {
        await page.goto("about:blank");
        await page.goto(origin + "/#" + flow.path);
        await page.locator(flow.ready).first().waitFor();
        for (const s of flow.steps) {
          if (!s.setup) current = cases.find(c => c.id === s.id);
          const locator = page.locator(s.selector);
          await locator.waitFor();
          const execute = () => play(page, s, locator);
          if (s.setup) await execute();
          else {
            assert.equal(new URL(page.url()).hash.slice(1), current.from);
            await visit(page, { ...current, locator }, execute);
          }
        }
      } catch (error) {
        if (!visit.failed) throw error;
        await visit.failed(current, error);
      }
    }
  } finally {
    await browser?.close();
    await server?.close();
    await rm(work, { recursive: true, force: true });
  }
}
