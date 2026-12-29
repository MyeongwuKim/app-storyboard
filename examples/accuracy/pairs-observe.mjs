// --observe 전용이다. 분석기의 화면·전환·선택자와 원래 정답표를 읽지 않는다.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { chromium } from "playwright";
import { parse, print } from "graphql";
const hash = (x) => createHash("sha256").update(x).digest("hex");
const today = "2026-12-27",
  home = "/date-tasks?date=" + today;
const calendar = "/calendar?date=" + today;
function cases(day, supplemental) {
  const rows = [];
  function add(id, from, file, line, selector, to, marker, setup = [], extra = {}) {
    rows.push({
      id,
      from,
      file: (day ? "apps/web-ui/src/features/" : "apps/web/src/") + file + ".tsx",
      line,
      selector,
      to,
      marker,
      setup,
      ...extra,
    });
  }
  if (day && supplemental === true) {
    for (const suffix of ["01", "02", "03"]) {
      const from = "/date-tasks?date=2026-12-" + suffix;
      add(
        "manager-on-" + suffix,
        from,
        "daylo/DayloPageChrome",
        18,
        '.daylo-page-menu[aria-label="페이지 관리"]',
        from,
        '.page-manager button[aria-label="닫기"]',
      );
      add(
        "menu-on-" + suffix,
        from,
        "daylo/DayloPopMenu",
        34,
        '.daylo-pop-trigger[aria-label="메뉴 열기"]',
        from,
        '.daylo-pop.is-open nav:not([inert]) button:has-text("설정")',
      );
    }
    return rows;
  }
  if (day) {
    for (let n = 1; n <= 31; n++) {
      const date = "2026-12-" + String(n).padStart(2, "0"),
        target = "/date-tasks?date=" + date;
      const choose = '.day-index-list[aria-busy=false] .day-index-row[aria-label^="12월 ' + n + '일 "]';
      const heading = '.daylo-date-heading:has(time[datetime="' + date + '"])';
      for (const expanded of [false, true]) {
        const setup = expanded ? ['button[aria-label="날짜 목록 펼치기"]'] : [];
        add(
          "select-" + n + "-" + expanded,
          calendar,
          "daylo/DayloCalendarPage",
          96,
          choose,
          target,
          ".daylo-home-wrap:not([inert]) " + heading,
          setup,
          { expanded, date },
        );
      }
      add(
        "reopen-" + n,
        target,
        "daylo/DayloHomeContent",
        411,
        heading,
        "/calendar?date=" + date,
        choose + "[aria-pressed=true]",
        [],
        { date },
      );
    }
    for (const [id, title] of ["책 한 장 읽기", "주간 계획 정리", "저녁 산책"].entries()) {
      add(
        "task-" + id,
        home,
        "daylo/DayloTaskRow",
        78,
        '.daylo-task-detail[aria-label="' + title + ' 메뉴"]',
        home,
        '[role=dialog]:has-text("' + title + '") button:has-text("제목 수정")',
        [],
        { title },
      );
    }
    add(
      "close-manager",
      home,
      "daylo/PageManager",
      109,
      '.page-manager button[aria-label="닫기"]',
      home,
      ".daylo-page-menu",
      [".daylo-page-menu"],
      { absent: ".page-manager" },
    );
    add(
      "suggest",
      home,
      "daylo/PageManager",
      147,
      '.page-manager button:has-text("지금 뭐 하지?")',
      home,
      '.next-panel[aria-label="지금 뭐 하지?"] .next-choices',
      [".daylo-page-menu"],
      { title: "지금 뭐 하지?" },
    );
    const params = "?date=" + today + "&page=day-" + today + "-page";
    for (const [id, title] of ["도서관에서 여행책 빌리기", "산책 코스 찾아보기"].entries()) {
      const from = "/later" + params;
      add(
        "later-" + id,
        from,
        "later/LaterPage",
        37,
        '.later-row:has-text("' + title + '")',
        from,
        'dialog[open].later-sheet h2:text-is("' + title + '")',
        [],
        { title },
      );
    }
    for (const [line, selector, title] of [
      [100, ".replay-open", "Daylo Replay"],
      [123, 'button:text-is("주간 회고")', "주간 회고"],
      [124, 'button:text-is("월간 회고")', "2026.12 월간 회고"],
    ]) {
      const from = "/stats" + params;
      add(
        "stats-" + line,
        from,
        "daylo/ActivityMonth",
        line,
        selector,
        from,
        line === 100 ? "dialog[open].replay" : '.next-panel[aria-label="' + title + '"]',
        [],
        { title },
      );
    }
  } else {
    const button = 'button[aria-label="시·군·구 선택, 강원 전체"]';
    for (const [index, query] of ["", "?area=gangwon&region=all"].entries()) {
      const from = "/home" + query,
        language = "/home/language" + query;
      add(
        "region-" + index,
        from,
        "features/home/recommendations/GangwonRegionPicker",
        82,
        button,
        from,
        "dialog[open] [role=group] button[aria-pressed=false]",
        [],
        { title: "강원 · 어디로 갈까요?" },
      );
      for (const district of "강릉 고성 동해 삼척 속초 양구 양양 영월 원주 인제 정선 철원 춘천 태백 평창 홍천 화천 횡성".split(
        " ",
      )) {
        add(
          "district-" + index + "-" + district,
          from,
          "features/home/recommendations/GangwonRegionPicker",
          115,
          'dialog[open] [role=group] button:text-is("' + district + '")',
          from,
          'dialog[open] footer [aria-live]:text-is("' + district + '")',
          [button],
          { pressed: true, district },
        );
      }
      add(
        "language-" + index,
        from,
        "pages/HomeRecommendationPage",
        228,
        'a[aria-label="언어"]',
        language,
        'h1:text-is("언어")',
      );
      for (const start of [from, language])
        for (const [to, name] of [
          ["/my-route", "내 여행"],
          ["/shared-route", "다른 사람의 여행"],
          ["/me", "마이"],
        ]) {
          add(
            "tab-" + start + to,
            start,
            "layouts/BottomTabLayout",
            94,
            'nav a[href="' + to + '"]',
            to,
            'nav a[aria-current=page][href="' + to + '"]',
            [],
            { title: name },
          );
        }
      add(
        "theme-" + index,
        from,
        "components/inputs/DropdownSelect",
        92,
        'button[aria-label="테마 전체"]',
        from,
        'button[aria-label="테마 전체"][aria-expanded=true]',
      );
    }
    add(
      "history",
      "/my-route",
      "pages/MyRoutePage",
      1478,
      'a[href="/me/routes?from=my-route"]',
      "/me/routes?from=my-route",
      ".history-album-entry",
    );
    for (const path of ["/shared-route", "/liked-routes"]) {
      const filter = 'button[title="필터 옵션"]';
      add(
        "filter" + path,
        path,
        "features/shared-route/components/SharedRouteToolbar",
        39,
        filter,
        path,
        'dialog[open] button[aria-pressed]:has(span:text-is("당일치기"))',
        [],
        { title: "필터 옵션" },
      );
      add(
        "select-filter" + path,
        path,
        "features/shared-route/components/SharedRouteFilterDialog",
        100,
        'dialog[open] button[aria-pressed]:has(span:text-is("당일치기"))',
        path,
        'dialog[open] button[aria-pressed=true]:has(span:text-is("당일치기"))',
        [filter],
        { pressed: true },
      );
      add(
        "duration" + path,
        path,
        "components/inputs/DropdownSelect",
        92,
        'button[aria-label="기간"]',
        path,
        'button[aria-label="기간"][aria-expanded=true]',
      );
    }
    for (const [title, author] of [
      ["강릉 여행", "바다산책"],
      ["속초 여행", "파도수첩"],
    ]) {
      add(
        "shared-" + title,
        "/shared-route",
        "features/shared-route/components/SharedRouteCard",
        99,
        'article:has-text("' + author + '") h2 button:has(span:text-is("' + title + '"))',
        "/shared-route",
        '.shared-route-identity:has-text("' + author + '")',
        [],
        { title, author },
      );
    }
    add(
      "expand-card",
      "/shared-route",
      "features/shared-route/components/SharedRouteCard",
      129,
      'article:has-text("바다산책") button[aria-label="장소와 태그 모두 보기"]',
      "/shared-route",
      'article:has-text("바다산책") button[aria-expanded=true]',
    );
    add(
      "compact",
      "/me/routes?from=my-route",
      "features/my-route/pages/MyRouteHistoryPage",
      392,
      'button[aria-label="사진 축소"]',
      "/me/routes?from=my-route",
      'button[aria-label="사진 축소"][aria-pressed=true]',
      [],
      { pressed: true },
    );
    const history = "/me/routes?from=my-route";
    for (const [title, place] of [
      ["강릉 여행", "경포호"],
      ["속초 여행", "청초호"],
    ]) {
      const card = '.history-album-entry:has-text("' + title + '") ';
      for (const [name, line, part] of [
        ["Cover", 26, "button[data-history-cover=landscape]"],
        ["Album", 59, 'button:has-text("' + title + '")'],
      ]) {
        add(
          "history-" + name + "-" + title,
          history,
          "features/my-route/pages/MyRouteHistory" + name,
          line,
          card + part,
          history,
          'button[aria-label="일차 경로 닫기"]',
          [],
          { place, title },
        );
      }
    }
    const trigger = 'button[aria-label="테마 전체"]';
    const openTheme = rows.filter(
      (r) => r.from === "/home" && (r.id === "region-0" || r.id.startsWith("tab-") || r.id === "theme-0"),
    );
    for (const spec of openTheme)
      rows.push({
        ...spec,
        id: "open-" + spec.id,
        themeOpen: true,
        setup: [trigger],
        ...(spec.id === "theme-0" ? { marker: trigger + "[aria-expanded=false]" } : {}),
      });
  }
  if (!supplemental) return rows;
  assert(!day);
  // 별도 사후 관측이다. 가져오기 확인이나 실제 일정 저장을 누르지 않는다.
  rows.length = 0;
  if (supplemental === "home") {
    const to = "/home?area=gangwon&region=all";
    for (const from of ["/home/language", "/home/language?area=gangwon&region=all"]) {
      add(
        "tab-home" + from,
        from,
        "layouts/BottomTabLayout",
        94,
        'nav a[href="' + to + '"]',
        to,
        'nav a[aria-current=page][href="' + to + '"]',
        [],
        { title: "마실", present: 'h1:text-is("언어")', absent: 'h1:text-is("언어")' },
      );
    }
    return rows;
  }
  if (supplemental === "close") {
    const button = 'button[aria-label="기간"]';
    const option = 'button:has-text("1박 2일")';
    add(
      "close-duration",
      "/shared-route",
      "components/inputs/DropdownSelect",
      92,
      button + "[aria-expanded=true]",
      "/shared-route",
      button + "[aria-expanded=false]",
      [button],
      { present: option, absent: option },
    );
    return rows;
  }
  add(
    "language-open",
    "/home",
    "pages/HomeRecommendationPage",
    228,
    'a[aria-label="언어"]',
    "/home/language",
    'h1:text-is("언어")',
    ['button[aria-label="테마 전체"]'],
    { themeOpen: true },
  );
  const shared = "features/shared-route/components/";
  const expand = 'article:has-text("바다산책") button[aria-label="장소와 태그 모두 보기"]';
  for (const path of ["/shared-route", "/liked-routes"]) {
    add(
      "scope" + path,
      path,
      shared + "SharedRouteImport",
      40,
      'footer button:has-text("이 코스 가져오기")',
      path,
      'dialog[open] button[aria-pressed=true]:has-text("스토리보드 테스트 해변")',
      ['article:has-text("바다산책") h2 button:has-text("강릉 여행")'],
    );
    add(
      "tag" + path,
      path,
      shared + "SharedRouteCard",
      143,
      'article:has-text("바다산책") button:text-is("#당일치기")',
      path,
      'dialog[open] button[aria-pressed=true]:has(span:text-is("당일치기"))',
      [expand],
    );
    add(
      "fold" + path,
      path,
      shared + "SharedRouteCard",
      129,
      'article:has-text("바다산책") button[aria-label="접기"]',
      path,
      expand,
      [expand],
    );
  }
  add(
    "expand-card",
    "/liked-routes",
    shared + "SharedRouteCard",
    129,
    expand,
    "/liked-routes",
    'article:has-text("바다산책") button[aria-expanded=true]',
  );
  return rows;
}
const documentKey = (query) => print(parse(query));
async function protect(context, origin, network) {
  await context.routeWebSocket("**/*", (s) => s.close());
  const rules = network.graphqlMocks.map((r) => ({ ...r, key: documentKey(r.document) }));
  await context.route("**/*", async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.method() === "POST" && url.pathname === "/graphql") {
      try {
        const { query, variables } = req.postDataJSON();
        const key = documentKey(query);
        const rule = rules.find(
          (r) => r.key === key && Object.entries(r.variables ?? {}).every(([k, v]) => variables?.[k] === v),
        );
        if (rule && /^query\b/.test(key)) return route.fulfill({ json: rule.json });
      } catch {}
      return route.abort();
    }
    if (req.method() !== "GET" || /^\/(graphql|api|auth|daily-logs?|tour-api|map-direction)\b/.test(url.pathname))
      return route.abort();
    return route.continue();
  });
}
export async function observePairs({ day, origin, projectPath, output, network, storageState, clock, supplemental }) {
  const plan = cases(day, supplemental);
  const paths = new Map();
  for (const c of plan) {
    if (!paths.has(c.file)) paths.set(c.file, await readFile(join(projectPath, c.file), "utf8"));
    const source = paths.get(c.file),
      line = source.split("\n")[c.line - 1];
    c.column = line.search(/<(button|Link)\b/) + 1;
    assert(c.column > 0, c.id);
    c.fileHash = hash(source);
  }
  const bytes = JSON.stringify(plan, null, 2);
  await writeFile(join(output, "plan.json"), bytes, { flag: "wx" });
  const results = [];
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      serviceWorkers: "block",
      storageState,
      locale: "ko-KR",
      timezoneId: "Asia/Seoul",
    });
    await protect(context, origin, network);
    const page = await context.newPage();
    if (clock) await page.clock.setFixedTime(clock);
    page.setDefaultTimeout(3000);
    const addr = () => {
      const u = new URL(page.url());
      assert.equal(u.origin, origin);
      return day ? u.hash.slice(1) : u.pathname + u.search;
    };
    for (const c of plan) {
      const row = { id: c.id, stage: "load" };
      results.push(row);
      try {
        await page.goto("about:blank");
        await page.goto(origin + (day ? "/#" : "") + c.from, { timeout: 20000 });
        row.stage = "setup";
        for (const step of c.setup) await page.locator(step).click();
        row.stage = "control";
        const el = page.locator(c.selector);
        await el.waitFor({ state: "visible" });
        assert.equal(await el.count(), 1);
        if (c.present) await page.locator(c.present).waitFor({ state: "visible" });
        if (c.expanded != null)
          assert.equal(await page.locator(".daylo-calendar-sheet").getAttribute("data-expanded"), String(c.expanded));
        if (c.pressed) assert.equal(await el.getAttribute("aria-pressed"), "false");
        if (c.themeOpen) await page.locator('button[aria-label="테마 전체"][aria-expanded=true]').waitFor();
        row.from = addr();
        assert.equal(row.from, c.from);
        row.name = await el.evaluate((node) =>
          (node.getAttribute("aria-label") || node.getAttribute("title") || node.textContent)
            .trim()
            .replace(/\s+/g, " "),
        );
        row.stage = "before";
        assert(!(await page.locator(c.marker).first().isVisible()) || !!c.absent);
        row.stage = "click";
        await el.click();
        row.stage = "destination";
        await page.locator(c.marker).first().waitFor({ state: "visible" });
        if (c.absent) await page.locator(c.absent).waitFor({ state: "hidden" });
        if (c.pressed) assert.equal(await el.getAttribute("aria-pressed"), "true");
        if (c.place) await page.getByText(c.place, { exact: true }).first().waitFor();
        row.to = addr();
        assert.equal(row.to, c.to);
        row.stage = "verified";
      } catch (e) {
        row.error = e.name;
      }
    }
  } finally {
    await browser.close();
  }
  await writeFile(join(output, "observed.json"), JSON.stringify({ planHash: hash(bytes), results }, null, 2), {
    flag: "wx",
  });
  console.log(
    results.length,
    results.filter((r) => r.stage !== "verified").map((r) => r.id + ":" + r.stage),
  );
}
