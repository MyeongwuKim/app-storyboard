import { frameReady } from "@app-storyboard/core/exploration-stats";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// 원본 AppRouter와 Daylo의 활성 라우트·settingsTitles 기준. 리디렉션과 쿼리별 상태는 경로 수에서 제외한다.
const routes = {
  routeone: ["/home", "/home/map", "/home/language", "/login", "/shared-route", "/liked-routes", "/my-route",
    "/notifications", "/me", ...["language", "routes", "account", "service-area", "notifications", "app-info",
      "feedback", "photo-reports", "blocked-users"].map(key => "/me/" + key)],
  daylo: ["/date-tasks", "/login", "/calendar", "/stats", "/memo", "/thinking-space", "/later", "/settings",
    ...["account", "notifications", "timer", "theme", "privacy", "about"].map(key => "/settings/" + key)],
};

// 출발 주소, 실제 버튼명, 도착 주소를 독립적으로 고정한다. 시나리오 이름이나 직접 진입은 증거가 아니다.
function links(app, date) {
  if (app === "routeone") return [
    ["/liked-routes", "둘러보기로 돌아가기", "/shared-route"],
    ["/liked-routes?from=me", "마이로 돌아가기", "/me"],
  ];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Error("Expected YYYY-MM-DD");
  return [
    ["/memo", "해당 날짜의 할 일 보기", "/date-tasks?date=" + date],
    ["/stats?detail=" + date, "할 일 페이지 열기", "/date-tasks?date=" + date],
    ["/stats?detail=" + date, "이날 쓴 생각 보기", "/memo?date=" + date],
  ];
}

const key = ({ screenId, instanceId, stateId }) => JSON.stringify([screenId, instanceId, stateId]);
function address(frame) {
  const u = new URL(frame.url);
  return u.hash.startsWith("#/") ? u.hash.slice(1) : u.pathname + u.search;
}

/** 같은 실행 안에서 클릭과 도착을 연결하고, 첫 실행에서만 동작을 판정한다. 추가 실행은 경로 확인만 보충한다. */
export function checkScreenLinks(app, date, runs) {
  if (!Object.hasOwn(routes, app) || !runs.length) throw Error("Expected routeone or daylo and capture directories");
  const pages = new Set(), observed = new Set();
  for (const [index, run] of runs.entries()) {
    if (run.projectPath !== runs[0].projectPath) throw Error("Mixed projects");
    const frames = new Map();
    for (const screen of run.screens) for (const instance of screen.instances) for (const frame of instance.states) {
      if (!frameReady(frame)) continue;
      frames.set(key({ screenId: screen.id, instanceId: instance.id, stateId: frame.id }), frame);
      pages.add(address(frame).split("?")[0]);
    }
    if (index !== 0) continue;
    for (const click of run.transitions) {
      if (!["element-click", "scenario-click"].includes(click.trigger)) continue;
      const from = frames.get(key(click.from)), to = frames.get(key(click.to));
      const el = from?.elements?.find(item => item.id === click.elementId);
      if (el?.source && to && new URL(from.url).origin === new URL(to.url).origin) observed.add(JSON.stringify([address(from), el.name, address(to)]));
    }
  }
  const required = links(app, date);
  return { paths: routes[app].length, missingPaths: routes[app].filter(path => !pages.has(path)),
    links: required.length, missingLinks: required.filter(link => !observed.has(JSON.stringify(link))) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , app, date, ...dirs] = process.argv;
  const report = checkScreenLinks(app, date, dirs.map(dir => JSON.parse(readFileSync(dir + "/result.json", "utf8"))));
  console.log(JSON.stringify(report, null, 2));
  if (report.missingPaths.length || report.missingLinks.length) process.exitCode = 1;
}
