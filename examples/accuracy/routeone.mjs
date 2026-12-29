import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { likedRouteDetails, populatedReadMocks } from "../masil-data-fixtures.mjs";
import { mapQueries, mapReadMocks, masilMapPlugin } from "../masil-map-fixtures.mjs";

const home = "/home?area=gangwon&region=all";
const map = "/home/map?area=gangwon&region=all";
const language = "/home/language?area=gangwon&region=all";
const profile = 'main button:has(> span.sr-only):has(> span.min-w-0)';
const gate = 'h1:text-is("로그인이 필요해요")';
const report = "/me/photo-reports";
const reportFile = "features/photo-report/pages/PhotoReportManagementPage";
const header = "components/settings/SettingsPageHeader";
const notes = "/me/notifications";
const noticeFile = "pages/NotificationSettingsPage";
const dropdown = "components/inputs/DropdownSelect";
const card = "features/shared-route/components/SharedRouteCard";
const liked = "/liked-routes";
const app = "/me";
const shared = "/shared-route";
const trips = "/my-route";
const region = "/me/service-area";
const dialog = "dialog[open]";
const help = "components/help/HelpDialog";
const back = 'header button[aria-label="마이로 돌아가기"]';
const row = title => 'main button:has-text("' + title + '")';
const title = name => 'h1:text-is("' + name + '")';
const tabs = [
  [home, "홈", 'main a[href^="/home/language"]'],
  [trips, "내 여행", 'button[aria-label="내 여행 사용법"]'],
  [shared, "둘러보기", 'article:has-text("바다산책")'],
  [app, "마이", profile],
  [map, "지도", '.naver-map-root canvas[data-storyboard-simulation="map gps"]'],
];
const link = path => '.masil-tabs a[href="' + path + '"]';
const ready = path => tabs.find(([target]) => target === path)[2];

// 원본 JSX의 태그 시작 줄과 콜백의 기대 결과를 고정한다. 브라우저에서는 사용자에게 보이는 요소만 선택한다.
export const cases = [];
function add(id, kind, from, target, file, line, to, expected, options = {}) {
  const { role = "USER", setup = [], group = "dev", action = "click", ...rest } = options;
  const pre = [role, options.empty ? "empty" : "populated", options.before, ...setup].filter(Boolean).join(" → ");
  cases.push(Object.freeze({ id: "routeone-" + id, kind, group, from, target, file: "apps/web/src/" + file + ".tsx",
    line, to, expected, action, role, pre, setup, ...rest }));
}

for (const [from, name, before] of tabs) {
  for (const [to, label, expected] of tabs) {
    if (to === from || to === map && from !== home || from === map && to !== home) continue;
    add(name + "-" + label, "tab", from, link(to), "layouts/BottomTabLayout", 94, to, expected,
      { before, group: from === trips ? "holdout" : "dev" });
  }
}
for (const [path, label] of [[app, "마이"], [trips, "내여행"], [liked, "좋아요"]]) {
  const from = path === liked ? shared : home;
  add("gate-" + label, "guest", from, path === liked ? 'a[href="/liked-routes"]' : link(path),
    path === liked ? "router/AppRouter" : "layouts/BottomTabLayout", path === liked ? 636 : 94,
    path, gate, { role: "guest", before: ready(from), group: path === liked ? "holdout" : "dev" });
  add("login-" + label, "guest", path, 'section:has(> div > ' + gate + ') button', "components/auth/LoginRequiredCard", 30,
    "/login", 'input[autocomplete="username"]', { role: "guest", before: gate, group: path === liked ? "holdout" : "dev" });
}

for (const [path, name, backFile = header, backLine = 21] of [
  ["/me/account", "계정 정보"], ["/me/routes", "여행 기록"], [liked + "?from=me", "좋아요한 여행"],
  [region, "기본 지역", "pages/ServiceAreaSettingsPage", 29], ["/me/language", "언어"],
  [notes, "알림 설정", noticeFile, 516], ["/me/blocked-users", "차단한 사용자"],
  ["/me/app-info", "앱 정보"], ["/me/feedback", "문의 및 의견 보내기"], [report, "콘텐츠 관리", reportFile, 263],
]) {
  const account = name === "계정 정보";
  const options = { role: path === report ? "OWNER" : "USER",
    group: ["앱 정보", "차단한 사용자"].includes(name) ? "holdout" : "dev" };
  add("menu-" + name, path === report ? "role" : "navigation", app, account ? profile : row(name),
    account ? "components/account/AccountSummaryCard" : "pages/MyInfoPage", account ? 40 : 44,
    path, title(name), { ...options, before: profile });
  add("back-" + name, "back", path, back, backFile, backLine, app, profile, {
    ...options, before: path === notes ? 'button[role="switch"]' : title(name),
  });
}

add("liked", "navigation", shared, 'a[href="/liked-routes"]', "router/AppRouter", 636, liked,
  'article:has-text("영금정")', { before: ready(shared) });
add("liked-back", "back", liked, 'header button[aria-label="둘러보기로 돌아가기"]', header, 21, shared,
  ready(shared), { before: 'article:has-text("영금정")' });
add("liked-empty", "empty", liked, 'header button[aria-label="둘러보기로 돌아가기"]', header, 21, shared,
  ready(shared), { empty: true, before: 'p:text-is("아직 좋아요한 여행이 없어요")', group: "holdout" });
add("history-back", "back", "/me/routes?from=my-route", 'header button[aria-label="내 여행으로 돌아가기"]', header, 21, trips,
  ready(trips), { before: "article.history-album-entry" });
add("home-language", "navigation", home, ready(home), "pages/HomeRecommendationPage", 228, language,
  'button[aria-pressed="true"]:has-text("한국어")');
add("language-back", "back", language, "header button[aria-label]", header, 21, home, ready(home));
add("inbox-close", "back", "/notifications", '[role="dialog"] header button', "pages/NotificationCenterPage", 412,
  "/home", ready(home), { before: 'button[id^="notification-route-review:"]' });

for (const [author, name] of [["바다산책", "강릉 여행"], ["파도수첩", "속초 여행"]]) {
  add("liked-" + name, "detail", liked, 'article:has-text("' + author + '") h2 button:has-text("' + name + '")',
    card, 99, liked, '.shared-route-identity:has-text("' + author + '")', { group: author === "파도수첩" ? "holdout" : "dev" });
}
for (const [path, label] of [[shared, "여행 둘러보기"], [trips, "내 여행 사용법"], [map, "지도 사용법"]]) {
  const button = 'button[aria-label="' + label + '"]';
  const options = { before: ready(path), group: path === map ? "holdout" : "dev" };
  add("open-" + label, "modal", path, button, "components/help/HelpButton", 26, path,
    dialog + ' h2:text-is("' + label + '")', options);
  for (const [part, line] of [["header", 115], ["footer", 133]]) {
    add("close-" + part + label, "modal", path, dialog + " " + part + " button", help, line, path,
      button, { ...options, setup: [button], hidden: dialog });
  }
}

const areaList = 'h2 > button[aria-expanded]:has-text("강릉 장소")';
for (const expanded of [true, false]) {
  add("map-list-" + expanded, "sheet", map, areaList, "features/home/components/HomePlaceList", 104,
    map, areaList + '[aria-expanded="' + expanded + '"]', { before: ready(map), setup: expanded ? [] : [areaList] });
}

add("member-blocked", "role", report, back, reportFile, 263, app, profile,
  { before: 'text="운영자 계정에서만 볼 수 있는 화면이에요."' });
const currentTab = row("공개 검토") + '[aria-pressed="true"]';
add("moderation-stay", "same-tab", report, currentTab, reportFile, 285, report, currentTab,
  { role: "OWNER", before: currentTab, change: false, group: "holdout" });
for (const [name, line, previous] of [["사진 신고", 297], ["루트 신고", 309], ["공개 검토", 285, "사진 신고"]]) {
  add("moderation-" + name, "role", report, row(name), reportFile, line, report, row(name) + '[aria-pressed="true"]',
    { role: "OWNER", setup: previous ? [row(previous)] : [], group: name === "루트 신고" ? "holdout" : "dev" });
}
const dark = 'button[role="switch"]:has-text("다크 모드")';
const list = 'button[aria-expanded]';
const festival = 'button[aria-controls="festival-region-settings"]:not([aria-label])';
const info = 'button[aria-expanded][aria-label]:not([aria-controls="festival-region-settings"])';
for (const [id, path, selector, file, line, attr] of [
  ["theme", app, dark, "pages/MyInfoPage", 44, "checked"], ["area", region, list, dropdown, 92, "expanded"],
  ["festival", notes, festival, noticeFile, 218, "expanded"], ["info", notes, info, noticeFile, 241, "expanded"],
]) {
  for (const on of [true, false]) {
    add(id + "-" + on, "toggle", path, selector, file, line, path, selector + '[aria-' + attr + '="' + on + '"]',
      { setup: on ? [] : [selector], group: id === "info" ? "holdout" : "dev" });
  }
}
add("area-same", "select", region, 'button[aria-pressed="true"]', dropdown, 141, region, list + '[aria-expanded="false"]',
  { setup: [list] });
add("festival-cancel", "toggle", notes, '#festival-region-settings button:text-is("취소")', noticeFile, 598, notes,
  festival + '[aria-expanded="false"]', { setup: [festival] });
const selected = '#festival-region-settings [role="group"] button:has-text("강릉")';
add("festival-region", "select", notes, selected, "features/notifications/components/FestivalRegionPicker", 50,
  notes, selected + '[aria-pressed="false"]', { setup: [festival], before: festival + ':has-text("2곳 알림 중")' });
add("pending", "disabled", notes, festival, noticeFile, 218, notes, festival + ':disabled[aria-expanded="false"]',
  { setup: ['button[role="switch"]:has-text("일정 시작 알림")'], action: "disabled-click", change: false });
for (const [key, line] of [["username", 116], ["nickname", 146]]) {
  const input = 'input[autocomplete="' + key + '"]';
  add("edit-" + key, "form", "/login", input, "pages/LoginPage", line, "/login", input + '[value="sample"]',
    { role: "guest", action: "fill", group: key === "nickname" ? "holdout" : "dev" });
}

const when = "2026-12-27T03:00:00.000Z";
// 브라우저의 같은 출처 요청만 통과시키며 조회 응답은 전부 로컬 고정 데이터에서 생성한다.
async function mock(context, origin, spec) {
  await context.routeWebSocket("**/*", socket => socket.close());
  const fixture = populatedReadMocks();
  const sharedRouteConnection = fixture.LikedSharedRouteConnection.likedRouteConnection;
  if (spec.empty) fixture.LikedSharedRouteConnection = { likedRouteConnection: { ...sharedRouteConnection, nodes: [] } };
  const homeTourCourses = { courses: [], totalCount: 0, hasNextPage: false };
  const data = {
    ...fixture, ...mapQueries, SharedRouteConnection: { sharedRouteConnection },
    Me: { me: spec.role === "guest" ? null : { id: "test", accountId: "test", displayName: "테스트",
      email: null, avatarUrl: null, authProviders: [], locale: "ko", role: spec.role, createdAt: when, updatedAt: when } },
    MyRoutes: { myRoutes: [] }, TourCategoryLocalizations: { tourCategoryLocalizations: [] },
    PendingPhotoReports: { pendingPhotoReports: [] }, PendingSharedRouteReports: { pendingSharedRouteReports: [] },
    HomeTourCourses: { homeTourCourses }, HomeTourCoursesByDistricts: { homeTourCourses },
  };
  await context.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/graphql" && req.method() === "POST") {
      const { query, variables, operationName } = req.postDataJSON();
      const op = operationName ?? query?.match(/(?:query|mutation)\s+(\w+)/)?.[1];
      // 저장 대기 중 다시 누르는 사례에만 응답을 보류한다. 컨텍스트를 닫으면 요청도 폐기된다.
      if (op === "UpdateNotificationSettings" && spec.change === false) return;
      const value = op === "SharedRouteById" ? { route: likedRouteDetails().find(r => r.id === variables.id) } : data[op];
      if (value) return route.fulfill({ json: { data: value } });
    }
    if (url.pathname.startsWith("/tour-api/")) {
      const entry = mapReadMocks("test").find(rule => {
        const test = new URL(rule.url, origin);
        return test.pathname === url.pathname && [...test.searchParams].every(([key, val]) => url.searchParams.get(key) === val);
      });
      if (entry) return route.fulfill({ json: entry.json });
    }
    if (req.method() !== "GET" || /^\/(?:graphql|tour-api|map-direction)\b/.test(url.pathname)) return route.abort();
    return route.continue();
  });
}

// 시나리오마다 세션과 브라우저 저장소를 비운다. 실제 UI의 URL과 DOM 사후 조건을 함께 확인한다.
export async function run(visit) {
  const root = resolve("../routeone"), web = join(root, "apps/web");
  const require = createRequire(join(web, "package.json"));
  const { createServer } = await import(pathToFileURL(require.resolve("vite")));
  const work = await mkdtemp(join(tmpdir(), "routeone-check-"));
  let server, browser;
  try {
    server = await createServer({
      root: web, configFile: join(web, "vite.config.ts"), configLoader: "runner", cacheDir: join(work, ".vite"),
      envDir: false, envPrefix: "STORYBOARD_TEST_", logLevel: "error",
      define: { "import.meta.env.VITE_VISITKOREA_SERVICE_KEY": JSON.stringify("test") },
      server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
      plugins: [masilMapPlugin(web), { name: "local-only", configResolved(config) { config.server.proxy = undefined; } }, storyboard(root)],
    });
    await server.listen();
    const origin = new URL(server.resolvedUrls.local[0]).origin;
    assert.equal(new URL(origin).hostname, "127.0.0.1");
    browser = await chromium.launch();
    for (const spec of cases) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "ko-KR", timezoneId: "Asia/Seoul",
        serviceWorkers: "block", reducedMotion: "reduce", colorScheme: "light" });
      try {
        await mock(context, origin, spec);
        if (spec.role !== "guest") await context.addInitScript(() => localStorage.setItem("routeone.authToken", "mock"));
        const page = await context.newPage();
        await page.clock.setFixedTime(new Date(when));
        page.setDefaultTimeout(6000);
        await page.goto(origin + spec.from, { timeout: 30000 });
        const visible = css => page.locator(css).first().waitFor({ state: "visible" });
        if (spec.before) await visible(spec.before);
        for (const css of spec.setup) await page.locator(css).click();
        const locator = page.locator(spec.target);
        await locator.waitFor({ state: "visible" });
        if (spec.action === "disabled-click") await visible(spec.target + ":disabled");
        await locator.scrollIntoViewIfNeeded();
        assert.equal(page.url(), origin + spec.from);
        await visit(page, { ...spec, locator }, async () => {
          if (spec.action === "fill") await locator.fill("sample");
          else if (spec.action === "disabled-click") {
            assert.ok(await locator.isDisabled());
            const { x, y, width, height } = await locator.boundingBox();
            await page.mouse.click(x + width / 2, y + height / 2);
          } else await locator.click();
          await visible(spec.expected);
          if (spec.hidden) await page.locator(spec.hidden).waitFor({ state: "hidden" });
          assert.equal(page.url(), origin + spec.to);
        });
      } catch (error) {
        if (!visit.failed) throw new Error(spec.id, { cause: error });
        await visit.failed(spec, error);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser?.close();
    await server?.close();
    await rm(work, { recursive: true, force: true });
  }
}
