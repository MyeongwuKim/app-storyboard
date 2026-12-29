// 각 격리 세션에서 지정된 조회만 실패시킨다. 앱이 다시 시도하면 수집기의 기존 문서·변수 검증을 거쳐야 한다.
function installFailures(routes) {
  const operations = routes[location.hash];
  if (!operations) return;
  const request = window.fetch.bind(window);
  const failed = new Set(operations);
  window.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (event.isTrusted && button?.textContent.includes("다시 시도")) failed.clear();
  }, true);
  window.fetch = async (url, options) => {
    if (options?.method === "POST" && new URL(url, location.href).href === location.origin + "/graphql") {
      const { query } = JSON.parse(options.body);
      const operation = /^\s*query\s+(\w+)/.exec(query)?.[1];
      if (failed.has(operation)) return Response.json({ errors: [{ message: "Storyboard test read failed" }] });
    }
    return request(url, options);
  };
}

/** 조회 오류의 실제 버튼을 누른 뒤 해당 작업의 모의 조회와 정상 화면을 모두 확인한다. */
export function recoveryChecks({ dateKey }) {
  const details = "/stats?detail=" + dateKey;
  const cases = [
    ["/date-tasks?date=" + dateKey, "DailyLogByDate", ".daylo-current-page .daylo-state", '.daylo-current-page:has-text("책 한 장 읽기")'],
    ["/calendar", "DailyLogsByMonth", ".daylo-error", '.day-index-row[aria-current=date] strong:text-is("1/3")'],
    ["/later", "LaterThoughts", ".daylo-state", '.later-row:has-text("도서관에서 여행책 빌리기")'],
    ["/memo", "ThoughtArchive", ".daylo-archive-empty", '.daylo-archive-preview:has-text("주말에 도서관")'],
    ["/settings/notifications", "NotificationSettings", ".pref-group", '.pref-label:text-is("알림 시간")'],
    [details, "DailyRecap", ".activity-recap", '.daylo-summary:has-text("20분간")'],
    [details, "TodoCarries", '[role=alert]:has-text("이월 내역")', '.activity-date'],
    [details, "DailyLogByDate", '[role=alert]:has-text("할 일을 불러오지")', '.activity-metrics dd:text-is("1/3")'],
  ];
  const routes = {};
  const scenarios = cases.map(([path, operation, parent, ready]) => {
    (routes["#" + path] ??= []).push(operation);
    const selector = parent + ' button:has-text("다시 시도")';
    const name = path + " · " + operation + " 조회 복구";
    return { name, startUrl: "/#" + path, steps: [{ label: name, selector, requiredOperations: [operation],
      expect: { visible: [ready], hidden: [selector], url: "/#" + path } }] };
  });
  const screens = Object.keys(routes).map(route => ({
    path: route.slice(1).split("?")[0], requiredGraphql: ["Me"],
    visible: scenarios.filter(item => item.startUrl === "/" + route).map(({ steps: [step] }) =>
      step.selector + ", " + step.expect.visible[0]),
    progressMetric: route.startsWith("#/date-tasks?") ?
      'body:has(.daylo-current-page .daylo-state button) .daylo-day-progress[aria-valuetext="진행률 미확인"]' : undefined,
    hidden: ['[role=status]:has-text("불러오는 중")'],
  }));
  return { screens, scenarios, startUrls: Object.keys(routes).map(route => "/" + route),
    script: "(" + installFailures.toString() + ")(" + JSON.stringify(routes) + ");" };
}
