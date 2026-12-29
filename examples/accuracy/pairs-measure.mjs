// 실행 예시 node examples/accuracy/pairs-measure.mjs current daylo check
// full 모드는 뒤에 220000 full --resume을 붙인다. check-1부터 구간별 누적 결과를 독립 채점한다.
// 220000 fast --goal은 자동 목표 탐색, --observe는 원본 브라우저의 별도 채점 근거만 생성한다.
// --control과 --hybrid는 모두 테스트·사용자 기록 힌트와 AI를 끄고 동일 빌드의 목표 탐색만 비교한다.
// APP_STORYBOARD_PAIR_APPS 아래 각 앱의 고정 커밋과 설치된 의존성이 필요하다. 정답표는 읽지 않는다.
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile, mkdir, readdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { print } from "graphql";
import { likedRouteDetails, populatedReadMocks } from "../masil-data-fixtures.mjs";
import { mapQueries, mapReadMocks, masilMapPlugin } from "../masil-map-fixtures.mjs";
import { dayloFixtures, dayloReadRules, user } from "../daylo-data-fixtures.mjs";
const [phase, profile, tag = phase, timeout = "220000", mode = "fast", flag, ...extra] = process.argv.slice(2);
const resumeFlag = flag === "--resume";
const observe = ["--observe", "--observe-extra", "--observe-close", "--observe-home"].includes(flag);
const hybrid = flag === "--hybrid";
const compare = hybrid || flag === "--control";
const goal = flag === "--goal" || compare;
assert(!flag || (resumeFlag && mode === "full") || ((observe || goal) && mode === "fast" && phase !== "balanced"));
assert(!extra.length && (mode === "fast" || (mode === "full" && phase !== "balanced")));
assert(/^[a-z0-9-]+$/.test(phase) && /^[a-z0-9-]+$/.test(tag));
assert(["USER", "OWNER", "guest", "empty", "daylo"].includes(profile));
assert.equal(Number(timeout), 220000);
const day = profile === "daylo";
const root = resolve(".app-storyboard/accuracy/explorer");
const engine = phase === "current" ? resolve("packages") : join(root, phase, "packages");
const projectPath = resolve(
  process.env.APP_STORYBOARD_PAIR_APPS ?? join(root, "../react-general/snap"),
  day ? "focus-hybrid" : "routeone",
);
const web = join(projectPath, day ? "apps/web-ui" : "apps/web");
const load = (file) => import(pathToFileURL(file));
const { storyboard } = await load(join(engine, "vite-plugin/dist/index.js"));
const { resolveCaptureOptions } = await load(join(engine, "cli/dist/config.js"));
const { captureExplorer, readExplorerCheckpoint } = await load(join(engine, "cli/dist/explorer-checkpoint.js"));
const { networkSettingsSchema } = await load(join(engine, "core/dist/result.js"));
const revision = execFileSync("git", ["-C", projectPath, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
assert.equal(revision, day ? "a546a46951674c5590ebe253ad51ae57570d7514" : "04ecbf2babe5e36856e31c47908ee59703a293fa");
assert.equal(execFileSync("git", ["-C", projectPath, "status", "--porcelain"], { encoding: "utf8" }), "");
const output = join(root, "pairs", tag, profile);
await mkdir(join(root, "pairs", tag), { recursive: true });
await mkdir(output);
const work = await mkdtemp(join(tmpdir(), "measure-pairs-"));
process.env.APP_STORYBOARD_SESSION_DIR = join(work, "sessions");
process.env.APP_STORYBOARD_CODEX = "app-storyboard-disabled";
process.env.APP_STORYBOARD_MAX_AI_CALLS = "0";
const token = randomUUID();
let server;
const hash = (value) => createHash("sha256").update(value).digest("hex");
async function digest() {
  const h = createHash("sha256");
  for (const p of ["core", "cli", "vite-plugin"]) {
    const dir = join(engine, p, "dist");
    for (const file of (await readdir(dir)).filter((f) => f.endsWith(".js")).sort())
      h.update(p + file).update(await readFile(join(dir, file)));
  }
  return h.digest("hex");
}
async function localWeb(projectPath, web, work) {
  const fromWeb = createRequire(join(web, "package.json"));
  const { createServer } = await import(pathToFileURL(fromWeb.resolve("vite")));
  return createServer({
    root: web,
    configFile: join(web, "vite.config.ts"),
    configLoader: "runner",
    cacheDir: join(work, "node_modules/.vite"),
    envDir: false,
    envPrefix: "STORYBOARD_TEST_",
    // 한 번 수집한 JSX와 이후 재생 화면의 원본을 유지한다.
    server: { host: "127.0.0.1", hmr: false, watch: null, port: 0 },
    plugins: [
      !observe && storyboard(projectPath, { runtime: hybrid }),
      {
        name: "storyboard-daylo-readonly",
        enforce: "pre",
        configResolved(config) {
          config.server.proxy = undefined;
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
      },
    ],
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
  await writeFile(file, JSON.stringify({ cookies: [], origins: [{ origin, localStorage }] }), {
    mode: 0o600,
    flag: "wx",
  });
  return file;
}

/** 같은 읽기 쿼리 문서에 역할과 목록 상태에 맞는 모의 결과만 제공한다. */
async function routeServer(role, empty) {
  const require = createRequire(join(web, "package.json"));
  const { createServer } = await load(require.resolve("vite"));
  const api = createRequire(join(projectPath, "apps/api/package.json"));
  const { register } = await load(api.resolve("tsx/esm/api"));
  const unregister = register();
  const generated = await load(join(web, "src/generated/graphql.ts")).finally(unregister);
  const when = "2026-12-27T03:00:00.000Z";
  function network(role, empty) {
    const fixture = populatedReadMocks();
    const sharedRouteConnection = fixture.LikedSharedRouteConnection.likedRouteConnection;
    if (empty) fixture.LikedSharedRouteConnection = { likedRouteConnection: { ...sharedRouteConnection, nodes: [] } };
    const homeTourCourses = { courses: [], totalCount: 0, hasNextPage: false };
    const data = {
      ...fixture,
      ...mapQueries,
      SharedRouteConnection: { sharedRouteConnection },
      Me: {
        me:
          role === "guest"
            ? null
            : {
                id: "test",
                accountId: "test",
                displayName: "테스트",
                email: null,
                avatarUrl: null,
                authProviders: [],
                locale: "ko",
                role,
                createdAt: when,
                updatedAt: when,
              },
      },
      MyRoutes: { myRoutes: [] },
      TourCategoryLocalizations: { tourCategoryLocalizations: [] },
      PendingPhotoReports: { pendingPhotoReports: [] },
      PendingSharedRouteReports: { pendingSharedRouteReports: [] },
      HomeTourCourses: { homeTourCourses },
      HomeTourCoursesByDistricts: { homeTourCourses },
    };
    const rule = (operationName, data, variables) => ({
      url: "/graphql",
      operationName,
      document: print(generated[operationName + "Document"]),
      json: { data },
      variables,
    });
    return {
      mocks: mapReadMocks("test"),
      graphqlMocks: [
        ...Object.entries(data).map(([name, value]) => rule(name, value)),
        ...likedRouteDetails().map((route) => rule("SharedRouteById", { route }, { id: route.id })),
      ],
    };
  }

  server = await createServer({
    root: web,
    configFile: join(web, "vite.config.ts"),
    configLoader: "runner",
    cacheDir: join(work, "node_modules/.vite"),
    envDir: false,
    envPrefix: "STORYBOARD_TEST_",
    logLevel: "error",
    define: { "import.meta.env.VITE_VISITKOREA_SERVICE_KEY": JSON.stringify("test") },
    server: { host: "127.0.0.1", hmr: false, watch: null },
    plugins: [
      masilMapPlugin(web),
      {
        name: "local-only",
        configResolved(config) {
          config.server.proxy = undefined;
        },
        configureServer(s) {
          s.middlewares.use((r, res, next) =>
            ["GET", "HEAD"].includes(r.method) && !/^\/(api|graphql|tour-api|auth)(\/|\?|$)/.test(r.url)
              ? next()
              : res.writeHead(403).end(),
          );
        },
      },
      !observe && storyboard(projectPath, { runtime: hybrid }),
    ],
  });
  return network(role, empty);
}
try {
  const settings = {
    viewport: "mobile",
    maxDurationMs: Number(timeout),
    maxNodes: 75,
    maxStatesPerScreen: 24,
    maxStateDepth: 2,
    maxDataDepth: 3,
    readiness: { maxWaitMs: 7000, stableForMs: 480 },
    isolatedExploration: true,
    ...(goal ? { goalDirected: true } : {}),
    ...(compare ? { hybrid, detectE2E: false } : {}),
    ...(phase !== "balanced" ? { explorationMode: mode } : {}),
  };
  const role = profile === "empty" ? "USER" : profile;
  const fixedDay = day
    ? "2026-12-27"
    : compare || (observe && process.env.APP_STORYBOARD_PAIR_FIXED_ROUTEONE === "1")
      ? "2026-12-28"
      : undefined;
  const clock = fixedDay ? new Date(fixedDay + "T12:00:00+09:00") : undefined;
  const fixtures = day ? dayloFixtures(clock) : null;
  if (clock && !observe) {
    // 새 비교군과 실험군의 첫 페이지부터 같은 날짜를 유지한다.
    const { chromium } = await import("playwright");
    const launch = chromium.launch.bind(chromium);
    chromium.launch = async (...args) => {
      const browser = await launch(...args);
      const create = browser.newContext.bind(browser);
      browser.newContext = async (...args) => {
        const context = await create(...args);
        const open = context.newPage.bind(context);
        context.newPage = async (...args) => {
          const page = await open(...args);
          await page.clock.setFixedTime(clock);
          return page;
        };
        return context;
      };
      return browser;
    };
  }
  if (day) {
    server = await localWeb(projectPath, web, work);
    settings.network = { graphqlMocks: fixtures.graphqlMocks };
  } else {
    settings.network = await routeServer(role, profile === "empty");
    settings.privacy = { mask: ["main button:has(> span.sr-only) > span.min-w-0", "section:has(> dl) dl dd"] };
  }
  await server.listen();
  const origin = new URL(server.resolvedUrls.local[0]).origin;
  assert.equal(new URL(origin).hostname, "127.0.0.1");
  if (day) settings.storageState = await sessionFile(work, origin, token);
  else if (role !== "guest") {
    settings.storageState = join(work, "storage.json");
    settings.sessionRole = role;
    await writeFile(
      settings.storageState,
      JSON.stringify({
        cookies: [],
        origins: [{ origin, localStorage: [{ name: "routeone.authToken", value: token }] }],
      }),
      { mode: 0o600 },
    );
  }
  const options = resolveCaptureOptions(
    {},
    process.cwd(),
    { projectPath, settings, outputDirectory: join(output, "runs"), configDirectory: work },
    origin,
    web,
  );
  if (day) {
    const dated = networkSettingsSchema.parse({ graphqlMocks: fixtures.dateMocks }).graphqlMocks;
    options.network = networkSettingsSchema.parse({
      ...options.network,
      graphqlMocks: dayloReadRules(options.network.graphqlMocks, dated, fixtures.pending),
    });
  }
  assert(options.isolatedExploration);
  assert.equal(options.scenarios.length, 0);
  assert.deepEqual(
    options.startUrls.map((url) => url.href),
    [origin + "/"],
  );
  assert(
    !options.network.allowReads.length &&
      !options.network.allowGraphqlReads.length &&
      !options.network.imageOrigins.length,
  );
  if (phase !== "balanced") assert.equal(options.explorationMode, mode);
  if (goal) {
    assert.equal(options.goalDirected, true);
    assert(!options.goalAi);
  }
  if (compare) {
    assert.equal(Boolean(options.hybrid), hybrid);
    assert(!options.recordings && !options.detectE2E);
    options.detectE2E = false;
  }
  const info = {
    phase,
    profile,
    revision,
    clock: fixedDay ? "playwright-fixed-time-" + fixedDay : "system",
    node: process.version,
    engine: await digest(),
    mock: hash(JSON.stringify(options.network)),
    viewport: options.viewport,
    limits: options.limits,
    readiness: options.readiness,
    mode: options.explorationMode ?? "balanced",
    ...(goal ? { goalDirected: true } : {}),
    ...(compare ? { hybrid, detectE2E: false } : {}),
    ...(observe ? { independent: true } : {}),
    isolatedExploration: true,
    startUrls: ["/"],
    scenarios: 0,
  };
  await writeFile(join(output, "conditions.json"), JSON.stringify(info, null, 2));

  if (observe) {
    const { observePairs } = await import("./pairs-observe.mjs");
    await observePairs({
      day,
      origin,
      projectPath,
      output,
      network: options.network,
      storageState: settings.storageState,
      clock,
      supplemental:
        flag === "--observe-close" ? "close" : flag === "--observe-home" ? "home" : flag === "--observe-extra",
    });
  }
  // 동일 Vite와 인증 상태에서 CLI --resume의 서명·소스·이미지 검증을 그대로 거친다.
  let previous;
  let limits = { ...options.limits };
  for (let segment = 1; !observe && segment <= (resumeFlag ? 4 : 1); segment++) {
    const resume = previous
      ? await readExplorerCheckpoint(previous.directory, options.outputDirectory, projectPath, options.appDirectory)
      : undefined;
    const { directory } = await captureExplorer(
      { ...options, limits, explore: true, dataProfiles: [] },
      join(work, "config.json"),
      false,
      resume,
    );
    assert.equal(info.engine, await digest());
    const raw = await readFile(join(directory, "result.json"), "utf8");
    assert(!raw.includes(token));
    const run = JSON.parse(raw);
    if (goal) assert(run.goalGraph);
    if (compare) {
      assert.equal(run.goalGraph.ai, "off");
      assert.deepEqual(run.goalGraph.hints, hybrid ? { files: 0, actions: 0, recorded: 0 } : undefined);
      assert(!run.exploration.events.some((row) => row.runtime?.hinted));
    }
    assert.deepEqual(run.limits, limits);
    const { usedNodes, pendingActions, stopReason } = run.exploration;
    const clicks = run.transitions.length;
    console.log(
      profile,
      segment,
      run.screens.length,
      clicks,
      run.captureMetrics.wallMs,
      usedNodes,
      pendingActions,
      stopReason,
    );
    if (!resumeFlag) break;
    // 재개 원본을 이동하지 않고 판정에 필요한 결과와 캡처만 각 구간 디렉터리에 보존한다.
    const stage = join(root, "pairs", tag + "-" + segment, profile);
    const saved = join(stage, "runs", basename(directory));
    await mkdir(join(root, "pairs", tag + "-" + segment), { recursive: true });
    await mkdir(stage);
    await mkdir(saved, { recursive: true });
    await cp(join(directory, "captures"), join(saved, "captures"), { recursive: true });
    await writeFile(join(saved, "result.json"), raw, { flag: "wx" });
    const stalled = previous && previous.usedNodes === usedNodes && previous.clicks === clicks;
    const end = !pendingActions ? "no-pending" : stalled ? "stalled" : segment === 4 ? "segment-limit" : undefined;
    await writeFile(
      join(stage, "conditions.json"),
      JSON.stringify(
        {
          ...info,
          limits,
          segment,
          resumedFrom: previous?.hash,
          end,
        },
        null,
        2,
      ),
      { flag: "wx" },
    );
    if (end) break;
    previous = { directory, usedNodes, clicks, hash: hash(raw) };
    if (usedNodes >= limits.maxNodes || stopReason === "nodes") limits = { ...limits, maxNodes: limits.maxNodes + 75 };
  }
} finally {
  await server?.close();
  await rm(work, { recursive: true, force: true });
}
