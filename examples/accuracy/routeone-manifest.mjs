// 고정 사례의 클릭을 실제 수집 파이프라인에 전달하고 상태 저장과 전환 기록까지 확인한다.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { print } from "graphql";
import { storyboard } from "@app-storyboard/vite-plugin";
import { resolveCaptureOptions } from "../../packages/cli/dist/config.js";
import { checkScreenLinks } from "../check-screen-links.mjs";
import { likedRouteDetails, populatedReadMocks } from "../masil-data-fixtures.mjs";
import { mapQueries, mapReadMocks, masilMapPlugin } from "../masil-map-fixtures.mjs";
import { cases } from "./routeone.mjs";

const projectPath = resolve("../routeone");
const web = join(projectPath, "apps/web");
const folder = resolve(process.argv[2] ?? ".app-storyboard/accuracy/v2");
const focus = process.argv.includes("--notifications");
const ready = focus || process.argv.includes("--ready");
const isolated = ready || process.argv.includes("--isolated");
const direct = process.argv.includes("--direct");
const registry = direct || process.argv.includes("--registry");
const phases = process.argv.slice(3).filter(arg => !["--retry","--registry","--direct","--isolated","--ready","--notifications"].includes(arg));
const suffix = focus ? "-notifications" : ready ? "-ready" : isolated ? "-isolated" : direct ? "-registry" : registry ? "-menu" : process.argv.includes("--retry") ? "-retry" : "";
if (isolated) assert(phases.length === 1 && !registry, "Use one engine per fresh Vite process");
if (!phases.length) phases.push("before", "final");
assert(phases.every(s => ["before", "final"].includes(s)));
const load = file => import(pathToFileURL(file));
const require = createRequire(join(web, "package.json"));
const { createServer } = await load(require.resolve("vite"));
const api = createRequire(join(projectPath, "apps/api/package.json"));
const { register } = await load(api.resolve("tsx/esm/api"));
const unregister = register();
const generated = await load(join(web, "src/generated/graphql.ts")).finally(unregister);
const when = "2026-12-27T03:00:00.000Z";
const truth = JSON.parse(await readFile(join(folder, "routeone-truth.json")));
assert.deepEqual(JSON.parse(JSON.stringify(cases)), truth.cases.map(({ column, ...c }) => c));

// 앱의 생성 문서와 일치하는 읽기에만 같은 합성 응답을 사용한다. 네트워크 전달 권한은 부여하지 않는다.
function network(role, empty) {
  const fixture = populatedReadMocks();
  const sharedRouteConnection = fixture.LikedSharedRouteConnection.likedRouteConnection;
  if (empty) fixture.LikedSharedRouteConnection = { likedRouteConnection: { ...sharedRouteConnection, nodes: [] } };
  const homeTourCourses = { courses: [], totalCount: 0, hasNextPage: false };
  const data = {
    ...fixture, ...mapQueries, SharedRouteConnection: { sharedRouteConnection },
    Me: { me: role === "guest" ? null : { id: "test", accountId: "test", displayName: "테스트",
      email: null, avatarUrl: null, authProviders: [], locale: "ko", role, createdAt: when, updatedAt: when } },
    MyRoutes: { myRoutes: [] }, TourCategoryLocalizations: { tourCategoryLocalizations: [] },
    PendingPhotoReports: { pendingPhotoReports: [] }, PendingSharedRouteReports: { pendingSharedRouteReports: [] },
    HomeTourCourses: { homeTourCourses }, HomeTourCoursesByDistricts: { homeTourCourses },
  };
  const rule = (operationName, data, variables) => ({ url: "/graphql", operationName,
    document: print(generated[operationName + "Document"]), json: { data }, variables });
  return { mocks: mapReadMocks("test"), graphqlMocks: [
    ...Object.entries(data).map(([name, value]) => rule(name, value)),
    ...likedRouteDetails().map(route => rule("SharedRouteById", { route }, { id: route.id })),
  ] };
}

// 준비 동작은 채점 대상과 구분하고 같은 URL에서도 변경 후 조건을 검증한다.
function scenario(c) {
  const steps = c.setup.map((selector, i) => {
    const prior = cases.find(p => p.from === c.from && p.target === selector && !p.setup.length && p.role === c.role);
    return { selector, label: "setup-" + c.id + "-" + i, expect: { visible: [prior?.expected ?? c.target] } };
  });
  steps.push({ selector: c.target, label: c.id, expect: {
    url: c.to, visible: [c.expected], hidden: c.hidden ? [c.hidden] : [],
  } });
  return { startUrl: c.from, name: c.id, steps };
}
const work = await mkdtemp(join(tmpdir(), "routeone-manifest-"));
const outputDirectory = join(folder, "routeone-runs");
const token = randomUUID();
const storageState = join(work, "session.json");
async function capture(phase, origin) {
  const { captureStoryboard } = await load(join(phase === "before" ? join(folder, "original") : resolve("packages/core/dist"), "capture.js"));
  const runs = [], manifests = [];
  const excluded = cases.filter(c => c.action !== "click").map(c => ({ id: c.id, reason: c.action }));
  const sessions = [["USER", false], ["guest", false], ["OWNER", false]];
  if (!registry) sessions.push(["USER", true]);
  for (const [role, empty] of focus ? sessions.slice(0, 1) : sessions) {
    const selected = cases.filter(c => c.action === "click" && c.role === role && !!c.empty === empty &&
      (!focus || c.from === "/me/notifications"));
    const startUrls = [...new Set(selected.map(c => c.from))];
    if (role === "guest") startUrls.push("/login");
    // 공개 화면은 인증 없이도 진입한다. 회원 전용 세션에서 막힌 클릭의 점수에는 쓰지 않는다.
    if (registry && role === "guest") startUrls.push(...new Set(cases.map(c => c.from)
      .filter(path => path.startsWith("/home/"))));
    const settings = { startUrls, viewport: "mobile", maxDurationMs: 86_400_000, maxNodes: 180,
      // 등록 경로 검사는 직접 진입과 실제 마이 메뉴 진입을 한 세션에서 각각 확인한다.
      scenarios: selected.filter(c => !registry || !direct && c.from === "/me" && c.to.startsWith("/me/")).map(scenario),
      network: network(role, empty),
      maxDataDepth: 0, maxStateDepth: 0, readiness: { stableForMs: 180, maxWaitMs: 5000,
        // 초기 셸만으로 준비를 승인하지 않도록 실제 화면과 조회 완료를 함께 요구한다.
        screens: ready ? [
          { path: "/home", requiredGraphql: ["HomeTourCourses"], visible: ['main a[href^="/home/language"]'] },
          { path: "/home/map", requiredGraphql: ["Festivals"], visible: ['.naver-map-root canvas[data-storyboard-simulation="map gps"]'] },
        ] : [],
      },
      ...(role === "guest" ? {} : { storageState, sessionRole: role }),
      privacy: { mask: ['main button:has(> span.sr-only) > span.min-w-0', 'section:has(> dl) dl dd'] },
    };
    const options = resolveCaptureOptions({}, process.cwd(), { projectPath, settings, outputDirectory, configDirectory: work }, origin, web);
    const { directory } = await captureStoryboard({ ...options, explore: false });
    const raw = await readFile(join(directory, "result.json"), "utf8");
    assert(!raw.includes(token));
    const run = JSON.parse(raw);
    manifests.push(run);
    runs.push({ directory, role, empty, ids: registry ? [] : selected.map(c => c.id), steps: run.scenarioChecks });
    console.log(phase, role, empty, directory, run.scenarioChecks);
  }
  const paths = checkScreenLinks("routeone", null, manifests);
  const report = focus ? {phase, runs} : registry ? { phase, runs, paths: paths.paths, missingPaths: paths.missingPaths }
    : { phase, runs, excluded, paths };
  await writeFile(join(folder, "routeone-manifest-" + phase + suffix + ".json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  if (!focus) console.log(phase, registry ? report.missingPaths : paths);
}

let server;
try {
  server = await createServer({
    root: web, configFile: join(web, "vite.config.ts"), configLoader: "runner", cacheDir: join(work, "node_modules/.vite"),
    envDir: false, envPrefix: "STORYBOARD_TEST_", logLevel: "error",
    define: { "import.meta.env.VITE_VISITKOREA_SERVICE_KEY": JSON.stringify("test") },
    server: { host: "127.0.0.1", hmr: false, watch: null },
    plugins: [masilMapPlugin(web), { name: "local-only", configResolved(config) { config.server.proxy = undefined; } }, storyboard(projectPath)],
  });
  await server.listen();
  const origin = new URL(server.resolvedUrls.local[0]).origin;
  assert.equal(new URL(origin).hostname, "127.0.0.1");
  await writeFile(storageState, JSON.stringify({ cookies: [], origins: [{ origin, localStorage: [{ name: "routeone.authToken", value: token }] }] }), { mode: 0o600 });
  for (const phase of phases) await capture(phase, origin);
} finally {
  await server?.close();
  await rm(work, { recursive: true, force: true });
}
