import { checkScreenLinks } from "./check-screen-links.mjs";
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
import { coverageReport, frameReady } from "@app-storyboard/core/exploration-stats";
import { storyboard } from "@app-storyboard/vite-plugin";
import { tripFlows, historyFlow, timeSelectionFlow } from "./masil-trip-flows.mjs";
import { scheduledTrips, likedRouteDetails, populatedReadMocks, variantMarkers } from "./masil-data-fixtures.mjs";
import { verifyCategoryCache, verifyLikedCards } from "./verify-child-actions.mjs";
import { serveStoryboard } from "@app-storyboard/viewer/server";
import { moderationData, moderationPath, moderationReads, ownerSettings, restrictedPage, verifiedModeration, verifyModerationCapture } from "./masil-role-fixtures.mjs";

import { masilMapPlugin, mapPlace, mapQueries, mapReadMocks, mapReadiness, mapFlows } from "./masil-map-fixtures.mjs";

const exec = promisify(execFile);
const board = fileURLToPath(new URL("../", import.meta.url));
const importFile = (path) => import(pathToFileURL(path));
const accountId = "storyboard-fixture";
const displayName = "스토리보드 테스트 사용자";
const privateStop = "스토리보드 테스트 바다공원";
const publicStop = "스토리보드 테스트 해변";
const publicRouteId = "storyboard-my-public";
const homeCourse = "강릉 바다 산책";
const tourKey = "storyboard-fixture";
const accountCard = 'main button:has(> span.sr-only):has(> span.min-w-0)';
const loginGate = 'h1:text-is("로그인이 필요해요"),h2:text-is("로그인이 필요해요")';

/** 강원 지역 축제 조회와 합성 여행의 연속한 두 방문지에 필요한 읽기를 제공한다. */
function tripReadMocks(trips) {
  const query = new URLSearchParams({ serviceKey: tourKey, MobileOS: "ETC", MobileApp: "RouteOne", _type: "json",
    numOfRows: "1000", pageNo: "1", lclsSystmListYn: "Y" });
  const categories = { url: "/tour-api/B551011/KorService2/lclsSystmCode2?" + query,
    json: { response: { header: { resultCode: "0000" }, body: { items: { item: [] }, totalCount: 0 } } } };
  const startDay = new Date();
  startDay.setDate(startDay.getDate() - 366);
  const eventStartDate = new Intl.DateTimeFormat("sv-SE").format(startDay).replaceAll("-", "");
  const festivals = { ...categories, url: "/tour-api/B551011/KorService2/searchFestival2?" + new URLSearchParams({
    serviceKey: tourKey, MobileOS: "ETC", MobileApp: "RouteOne", _type: "json", numOfRows: "200", pageNo: "1",
    arrange: "A", eventStartDate, areaCode: "32" }) };
  return [categories, festivals, ...trips.flatMap(({ stops }) => stops.slice(1).map(({ place }, index) => {
    const start = stops[index].place;
    const path = [[start.lng, start.lat], [place.lng, place.lat]];
    const params = new URLSearchParams({ start: path[0].join(","), goal: path[1].join(","), option: "traoptimal", lang: "ko" });
    return { url: "/map-direction/v1/driving?" + params,
      json: { code: 0, route: { traoptimal: [{ path, summary: { distance: 3200, duration: 540000 } }] } } };
  }))];
}

/** 추천 화면의 테스트 코스와 방문지에 필요한 관광공사 읽기만 같은 출처에서 대체한다. */
function homeTourMocks() {
  const courseId = "11111";
  const place = mapPlace;
  const placeId = place.contentid;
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
async function createTestApi(api, documents, password, role) {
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
      activeSessionId: null, role, locale: "ko", createdAt: now, updatedAt: now };
    const privateRoute = routeRow({ id: "storyboard-private", tripDays: 1, status: "DRAFT", visibility: "PRIVATE",
      totalStopCount: 1, createdAt: now, updatedAt: now, likeCount: 0, saveCount: 0 });
    const publicRoute = routeRow({ id: publicRouteId, tripDays: 1, status: "COMPLETED", visibility: "PUBLIC", startLocation: null,
      totalStopCount: 1, completedStopCount: 1, createdAt: past, updatedAt: past, startedAt: past, completedAt: past,
      sharedAt: past, likeCount: 0, saveCount: 0, primaryRegionCode: "51150", primaryRegionLabelKey: "32:1", shareTags: ["강원"] });
    const stops = [privateRoute, publicRoute].map((route, index) => ({
      id: route.id + "-stop", routeId: route.id, dayId: route.id + "-day", order: 1, createdAt: now, updatedAt: now,
      visitStatus: index ? "VISITED" : "PENDING", verificationStatus: "NONE",
      place: { provider: "CUSTOM", title: index ? publicStop : privateStop, lat: 37.8, lng: 128.9 },
    }));
    const review = moderationData(now);
    const { prisma, writes } = memoryDatabase({
      photos: review.photos,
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
    review.connect(prisma);
    prisma.pushDevice = { updateMany: async () => ({ count: 0 }) };
    prisma.authAccount = { findMany: async () => [] };
    // 실제 context를 로드하기 전에 Prisma를 인메모리 대역에 연결한다.
    globalThis.prisma = prisma;
    const { createContext } = await importFile(join(api, "src/context.ts"));
    const { typeDefs, resolvers } = await importFile(join(api, "src/schema.ts"));
    const server = new ApolloServer({ typeDefs, resolvers });
    // 게스트는 로컬 API를 한 번도 호출하지 않을 수 있어 종료 전에 서버 초기화를 보장한다.
    await server.start();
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
async function startWeb(web, api, work, mapError) {
  const requireFromWeb = createRequire(join(web, "package.json"));
  const { createServer } = await importFile(requireFromWeb.resolve("vite"));
  const server = await createServer({
    root: web, configFile: join(web, "vite.config.ts"), configLoader: "runner",
    cacheDir: join(work, "node_modules/.vite"),
    envDir: false, envPrefix: "STORYBOARD_TEST_",
    define: { "import.meta.env.VITE_VISITKOREA_SERVICE_KEY": JSON.stringify(tourKey) },
    // 수집 도중 소스가 편집돼도 이미 연 화면에 다른 JSX 식별자가 섞이지 않게 한다.
    server: { host: "127.0.0.1", hmr: false, watch: null },
    plugins: [masilMapPlugin(web, mapError), { name: "local-only", configResolved(config) { config.server.proxy = undefined; } }, storyboard(resolve(web, "../..")), { name: "storyboard-isolated-masil-api", configureServer(vite) {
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
  if (!process.argv[2]) throw new Error("Usage: node examples/masil-auth-preview.mjs <Masil repository path> [--plan <file> [--repair] [--plan-only]] [--no-view] [--mock-profile] [--guest | --owner | --role-only] [--map-only | --map-error | --links-only | --trips-only]");
  const path = resolve(process.argv[2]);
  const web = join(path, "apps/web");
  const apiRoot = join(path, "apps/api");
  const options = new Set(process.argv.slice(3));
  const guest = options.has("--guest");
  const isOwner = options.has("--owner");
  const roleOnly = options.has("--role-only");
  if ((isOwner || roleOnly) && (guest || options.has("--plan") || options.has("--map-only") || options.has("--map-error")) ||
    isOwner && (roleOnly || options.has("--mock-profile"))) throw new Error("Run role checks in separate test sessions.");
  const role = isOwner ? "OWNER" : "USER";
  const mapError = options.has("--map-error");
  const mapOnly = mapError || options.has("--map-only");
  if (mapOnly && (guest || options.has("--owner") || options.has("--plan"))) throw new Error("Run map checks with a separate user session.");
  const linksOnly = options.has("--links-only");
  if (linksOnly && (mapOnly || guest || isOwner || roleOnly || options.has("--plan"))) throw Error("Use a separate user session for links.");
  const tripsOnly = options.has("--trips-only");
  if (tripsOnly && (mapOnly || guest || isOwner || roleOnly || linksOnly || options.has("--plan"))) throw Error("Use a separate user session for trips.");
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
    const synth = guest ? {} : { ...populatedReadMocks(), TourCategoryLocalizations: { tourCategoryLocalizations: [] } };
    if (!guest && !isOwner) Object.assign(synth, mapQueries);
    if (tripsOnly) {
      synth.MyRoutes = { myRoutes: scheduledTrips() };
      const stop = synth.MyRouteHistoryConnection.myRouteHistoryConnection.nodes[0].stops[0];
      const image = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360"><rect width="480" height="360" fill="#c3e0e1"/><text x="240" y="180" text-anchor="middle" font-size="24">테스트 방문 기록</text></svg>';
      Object.assign(stop, { verificationPhotoImageId: "fixture-visit", verificationPhotoPublicationConsent: false,
        verificationPhotoUrl: "data:image/svg+xml," + encodeURIComponent(image) });
    }
    // 앱에서 생성한 조회 문서를 그대로 사용해 등록되지 않은 요청은 차단한다.
    const documents = ["LoginWithPassword", "Me", ...guest ? [] : moderationReads,
      ...isOwner ? [] : [...(tripsOnly ? [] : ["MyRoutes"]), "SharedRouteConnection", "SharedRouteById", ...homeReads, ...Object.keys(synth)]].map((name) =>
      ({ name, query: print(generated[name + "Document"]) }));
    const password = randomBytes(24).toString("base64url");
    api = await createTestApi(apiRoot, documents, password, role);
    vite = await startWeb(web, api, work, mapError);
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
    const verified = guest ? undefined : await verifiedModeration(api, documents, token, role);
    const configPath = join(work, "masil.config.json");
    const rule = ({ name, query }) => ({ url: "/graphql", operationName: name, document: query });
    const roots = ["/home", "/my-route", "/shared-route", "/me"];
    // 지도는 로컬 SDK 대역과 합성 위치를 사용하며 실제 외부 연동 결과와 구분한다.
    const tabs = ["/home", "/home/map", ...roots.slice(1)];
    const region = "?area=gangwon&region=all";
    const tabHref = path => path.startsWith("/home") ? path + region : path;
    const tabEntries = ["/me/language", "/me/account", "/home/language", "/home/language" + region,
      "/me/routes?from=my-route", "/liked-routes?from=me", "/home" + region, "/home/map" + region];
    const signedInScreens = [
      ["/notifications", "알림함", "NotificationInbox"],
      ["/me/routes", "여행 기록", "MyRouteHistoryConnection"],
      ["/liked-routes", "좋아요한 여행", "LikedSharedRouteConnection"],
      ["/me/service-area", "기본 지역"],
      ["/me/notifications", "알림 설정", "NotificationSettings"],
      ["/me/app-info", "앱 정보"],
      ["/me/feedback", "문의 및 의견 보내기"],
      ["/me/blocked-users", "차단한 사용자", "BlockedUsers"],
    ];
    // 같은 좋아요 화면이라도 진입 출처에 따라 헤더의 복귀 주소가 다르다.
    const returnFlows = [
      ["/liked-routes", 'header button[aria-label="둘러보기로 돌아가기"]', "좋아요에서 둘러보기 복귀",
        { url: "/shared-route", text: [publicStop] }],
      ["/liked-routes?from=me", 'header button[aria-label="마이로 돌아가기"]', "좋아요에서 마이 복귀",
        { url: "/me", visible: [accountCard] }],
    ];
    const readOnlyFlows = [
      ...returnFlows,
      ...mapFlows,
      ["/home", 'main a[href^="/home/language"]', "언어 열기", { url: "/home/language", text: ["한국어", "English"] }],
      ["/my-route", 'button[aria-label="내 여행 사용법"]', "내 여행 사용법 열기", { visible: ['dialog[open] h2:text-is("내 여행 사용법")'] }],
      ["/shared-route", 'button[aria-label="여행 둘러보기"]', "여행 둘러보기 열기", { visible: ['dialog[open] h2:text-is("여행 둘러보기")'] }],
      ["/me", 'main button:has-text("기본 지역")', "기본 지역 열기", { url: "/me/service-area", visible: ['h1:text-is("기본 지역")'] }],
      ...[["/my-route", "내 여행"], ["/shared-route", "둘러보기"], ["/me", "마이"]].map(([url, title]) =>
        ["/home", '.masil-tabs a[href="' + url + '"]', title + " 탭 열기", { url, primaryTab: true, visible: ['.masil-tabs a[aria-current="page"][href="' + url + '"]'] }]),
      ["/shared-route", 'a[href="/liked-routes"]', "둘러보기에서 좋아요 열기", { url: "/liked-routes", visible: variantMarkers.LikedSharedRouteConnection.populated }],
      ...signedInScreens.filter(([path]) => !["/notifications", "/me/service-area"].includes(path))
        .map(([url, title]) => ["/me", 'main button:has-text("' + title + '")', title + " 열기",
          { url: url === "/liked-routes" ? url + "?from=me" : url, visible: ['h1:text-is("' + title + '")'] }]),
      ...[["강릉 여행", "바다산책"], ["속초 여행", "파도수첩"]].map(([title, author]) =>
        ["/liked-routes", 'article:has-text("' + author + '") h2 button:has-text("' + title + '")', title + " 상세 열기",
          { visible: ['.shared-route-identity:has-text("' + author + '")'] }, ["SharedRouteById"]]),
    ];
    // 목록은 등록한 응답을 사용해 자동으로 비운다. 알림 설정은 지역 배열과 함께 스위치도 꺼야 한다.
    const disabled = synth.NotificationSettings && { data: { notificationSettings: {
      ...synth.NotificationSettings.notificationSettings, festivalEnabled: false, festivalRegionCodes: [],
      routeReviewEnabled: false, routeStartEnabled: false,
    } } };
    const collectionVariants = guest || planPath ? undefined : signedInScreens.flatMap(([path, , operationName]) =>
      operationName ? [{ path, operationName,
        detail: operationName === "LikedSharedRouteConnection" ? { operationName: "SharedRouteById" } : undefined,
        populated: { visible: variantMarkers[operationName].populated },
        empty: { json: operationName === "NotificationSettings" ? disabled : undefined, visible: variantMarkers[operationName].empty },
        loading: variantMarkers[operationName].loading && { visible: variantMarkers[operationName].loading },
        error: variantMarkers[operationName].error && { visible: variantMarkers[operationName].error },
      }] : []);
    const category = { code: "FD050100", locale: "ko", label: "카페" };
    const settings = {
      sessionRole: verified?.profile.data.me.role,
      collectionVariants,
      viewport: "mobile",
      startUrls: guest ? ["/home", "/login", "/me"] : planPath ? undefined : [...tabs, ...signedInScreens.map(([path]) => path),
        ...tabEntries, "/me/photo-reports"],
      navigation: guest || planPath || mapOnly || isOwner || roleOnly ? undefined : {
        selector: "nav:has(.masil-tabs)",
        verifyFromEntries: true,
        verifyTabs: tabs.map(startUrl => ({ startUrl, href: tabHref(startUrl) })),
      },
      maxNodes: planPath ? undefined : guest ? 24 : 125,
      maxDurationMs: !guest ? 660_000 : undefined,
      network: {
        // 공개 여행의 지역 필터가 저장하려는 테스트 라벨 한 건에 한해 브라우저에서 응답한다.
        simulatedMutations: guest || planPath || mapOnly || roleOnly || isOwner ? undefined : [{
          url: "/graphql", operationName: "CacheTourCategoryLocalizations",
          document: print(generated.CacheTourCategoryLocalizationsDocument), variables: { input: [category] },
          json: { data: { cacheTourCategoryLocalizations: [{ ...category, sourceLabel: category.label, cached: true }] } },
        }],
        mocks: [...homeTourMocks(), ...mapReadMocks(tourKey), ...guest ? [] : tripReadMocks([...likedRouteDetails(), ...synth.MyRouteHistoryConnection.myRouteHistoryConnection.nodes,
          ...(synth.MyRoutes?.myRoutes ?? [])])],
        allowReads: [{ url: "/service-region-boundary.json" }],
        allowGraphqlReads: documents.filter(({ name }) => name !== "LoginWithPassword" && !moderationReads.includes(name) && (guest || name !== "SharedRouteById") &&
          !homeReads.has(name) && !(name in synth)).map(rule),
        graphqlMocks: documents.filter(({ name }) => homeReads.has(name) || name in synth).map((document) => ({ ...rule(document),
          json: { data: synth[document.name] ?? { homeTourCourses: { courses: [{ id: "11111", title: homeCourse, image: "" }], totalCount: 1 } } } })),
      },
      privacy: { mask: [accountCard + " > span.min-w-0", "section:has(> dl) dl dd", "div:has(> div > h2):has(+ section > dl)"] },
      readiness: { maxWaitMs: 5000, screens: [
        { path: "/home", content: "h1", visible: [`main article button span:text-is("${homeCourse}")`], requiredGraphql: ["HomeTourCourses"] },
        mapReadiness(mapError),
        { path: "/home/language", visible: ['h1:text-is("언어")'], text: ["한국어", "English"], failOnBlockedData: false },
        guest ? { path: "/my-route", authGate: loginGate, visible: [loginGate] } : { path: "/my-route", authGate: loginGate, requiredGraphql: ["MyRoutes"],
          visible: ['main button:has-text("당일치기 · 1곳")'] },
        { path: "/shared-route", text: [publicStop], requiredGraphql: ["SharedRouteConnection"] },
        guest ? { path: "/me", authGate: loginGate, visible: [loginGate] } : { path: "/me", authGate: loginGate, visible: [accountCard], requiredGraphql: ["Me"] },
        // 백그라운드 세션 갱신 요청이 막혀도 각 화면의 본문·필수 조회가 확인된 경우에는 준비 상태로 인정한다.
        ...(!guest ? signedInScreens.map(([path, title, operation]) => ({ path, authGate: loginGate,
          visible: [`h1:text-is(${JSON.stringify(title)})`], requiredGraphql: operation ? [operation] : [], failOnBlockedData: false,
          useConfiguredEntry: true })) : []),
        { path: "/me/language", visible: ['h1:text-is("언어")', 'header button[aria-label="마이로 돌아가기"]',
          'section button[aria-pressed="true"]:has-text("한국어")', 'section button:has-text("English")'], failOnBlockedData: false },
        { path: "/me/account", visible: ['h1:text-is("계정 정보")', 'h2:text-is("현재 계정")', 'text="계정 관리"', 'dl dt:text-is("가입일")'],
          authGate: loginGate, requiredGraphql: ["Me"], failOnBlockedData: false },
        { ...restrictedPage, authGate: loginGate },
        { path: "/login", visible: ["input[autocomplete='username']", "input[autocomplete='current-password']"] },
      ] },
      scenarios: planPath || guest ? undefined : readOnlyFlows.map(([startUrl, selector, label, expect, requiredOperations]) => ({ name: label, startUrl,
        steps: [{ selector, label, expect, requiredOperations }] })),
    };
    if (isOwner) Object.assign(settings, ownerSettings(documents, verified.photo, accountCard, loginGate));
    else if (roleOnly) Object.assign(settings, { startUrls: ["/me", moderationPath], explore: false,
      scenarios: [], collectionVariants: undefined });
    else if (!guest) {
      // 자동 클릭 후에도 실제 전송을 허용하지 않고 테스트 공개 여행과 좋아요 여행 ID에만 상세 응답을 제공한다.
      const read = rule(documents.find(({ name }) => name === "SharedRouteById"));
      const variables = { id: publicRouteId };
      const fixture = await api.respond({ query: read.document, variables }, { authorization: "Bearer " + token });
      assert.equal(fixture.status, 200);
      assert.ok(!fixture.json.errors?.length && fixture.json.data?.route?.id === publicRouteId, "Missing test API public route detail.");
      settings.network.graphqlMocks.push({ ...read, variables, json: fixture.json });
      for (const route of likedRouteDetails()) {
        settings.network.graphqlMocks.push({ ...read, variables: { id: route.id }, json: { data: { route } } });
      }
    }
    if (!guest && options.has("--mock-profile")) {
      const me = settings.network.allowGraphqlReads.find(({ operationName }) => operationName === "Me");
      settings.network.graphqlMocks.push({ ...me, json: verified.profile });
    }
    if (tripsOnly) {
      Object.assign(settings, { startUrls: ["/my-route", "/me/routes"], navigation: undefined, collectionVariants: undefined,
        maxStateDepth: 0, maxDataDepth: 0, scenarios: [timeSelectionFlow, ...tripFlows, historyFlow],
        readiness: { maxWaitMs: 3000, screens: [
          settings.readiness.screens.find(screen => screen.path === "/me/routes"),
          { path: "/my-route", requiredGraphql: ["MyRoutes"], visible: ['main button:has-text("오늘 일정")'] },
        ] },
      });
    }
    if (linksOnly) Object.assign(settings, {
      startUrls: [...returnFlows.map(([path]) => path), "/me", "/shared-route"],
      navigation: { ...settings.navigation, verifyTabs: settings.navigation.verifyTabs.filter(tab => ["/me", "/shared-route"].includes(tab.startUrl)) },
      collectionVariants: undefined, maxStateDepth: 0, maxDataDepth: 0,
      scenarios: settings.scenarios.filter(step => returnFlows.some(flow => flow[2] === step.name)),
    });
    if (mapOnly) Object.assign(settings, {
      startUrls: mapError ? ["/home/map"] : ["/home", "/home/map"], maxNodes: 18, maxStateDepth: 0, maxDataDepth: 0,
      collectionVariants: undefined, scenarios: mapError ? [] : settings.scenarios.filter(step => mapFlows.some(flow => flow[2] === step.name)),
    });
    await writeFile(configPath, JSON.stringify(settings));
    const output = join(board, ".app-storyboard/evidence/masil-auth");
    await mkdir(output, { recursive: true });
    const capture = exec(process.execPath, [join(board, "packages/cli/bin/app-storyboard.js"), "capture",
      "--server-url", origin, "--project", path, "--app", "apps/web", "--config", configPath, "--output", output,
      ...(!guest ? ["--storage-state", "-"] : []),
      ...(planPath ? ["--plan", planPath] : []), ...(options.has("--repair") ? ["--repair"] : []),
      ...(options.has("--plan-only") ? ["--plan-only"] : [])]);
    capture.child.stdin.end(guest ? undefined : JSON.stringify(storage));
    const { stdout } = await capture;
    directory = stdout.trim();
    const manifestText = await readFile(join(directory, "result.json"), "utf8");
    const manifest = JSON.parse(manifestText);
    console.log("Result: " + directory);
    if (!guest) {
      assert.equal(manifest.session, "storage-state");
      assert.equal(manifest.sessionRole, role);
      assert.ok(!manifestText.includes(accountId), "The fixture account ID was not masked.");
      assert.ok(!manifestText.includes(token), "The session value leaked into the manifest.");
      if (tripsOnly) {
        console.log(manifest.scenarioChecks);
        const count = settings.scenarios.reduce((total, flow) => total + flow.steps.length, 0);
        assert.deepEqual(manifest.scenarioChecks, { done: count, total: count });
        if (!options.has("--no-view")) console.log("Viewer: " + (await serveStoryboard(directory)).url + "/?lang=ko");
        return;
      }
      if (linksOnly) {
        assert.deepEqual(checkScreenLinks("routeone", null, [manifest]).missingLinks, []);
        // 헤더 복귀와 하단 메뉴는 같은 목적지여도 서로 다른 버튼으로 검증한다.
        for (const [path, , label, expect] of returnFlows) {
          const back = manifest.transitions.find(t => t.trigger === "scenario-click" && t.label === label);
          const tab = manifest.transitions.find(t => t.trigger === "scenario-click" && t.label === expect.url &&
            t.from.instanceId === back?.from.instanceId && t.from.stateId === back?.from.stateId);
          assert.ok(tab?.elementId && tab.elementId !== back.elementId, "Missing independent tab on " + path);
        }
        assert.equal(manifest.scenarioChecks.done, manifest.scenarioChecks.total);
        console.log(manifest.scenarioChecks);
        if (!options.has("--no-view")) console.log("Viewer: " + (await serveStoryboard(directory)).url + "/?lang=ko");
        return;
      }
      if (!planPath && !mapOnly) verifyModerationCapture(manifest, settings);
      if (isOwner || roleOnly) {
        console.log(JSON.stringify({ role, access: isOwner ? "authorized" : "role-required", scenarios: manifest.scenarioChecks,
          variants: manifest.collectionChecks?.map(item => item.variant) }));
        if (!options.has("--no-view")) console.log("Viewer: " + (await serveStoryboard(directory)).url + "/?lang=ko");
        return;
      }
    }
    if (mapOnly) {
      const map = manifest.screens.find(screen => screen.pathname === "/home/map");
      assert.ok(map?.instances.some(instance => instance.states.some(frameReady)), "Map state did not match its expected UI.");
      if (!mapError) assert.deepEqual(manifest.scenarioChecks, { done: mapFlows.length, total: mapFlows.length });
      console.log(mapError ? "Verified the app's SDK error screen." : "Verified the simulated map and place flows.");
      if (!options.has("--no-view")) console.log("Viewer: " + (await serveStoryboard(directory)).url + "/?lang=ko");
      return;
    }
    const report = coverageReport(manifest);
    const initial = manifest.screens.flatMap(screen => screen.instances.flatMap(instance =>
      instance.states.filter(state => state.id === instance.initialStateId && frameReady(state)).map(state => new URL(state.url).pathname)));
    const measure = paths => ({ ready: paths.filter(path => initial.includes(path)).length, total: paths.length,
      missing: paths.filter(path => !initial.includes(path)) });
    // 지정한 읽기 전용 동작과 자동 탐색 이벤트는 검증 조건이 달라 별도로 집계한다.
    const verifiedFlows = readOnlyFlows.filter(([root, , label]) => manifest.transitions.some(({ from, to, trigger, label: clicked }) =>
      trigger === "scenario-click" && clicked === label && manifest.screens.some(s => s.id === from.screenId && s.pathname === root.split("?")[0]) &&
      manifest.screens.find(s => s.id === to.screenId)?.instances.find(i => i.id === to.instanceId)?.states.some(s => s.id === to.stateId && frameReady(s))));
    console.log(JSON.stringify({ primary: report.primary, routes: report.routes, frames: report.frames, events: report.events, activity: report.activity,
      ...(!guest && !planPath ? { tabs: measure(tabs), additionalScreens: measure(signedInScreens.map(([path]) => path)),
        readOnlyFlows: { verified: verifiedFlows.length, total: readOnlyFlows.length,
          missing: readOnlyFlows.filter(flow => !verifiedFlows.includes(flow)).map(([, , label]) => label) } } : {}) }));
    if (collectionVariants) {
      const checks = manifest.collectionChecks ?? [];
      console.log(JSON.stringify({ verified: report.data.done, variants: checks.length, incomplete: checks
        .filter(check => check.status !== "verified").map(({ path, variant, failure }) => ({ path, variant, failure })) }));
      const expected = collectionVariants.flatMap(entry => ["populated", "empty", "loading", "error"]
        .filter(variant => entry[variant]).map(variant => entry.path + " " + variant));
      assert.deepEqual(checks.map(check => check.path + " " + check.variant).sort(), expected.sort());
      assert.ok(checks.every(check => check.status === "verified"), "Some collection screens did not match the expected UI.");
    }
    assert.equal(manifest.session, guest ? "guest" : "storage-state");
    if (guest) {
      const login = manifest.screens.find(({ pathname }) => pathname === "/login")?.instances[0];
      assert.ok(login?.states.some(({ readiness }) => readiness.status === "ready"), "The guest login form did not render.");
      const guestGate = manifest.screens.find(({ pathname }) => pathname === "/me")?.instances[0];
      assert.ok(guestGate?.states.some(({ access }) => access === "login-required"), "The guest account gate was not captured.");
      console.log("Verified the guest login form and account gate.");
    } else {
      const menu = manifest.screens.flatMap(s => s.instances.flatMap(i => i.states)).find(s => s.elements?.some(e => e.navigation === "primary"));
      assert.deepEqual(menu?.elements.filter(e => e.navigation === "primary").map(e => new URL(e.href).pathname), tabs);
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
        assert.equal(verifiedFlows.length, readOnlyFlows.length, "A read-only scenario did not reach a ready state.");
        assert.deepEqual(checkScreenLinks("routeone", null, [manifest]).missingLinks, []);
        verifyLikedCards(manifest);
        verifyCategoryCache(manifest);
        assert.equal(manifest.scenarioChecks.done, manifest.scenarioChecks.total, "A tab or read-only action failed.");
        const entryPaths = [...signedInScreens.map(([path]) => path).filter(path => path !== "/notifications"), ...tabEntries];
        const address = endpoint => {
          const screen = manifest.screens.find(s => s.id === endpoint.screenId);
          const frame = screen.instances.find(i => i.id === endpoint.instanceId).states.find(f => f.id === endpoint.stateId);
          const url = new URL(frame.url);
          return url.pathname + url.search;
        };
        for (const path of entryPaths) for (const tab of tabs) {
          if (path === tabHref(tab)) continue;
          assert.ok(actions.some(t => t.trigger === "scenario-click" && t.elementId && t.label === tab &&
            address(t.from) === path && address(t.to) === tabHref(tab)), "Unverified tab: " + path + " → " + tab);
        }
      }
      const instances = manifest.screens.flatMap((screen) => screen.instances);
      console.log(JSON.stringify({ roots, screens: manifest.screens.length, instances: instances.length,
        frames: instances.flatMap((instance) => instance.states).length, observedActions: actions.length,
        actions: actions.map(({ from, to, label }) => [names.get(from.screenId), names.get(to.screenId), label]),
        coverage: manifest.discovery?.inventory, meSource, budget: manifest.exploration && { used: manifest.exploration.usedNodes, max: manifest.exploration.maxNodes } }));
    }
  } finally {
    await browser?.close();
    await vite?.close();
    await api?.close();
    await rm(work, { recursive: true, force: true });
  }
  if (!options.has("--no-view")) console.log("Viewer: " + (await serveStoryboard(directory)).url + "/?lang=ko");
}

await main().catch((error) => {
  console.error(error instanceof Error ? error.message : "The isolated Masil preview failed.");
  process.exitCode = 1;
});
