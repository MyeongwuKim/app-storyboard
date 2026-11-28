import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { print, getOperationAST, parse, stripIgnoredCharacters } from "graphql";
import { chromium } from "playwright";
import { storyboard } from "@app-storyboard/vite-plugin";
import { serveStoryboard } from "@app-storyboard/viewer/server";

const exec = promisify(execFile);
const board = fileURLToPath(new URL("../", import.meta.url));
const importFile = (path) => import(pathToFileURL(path));
const accountId = "storyboard-fixture";
const displayName = "스토리보드 테스트 사용자";
const privateStop = "스토리보드 테스트 바다공원";
const publicStop = "스토리보드 테스트 해변";
const homeCourse = "강릉 바다 산책";
const tourKey = "storyboard-fixture";
const accountCard = "main button.group.rounded-3xl";
const loginGate = 'h1:text-is("로그인이 필요해요"),h2:text-is("로그인이 필요해요")';

/** 생성된 조회 문서와 연결할 합성 응답이다. 목록 데이터가 없는 상태도 화면의 안내 문구까지 확인한다. */
function signedInReadMocks() {
  const pageInfo = { hasNextPage: false, endCursor: null };
  const timestamp = "2025-01-01T00:00:00.000Z";
  return {
    NotificationInbox: { unreadNotificationCount: 0, notificationInbox: { items: [], pageInfo } },
    NotificationSettings: { notificationSettings: { festivalEnabled: false, festivalRegionCodes: [], routeStartEnabled: false,
      routeReviewEnabled: false, routeArrivalEnabled: false, createdAt: timestamp, updatedAt: timestamp } },
    BlockedUsers: { blockedUsers: [] },
    LikedSharedRouteConnection: { likedRouteConnection: { nodes: [], pageInfo } },
    MyRouteHistoryConnection: { myRouteHistoryConnection: { nodes: [], pageInfo } },
  };
}

/** 추천 화면의 테스트 코스와 방문지에 필요한 관광공사 읽기만 같은 출처에서 대체한다. */
function homeTourMocks() {
  const courseId = "11111";
  const placeId = "22222";
  const place = { contentid: placeId, contenttypeid: "12", title: "안목 바다 전망대", mapx: "128.95", mapy: "37.77",
    addr1: "강원특별자치도 강릉시", areacode: "32", sigungucode: "1", overview: "강릉 해변의 전망대입니다." };
  const rules = [
    ["detailInfo2", "200", courseId, "25", { subnum: "1", subcontentid: placeId, subname: place.title, subdetailoverview: place.overview }],
    ["detailCommon2", "1", placeId, null, place],
    ["detailCommon2", "1", courseId, null, { contentid: courseId, contenttypeid: "25", title: homeCourse, overview: "바다를 따라 걷는 강릉 코스입니다." }],
    ["detailIntro2", "1", courseId, "25", { contentid: courseId, taketime: "1시간", distance: "3 km", theme: "바다" }],
  ];
  return rules.map(([operation, rows, id, type, item]) => {
    const query = new URLSearchParams({ serviceKey: tourKey, MobileOS: "ETC", MobileApp: "RouteOne", _type: "json", pageNo: "1", numOfRows: rows, contentId: id });
    if (type) query.set("contentTypeId", type);
    return { url: `/tour-api/B551011/KorService2/${operation}?${query}`,
      json: { response: { header: { resultCode: "0000" }, body: { items: { item: [item] }, totalCount: 1 } } } };
  });
}

/** 마실의 기존 Prisma 테스트 대역에 합성 계정과 루트를 넣고, 실제 서버 인증과 GraphQL 스키마를 연결한다. */
async function createTestApi(api, documents, password) {
  process.env.NODE_ENV = "test";
  process.env.AUTH_TOKEN_SECRET = randomBytes(32).toString("hex");
  process.env.ROUTEONE_DEV_HISTORY_SEEDS = "false";

  const requireFromApi = createRequire(join(api, "package.json"));
  const { register } = await importFile(requireFromApi.resolve("tsx/esm/api"));
  const unregister = register();
  try {
    const { memoryDatabase, routeRow, dayRow, owner } = await importFile(join(api, "tests/helpers/routeMemoryDatabase.mjs"));
    const { hashPassword } = await importFile(join(api, "src/lib/auth.ts"));
    const { ApolloServer } = await importFile(requireFromApi.resolve("@apollo/server"));
    const now = new Date();
    const past = new Date(Date.now() - 86_400_000);
    const user = { id: owner.id, accountId, passwordHash: hashPassword(password), displayName, email: null, avatarUrl: null,
      activeSessionId: null, role: "USER", locale: "ko", createdAt: now, updatedAt: now };
    const privateRoute = routeRow({ id: "storyboard-private", tripDays: 1, status: "DRAFT", visibility: "PRIVATE",
      totalStopCount: 1, createdAt: now, updatedAt: now, likeCount: 0, saveCount: 0 });
    const publicRoute = routeRow({ id: "storyboard-public", tripDays: 1, status: "COMPLETED", visibility: "PUBLIC",
      totalStopCount: 1, completedStopCount: 1, createdAt: past, updatedAt: past, startedAt: past, completedAt: past,
      sharedAt: past, likeCount: 0, saveCount: 0, primaryRegionCode: "51150", primaryRegionLabelKey: "32:1", shareTags: ["강원"] });
    const stops = [privateRoute, publicRoute].map((route, index) => ({
      id: route.id + "-stop", routeId: route.id, dayId: route.id + "-day", order: 1, createdAt: now, updatedAt: now,
      visitStatus: index ? "VISITED" : "PENDING", verificationStatus: "NONE",
      place: { provider: "CUSTOM", title: index ? publicStop : privateStop, lat: 37.8, lng: 128.9 },
    }));
    const { prisma, writes } = memoryDatabase({
      routes: [privateRoute, publicRoute],
      days: [privateRoute, publicRoute].map((route) => dayRow(1, null, {
        id: route.id + "-day", routeId: route.id, createdAt: now, updatedAt: now,
      })),
      stops,
    });
    prisma.user = {
      findFirst: async ({ where }) => where.accountId === user.accountId ? { ...user } : null,
      findUnique: async ({ where }) => where.id === user.id ? { ...user } : null,
      update: async ({ where, data }) => {
        assert.equal(where.id, user.id);
        Object.assign(user, data);
        return { ...user };
      },
    };
    prisma.pushDevice = { updateMany: async () => ({ count: 0 }) };
    prisma.authAccount = { findMany: async () => [] };
    // 실제 context를 로드하기 전에 Prisma를 인메모리 대역에 연결한다.
    globalThis.prisma = prisma;
    const { createContext } = await importFile(join(api, "src/context.ts"));
    const { typeDefs, resolvers } = await importFile(join(api, "src/schema.ts"));
    const server = new ApolloServer({ typeDefs, resolvers });
    const permitted = new Map(documents.map(({ query, name }) => [name, stripIgnoredCharacters(query)]));
    const reads = [];
    let bootstrap = true;
    return {
      reads,
      finishSignIn() { bootstrap = false; },
      async respond(body, headers) {
        if (!body || typeof body.query !== "string") return { status: 400, json: {} };
        const operation = getOperationAST(parse(body.query), body.operationName);
        const name = operation?.name?.value;
        if (!name || permitted.get(name) !== stripIgnoredCharacters(body.query) ||
            operation.operation !== "query" && !(bootstrap && name === "LoginWithPassword")) return { status: 403, json: {} };
        try {
          const contextValue = await createContext({ headers });
          const result = await server.executeOperation(body, { contextValue });
          if (result.body.kind !== "single") return { status: 400, json: {} };
          const status = result.http.status ?? 200;
          if (!bootstrap) {
            assert.equal(writes.length, 0);
            reads.push({ name, authenticated: contextValue.user?.id === owner.id, status });
          }
          return { status, json: result.body.singleResult };
        } catch (error) {
          if (error?.extensions?.code === "UNAUTHENTICATED") {
            return { status: 401, json: { errors: [{ message: "Test session expired", extensions: { code: "UNAUTHENTICATED" } }] } };
          }
          throw error;
        }
      },
      async close() {
        user.activeSessionId = null;
        await server.stop();
        unregister();
      },
    };
  } catch (error) {
    unregister();
    throw error;
  }
}

/** 동일한 루프백 Vite 주소에서만 실제 웹 화면과 인메모리 GraphQL 엔드포인트를 제공한다. */
async function startWeb(web, api, work) {
  const requireFromWeb = createRequire(join(web, "package.json"));
  const { createServer } = await importFile(requireFromWeb.resolve("vite"));
  const server = await createServer({
    root: web, configFile: join(web, "vite.config.ts"), configLoader: "runner",
    cacheDir: join(work, "node_modules/.vite"),
    envDir: false, envPrefix: "STORYBOARD_TEST_",
    define: { "import.meta.env.VITE_VISITKOREA_SERVICE_KEY": JSON.stringify(tourKey) },
    server: { host: "127.0.0.1", hmr: false },
    plugins: [storyboard(), { name: "storyboard-isolated-masil-api", configureServer(vite) {
      vite.middlewares.use(async (request, response, next) => {
        const path = new URL(request.url, "http://127.0.0.1").pathname;
        if (path !== "/graphql" && !path.startsWith("/tour-api/") && !path.startsWith("/map-direction/")) return next();
        response.setHeader("Content-Type", "application/json");
        if (path !== "/graphql" || request.method !== "POST") {
          response.writeHead(403).end("{}");
          return;
        }
        try {
          const chunks = [];
          for await (const chunk of request) chunks.push(chunk);
          const { status, json } = await api.respond(JSON.parse(Buffer.concat(chunks).toString()), request.headers);
          response.writeHead(status).end(JSON.stringify(json));
        } catch {
          response.writeHead(500).end('{"errors":[{"message":"Isolated Masil test API request failed"}]}');
        }
      });
    }}],
  });
  await server.listen();
  return server;
}

/** 실제 로그인 폼이 저장한 로컬 세션을 읽는다. 받은 자격 증명과 Playwright 상태는 출력하지 않는다. */
async function signIn(browser, origin, password) {
  const page = await browser.newPage({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });
  try {
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin + "/login");
    await page.getByLabel("아이디", { exact: true }).fill(accountId);
    await page.getByLabel("비밀번호", { exact: true }).fill(password);
    await page.getByRole("button", { name: "계정 만들기 / 로그인" }).click();
    await page.waitForURL((url) => url.pathname !== "/login");
    const state = await page.context().storageState();
    const entries = state.origins.find((item) => item.origin === origin)?.localStorage ?? [];
    assert.ok(entries.some(({ name, value }) => name === "routeone.authToken" && Boolean(value)));
    assert.ok(entries.some(({ name, value }) => name === "routeone.authSessionExpiresAt" && Number(value) > Date.now()));
    assert.ok(entries.some(({ name, value }) => name === "routeone-auth-user" && value.includes(displayName)));
    return state;
  } catch {
    throw new Error("The isolated Masil password login did not finish with a valid web session.");
  } finally {
    await page.context().close();
  }
}

async function main() {
  if (!process.argv[2]) throw new Error("Usage: node examples/masil-auth-preview.mjs <Masil repository path> [--plan <file> [--repair] [--plan-only]] [--no-view] [--mock-profile] [--guest]");
  const path = resolve(process.argv[2]);
  const web = join(path, "apps/web");
  const apiRoot = join(path, "apps/api");
  const options = new Set(process.argv.slice(3));
  const guest = options.has("--guest");
  const planIndex = process.argv.indexOf("--plan", 3);
  if (planIndex >= 0 && (!process.argv[planIndex + 1] || process.argv[planIndex + 1].startsWith("--"))) throw new Error("Set --plan to a discovery plan.");
  const planPath = planIndex >= 0 ? resolve(process.argv[planIndex + 1]) : undefined;
  const work = await mkdtemp(join(tmpdir(), "storyboard-masil-"));
  let browser;
  let vite;
  let api;
  let directory;
  try {
    const requireFromApi = createRequire(join(apiRoot, "package.json"));
    const { register } = await importFile(requireFromApi.resolve("tsx/esm/api"));
    const unregister = register();
    let generated;
    try {
      generated = await importFile(join(web, "src/generated/graphql.ts"));
    } finally {
      unregister();
    }
    const homeReads = new Set(["HomeTourCourses", "HomeTourCoursesByDistricts"]);
    const synth = guest ? {} : signedInReadMocks();
    // 공개 목록 카드에서 선택한 일정도 인메모리 테스트 API로 상세 조회한다.
    const documents = ["LoginWithPassword", "Me", "MyRoutes", "SharedRouteConnection", "SharedRouteById", ...homeReads, ...Object.keys(synth)].map((name) =>
      ({ name, query: print(generated[name + "Document"]) }));
    const password = randomBytes(24).toString("base64url");
    api = await createTestApi(apiRoot, documents, password);
    vite = await startWeb(web, api, work);
    const origin = new URL(vite.resolvedUrls.local[0]).origin;
    let storage;
    if (!guest) {
      browser = await chromium.launch();
      const state = await signIn(browser, origin, password);
      console.log("Masil test login issued a backend-validated session through the normal password form.");
      // Zustand 캐시는 비워 첫 방문처럼 프로필을 다시 조회하게 한다.
      const sessionKeys = new Set(["routeone.authToken", "routeone.authSessionExpiresAt"]);
      const localStorage = state.origins.find((entry) => entry.origin === origin).localStorage.filter(({ name }) => sessionKeys.has(name));
      storage = { cookies: [], origins: [{ origin, localStorage }] };
    }
    api.finishSignIn();
    const token = storage?.origins[0].localStorage.find(({ name }) => name === "routeone.authToken").value;
    const configPath = join(work, "masil.config.json");
    const rule = ({ name, query }) => ({ url: "/graphql", operationName: name, document: query });
    const roots = ["/home", "/my-route", "/shared-route", "/me"];
    const signedInScreens = [
      ["/notifications", "알림함", "NotificationInbox"],
      ["/me/routes", "다녀온 루트", "MyRouteHistoryConnection"],
      ["/me/liked-routes", "좋아요한 공유 루트", "LikedSharedRouteConnection"],
      ["/me/service-area", "기본 지역 설정"],
      ["/me/notifications", "알림 설정", "NotificationSettings"],
      ["/me/app-info", "버전 및 권한"],
      ["/me/feedback", "불편사항 보내기"],
      ["/me/blocked-users", "차단 사용자", "BlockedUsers"],
    ];
    const readOnlyFlows = [
      ["/home", 'main a[href="/home/language"]', "언어 설정 열기", { url: "/home/language", text: ["한국어", "English"] }],
      ["/my-route", 'button[aria-label="내 루트 사용법"]', "내 루트 사용법 열기", { visible: ['dialog[open] h2:text-is("내 루트 사용법")'] }],
      ["/shared-route", 'button[aria-label="공유 루트 사용법"]', "공유 루트 사용법 열기", { visible: ['dialog[open] h2:text-is("공유 루트 사용법")'] }],
      ["/me", 'main button:has-text("기본 지역 설정")', "기본 지역 설정 열기", { url: "/me/service-area", visible: ['h1:text-is("기본 지역 설정")'] }],
    ];
    const settings = {
      viewport: "mobile",
      startUrls: guest ? ["/home", "/login"] : planPath ? undefined : ["/my-route", "/me"],
      maxNodes: planPath ? undefined : 24,
      maxDurationMs: planPath && !guest ? 210_000 : undefined,
      network: {
        mocks: homeTourMocks(),
        allowReads: [{ url: "/service-region-boundary.json" }],
        allowGraphqlReads: documents.filter(({ name }) => name !== "LoginWithPassword" && !homeReads.has(name) && !(name in synth)).map(rule),
        graphqlMocks: documents.filter(({ name }) => homeReads.has(name) || name in synth).map((document) => ({ ...rule(document),
          json: { data: synth[document.name] ?? { homeTourCourses: { courses: [{ id: "11111", title: homeCourse, image: "" }], totalCount: 1 } } } })),
      },
      privacy: { mask: [accountCard + " > span.min-w-0 > span:nth-child(2)"] },
      readiness: { maxWaitMs: 5000, screens: [
        { path: "/home", content: "h1", visible: [`h3:text-is("${homeCourse}")`], requiredGraphql: ["HomeTourCourses"] },
        { path: "/home/map", visible: ['.naver-map-root :is(canvas,img[src])', 'button[aria-label="현재 위치로 이동"]:enabled'],
          hidden: ['text=/Failed to fetch|지도를 표시할 수 없어요|지도를 불러오지 못했어요/'] },
        { path: "/home/language", visible: ['h1:text-is("언어 설정")'], text: ["한국어", "English"], failOnBlockedData: false },
        guest ? { path: "/my-route", authGate: loginGate, visible: [loginGate] } : { path: "/my-route", authGate: loginGate, requiredGraphql: ["MyRoutes"],
          visible: ['main button:has-text("당일치기 · 1곳")'] },
        { path: "/shared-route", text: [publicStop], requiredGraphql: ["SharedRouteConnection"] },
        guest ? { path: "/me", authGate: loginGate, visible: [loginGate] } : { path: "/me", authGate: loginGate, visible: [accountCard], requiredGraphql: ["Me"] },
        // 백그라운드 세션 갱신 요청이 막혀도 각 화면의 본문·필수 조회가 확인된 경우에는 준비 상태로 인정한다.
        ...(!guest ? signedInScreens.map(([path, title, operation]) => ({ path, authGate: loginGate,
          visible: [`h1:text-is(${JSON.stringify(title)})`], requiredGraphql: operation ? [operation] : [], failOnBlockedData: false,
          useConfiguredEntry: true })) : []),
        { path: "/me/photo-reports", visible: ["main button[aria-pressed='true']"], authGate: loginGate, useConfiguredEntry: true },
        { path: "/login", visible: ["input[autocomplete='username']", "input[autocomplete='current-password']"] },
      ] },
      scenarios: planPath || guest ? undefined : readOnlyFlows.map(([startUrl, selector, label, expect]) => ({ name: label, startUrl,
        steps: [{ selector, label, expect }] })),
    };
    if (!guest && options.has("--mock-profile")) {
      const me = settings.network.allowGraphqlReads.find(({ operationName }) => operationName === "Me");
      const fixture = await api.respond({ query: me.document }, { authorization: "Bearer " + token });
      assert.equal(fixture.status, 200);
      assert.ok(fixture.json.data?.me);
      settings.network.graphqlMocks.push({ ...me, json: fixture.json });
    }
    await writeFile(configPath, JSON.stringify(settings));
    const output = join(board, ".app-storyboard/evidence/masil-auth");
    await mkdir(output, { recursive: true });
    const capture = exec(process.execPath, [join(board, "packages/cli/bin/app-storyboard.js"), "capture",
      "--server-url", origin, "--project", web, "--config", configPath, "--output", output,
      ...(!guest ? ["--storage-state", "-"] : []),
      ...(planPath ? ["--plan", planPath] : []), ...(options.has("--repair") ? ["--repair"] : []),
      ...(options.has("--plan-only") ? ["--plan-only"] : [])]);
    capture.child.stdin.end(guest ? undefined : JSON.stringify(storage));
    const { stdout } = await capture;
    directory = stdout.trim();
    const manifestText = await readFile(join(directory, "result.json"), "utf8");
    const manifest = JSON.parse(manifestText);
    console.log("Result: " + directory);
    assert.equal(manifest.session, guest ? "guest" : "storage-state");
    if (guest) {
      const login = manifest.screens.find(({ pathname }) => pathname === "/login")?.instances[0];
      assert.ok(login?.states.some(({ readiness }) => readiness.status === "ready"), "The guest login form did not render.");
      const guestGate = manifest.screens.find(({ pathname }) => pathname === "/me")?.instances[0];
      assert.ok(guestGate?.states.some(({ access }) => access === "login-required"), "The guest account gate was not captured.");
      console.log("Verified the guest login form and account gate.");
    } else {
      assert.deepEqual(manifest.navigation.roots.map(({ url }) => new URL(url).pathname), roots);
      const initialStates = new Map();
      for (const root of roots) {
        const instance = manifest.screens.find(({ pathname }) => pathname === root)?.instances.find(({ url }) => new URL(url).pathname === root);
        const state = instance?.states.find(({ id }) => id === instance.initialStateId);
        assert.ok(state, "Missing root " + root);
        assert.equal(state.readiness.status, "ready", root + " · " + state.readiness.reasons.join(" "));
        assert.equal(state.access, undefined, root);
        const png = await readFile(join(directory, state.capture.file));
        assert.equal(png.readUInt32BE(16), 390);
        assert.equal(png.readUInt32BE(20), 844);
        initialStates.set(root, state);
      }
      assert.ok(!manifestText.includes(accountId), "The fixture account ID was not masked.");
      assert.ok(!manifestText.includes(token), "The session value leaked into the manifest.");
      assert.ok(api.reads.some(({ name, authenticated, status }) => name === "MyRoutes" && authenticated && status === 200));
      assert.ok(api.reads.some(({ name, authenticated, status }) => name === "SharedRouteConnection" && authenticated && status === 200));
      const meSource = options.has("--mock-profile") ? "mock" : "test-api";
      assert.ok(initialStates.get("/me").network.responses.some(({ operation, source, outcome }) => operation === "Me" && source === meSource && outcome === "ok"));
      if (meSource === "test-api") assert.ok(api.reads.some(({ name, authenticated, status }) => name === "Me" && authenticated && status === 200));
      const names = new Map(manifest.screens.map(({ id, pathname }) => [id, pathname]));
      const actions = manifest.transitions.filter(({ trigger }) => trigger !== "direct-url");
      if (planPath) {
        assert.ok(manifest.discovery?.targets.some(({ status, kind }) => status === "captured" && ["overlay", "state"].includes(kind)),
          "No planned UI state was captured.");
        assert.ok(actions.some(({ trigger }) => trigger === "scenario-click"), "No discovered scenario was observed.");
      } else {
        for (const [root, , label] of readOnlyFlows) assert.ok(actions.some((action) => names.get(action.from.screenId) === root && action.label === label),
          "Missing action " + label);
      }
      const instances = manifest.screens.flatMap((screen) => screen.instances);
      console.log(JSON.stringify({ roots, screens: manifest.screens.length, instances: instances.length,
        frames: instances.flatMap((instance) => instance.states).length, observedActions: actions.length,
        actions: actions.map(({ from, to, label }) => [names.get(from.screenId), names.get(to.screenId), label]),
        coverage: manifest.discovery?.inventory, meSource, budget: manifest.exploration }));
    }
  } finally {
    await browser?.close();
    await vite?.close();
    await api?.close();
    await rm(work, { recursive: true, force: true });
  }
  if (!options.has("--no-view")) console.log("Viewer: " + (await serveStoryboard(directory)).url);
}

await main().catch((error) => {
  console.error(error instanceof Error ? error.message : "The isolated Masil preview failed.");
  process.exitCode = 1;
});
