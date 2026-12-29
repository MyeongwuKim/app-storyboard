import { sourceFingerprint } from "./observation.js";
import { shortenGoalPath } from "./goal-shortcuts.js";
import { hybridEvidence } from "./hybrid.js";
import { sourceGoals } from "./source-goals.js";
import { prepareGoalContracts } from "./goal-contracts.js";
import type { GoalHint } from "./goal-model.js";
import { readinessDeadline } from "./readiness.js";
import { explorationGraph } from "./exploration-graph.js";
export { analysisTrace } from "./analysis-trace.js";
import { analysisTrace } from "./analysis-trace.js";
import { localEntryPath, matchesEntry, routeLocation as resolveLocation, documentUrl as resolveDocument } from "./router-location.js";
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { chromium } from "playwright";
import { assertIsolated, capturePage } from "./capture-page.js";
import type { CaptureStep, DataExpectation, EntryExpectation, ReplayAction } from "./capture-page.js";
import { createBrowserRouterAdapter } from "./browser-router.js";
import { createElementAnalyzer } from "./analyze-elements.js";
import { createCaptureQueue } from "./capture-queue.js";
import { captureScope, loadCaptureStorage, matchesCaptureScope, saveCaptureScope } from "./capture-session.js";
import { routeInventory } from "./route-inventory.js";
import { captureProgress } from "./exploration-stats.js";
import { createCaptureMetrics } from "./capture-metrics.js";
import { sourceAttribute } from "./source-id.js";
import type { CaptureMetrics } from "./result.js";
import type { AnalysisRun, Capture, CaptureScenario, ExplorationLimits, NavigationSettings, NetworkSettings, ObservedTransition, PrivacySettings, ReadinessSettings, Screen, ScreenElement, Viewport } from "./result.js";

type CaptureOptions = {
  projectPath: string;
  appDirectory?: string;
  startUrls: URL[];
  outputDirectory: string;
  limits: ExplorationLimits;
  screenQueryKeys: string[];
  writeCheckpoint?: (directory: string, run: AnalysisRun) => Promise<void>;
  isolatedExploration?: boolean;
  goalDirected?: boolean;
  hybrid?: boolean; detectE2E?: boolean; recordings?: string;
  adviseGoals?: (input: GoalHint[], timeoutMs: number) => Promise<unknown>;
  explorationMode?: "fast" | "full";
  network: NetworkSettings;
  /** 계획에서 생성한 임시 Mock을 추가하기 전의 프로젝트 읽기 설정이다. */
  configuredNetwork?: NetworkSettings;
  viewport: Viewport;
  readiness: ReadinessSettings;
  scenarios?: CaptureScenario[];
  storageStatePath?: string;
  sessionRole?: string;
  /** 인증된 분석 캐시를 선택할 때 확인한 세션과 데이터 설정의 지문이다. */
  expectedScope?: string;
  apiOrigins?: readonly string[];
  privacy?: PrivacySettings;
  navigation?: NavigationSettings;
  discovery?: NonNullable<AnalysisRun["discovery"]>;
  directTargets?: ReadonlyMap<string, { address: URL; expect: EntryExpectation }>;
  dataProfiles?: DataCaptureProfile[];
  scopePaths?: readonly string[];
  explore?: boolean;
  /** 사용자 선택은 현재 화면에서 재분석한 안전한 조작만 좁힌다. 저장된 핸들러는 직접 실행하지 않는다. */
  selection?: {
    steps: { url: string; identity: string; id: string; name: string }[];
    branch?: { url: string; identity: string };
  };
  focused?: { roots: readonly URL[]; profiles: ReadonlySet<string> };
  repair?: (failures: { id: string; reason: string }[]) => Promise<CaptureScenario[]>;
  reuse?: { checkpoint?: boolean; directory: string; run: AnalysisRun };
  onProgress?: (summary: ReturnType<typeof captureProgress> & { reusedCaptures: number; captureMetrics: CaptureMetrics }) => void;
};

function sameDeclaration(a: ScreenElement["source"], b: ScreenElement["source"]) {
  return a?.file === b?.file && a?.line === b?.line && a?.column === b?.column;
}

type Candidate = NonNullable<AnalysisRun["candidates"]>[number];
type Visit = Extract<Awaited<ReturnType<typeof capturePage>>, { ok: true }>;
type AnalyzedElements = ReturnType<ReturnType<typeof createElementAnalyzer>>;
type Endpoint = ObservedTransition["from"];
type DataReport = NonNullable<NonNullable<AnalysisRun["discovery"]>["dataProfiles"]>[number];
type DetailReads = Pick<DataExpectation, "detailOperations" | "detailStep">;
type ExplorationEvent = NonNullable<NonNullable<AnalysisRun["exploration"]>["events"]>[number];
type EventTask = NonNullable<ExplorationEvent["traversal"]>;
type Recheck = NonNullable<ExplorationEvent["recheck"]>;
export type DataCaptureProfile = { address: URL; report: DataReport; expect: EntryExpectation;
  mocks: NetworkSettings["graphqlMocks"]; getMocks: NetworkSettings["mocks"]; required: DataExpectation;
  scenarioIds?: ReadonlyMap<string, DetailReads> };
type CapturedVisit = {
  links: URL[];
  endpoint: ObservedTransition["from"];
  complete: boolean;
  navigationLinks?: Set<string>;
};

const phase = { start: 0, root: 1, entry: 2, planned: 2.5, rootNavigation: 3, rootLink: 4, rootState: 5, deeper: 6 };
type Traversal = { root: string; initialUrl: URL; actions: ReplayAction[]; depth: number; stateDepth: number;
  data: boolean; dataDepth: number; detailReads?: DetailReads };

function actionPriority(depth: number, changesUrl: boolean) {
  return depth ? phase.deeper + depth : changesUrl ? phase.rootNavigation : phase.rootState;
}

function riskyProbe(name: string, href?: string) {
  try {
    return /(?:^|[^a-z])(delete|logout|signout|purchase|checkout|pay|remove|unsubscribe)(?:[^a-z]|$)/i.test(
      name + " " + decodeURIComponent(href ?? ""));
  } catch { return true; }
}

type ControlAction = Pick<EventTask["action"], "token" | "branch" | "id" | "menuItem">;

/** 선택에 따라 aria-selected가 바뀌어도 같은 메뉴 위치는 우선순위 계산에서만 동일하게 취급한다. */
function branchKey(action: ControlAction) {
  return JSON.stringify([action.token, action.menuItem ? action.id : action.branch]);
}

/** 새 JSX를 먼저 배정하고, 같은 JSX에서는 미방문 분기를 앞세운다. 실제 재생은 원래 토큰과 분기를 검증한다. */
function orderActions(elements: AnalyzedElements, scheduled: Set<string>, known: Set<string>) {
  const fresh: AnalyzedElements = [], repeated: AnalyzedElements = [], current: AnalyzedElements = [];
  const sources = new Set<string>();
  for (const element of elements) {
    const action = element.action;
    if (action?.menuItem === "current") {
      known.add(branchKey(action));
      current.push(element);
    } else if (action?.dataAction && known.has(branchKey(action))) repeated.push(element);
    else fresh.push(element);
  }
  const first: AnalyzedElements = [], other: AnalyzedElements = [], extra: AnalyzedElements = [];
  for (const element of [...fresh, ...repeated]) {
    const token = element.action?.dataAction && element.action.token;
    if (!token) first.push(element);
    else {
      if (sources.has(token)) extra.push(element);
      else if (scheduled.has(token)) other.push(element);
      else first.push(element);
      sources.add(token);
    }
  }
  return [...first, ...other, ...extra, ...current];
}

function eligibleLinks(links: URL[], elements: ScreenElement[]) {
  const result = new Map<string, URL>();
  for (const link of links) {
    const key = resolveDocument(link).href;
    const mapped = elements.filter((element) => element.href === link.href && element.bounds);
    if (mapped.length && mapped.every((element) => element.directBlocked)) continue;
    if (!result.has(key)) result.set(key, link);
  }
  return [...result.values()];
}

function captureIdentity(visit: { fingerprint: string; readiness: { status: string }; network: { missingRequired: string[] } }) {
  return JSON.stringify([visit.fingerprint, visit.readiness.status, visit.network.missingRequired]);
}

/**
 * 출발 화면을 캡처하고 계획의 전환을 우선 재생한다. 허용하면 링크와 안전한 클릭을 추가 탐색한다.
 * 동일한 인스턴스의 동일 상태는 한 프레임으로 저장하고, 이를 가리키는 관찰 전이는 보존한다.
 */
export async function captureStoryboard({ projectPath, appDirectory = projectPath, startUrls, outputDirectory, limits, screenQueryKeys, network, configuredNetwork = network, viewport, readiness,
  isolatedExploration = false, hybrid, detectE2E, recordings, goalDirected = hybrid, adviseGoals, explorationMode, scenarios = [], storageStatePath, sessionRole, expectedScope, apiOrigins, privacy, navigation, discovery, directTargets, dataProfiles = [], scopePaths, explore = true, repair, reuse, focused, selection,
  writeCheckpoint, onProgress }: CaptureOptions) {
  // 직접 수집에서만 소스와 대조한다. 계획이나 탭으로 범위를 제한한 실행은 해당 목표를 따른다.
  const inventory = discovery || focused || scopePaths ? undefined : await routeInventory(appDirectory);
  const routeLocation = (url: URL) => resolveLocation(url, inventory);
  const documentUrl = (url: URL) => resolveDocument(url, inventory);
  const normalize = (path: string) => path.replace(/\/+$/, "") || "/";
  const allowedPaths = scopePaths && new Set(scopePaths.map((path) => normalize(routeLocation(new URL(path, "http://localhost")).pathname)));
  const roots = focused?.roots ?? startUrls;
  const tabPaths = new Set(roots.map(url => normalize(routeLocation(url).pathname)));
  const hashDocuments = new Set(roots.filter(url => routeLocation(url) !== url).map(url => url.origin + url.pathname));
  if (selection && (!isolatedExploration || startUrls.length !== 1 || scenarios.length || reuse || dataProfiles.length))
    throw new Error("A selection requires a single fresh, isolated entry.");
  const expand = explore && !focused && !selection;
  const sourceTabs = discovery?.structure?.navigation?.map(({ path }) => normalize(path)) ?? [];
  const knownTabs = [...new Set([...tabPaths, ...sourceTabs])].sort((a, b) => b.length - a.length);
  function localTarget(url: URL) {
    return url.origin === origin.origin && url.protocol === origin.protocol && !url.username && !url.password;
  }
  function inScope(url: URL) {
    if (isolatedExploration && !localTarget(url)) return false;
    if (!allowedPaths) return true;
    const route = routeLocation(url);
    // 같은 해시를 붙인 다른 문서가 선택한 탭의 경로 제한을 통과하지 않도록 한다.
    if (route !== url && !hashDocuments.has(url.origin + url.pathname)) return false;
    const path = normalize(route.pathname);
    const tab = knownTabs.find((root) => path === root || root !== "/" && path.startsWith(root + "/"));
    return tab ? tabPaths.has(tab) : allowedPaths.has(path) || router.match(new URL(path, origin)).status === "matched";
  }
  const starts = new Map<string, URL>();
  const observedUrls = new Map<string, Set<string>>();
  function rememberUrl(url: URL) {
    const key = documentUrl(url).href;
    const known = observedUrls.get(key) ?? new Set<string>();
    known.add(url.href);
    observedUrls.set(key, known);
    return key;
  }
  for (const url of startUrls) {
    const key = rememberUrl(url);
    if (!starts.has(key)) starts.set(key, url);
  }
  const seeds = [...starts.values()].map((url) => url.href);
  if (!seeds.length) throw new Error("At least one start URL is required.");
  const origin = new URL(seeds[0]);
  if (isolatedExploration) {
    assertIsolated(origin, network);
    if (seeds.some(seed => !localTarget(new URL(seed)))) throw new Error("Out-of-origin isolated capture.");
  }
  if (hybrid && !goalDirected) throw new Error("Hybrid capture requires source goals.");
  if (goalDirected && !isolatedExploration) throw new Error("Goal-directed capture requires isolatedExploration.");
  if (reuse && Boolean(reuse.run.goalGraph) !== Boolean(goalDirected)) throw new Error("Capture strategy changed.");
  const metrics = createCaptureMetrics();
  // 소스 준비와 AI 대기도 동일한 탐색 예산에 산입한다. 검증하지 못한 요청은 계속 차단한다.
  const startedAt = new Date().toISOString();
  let deadline = Date.now() + limits.maxDurationMs;
  const goals = goalDirected ? await metrics.measure("sourceGoals", async () => sourceGoals(projectPath, appDirectory, [...starts.values()], hybrid)) : undefined;
  const evidence = hybrid && goals ? await metrics.measure("hybridEvidence", async () =>
    hybridEvidence(projectPath,appDirectory,goals,recordings,detectE2E)) : undefined;
  const contracts = goals && await metrics.measure("goalContracts", async () =>
    prepareGoalContracts({projectPath, isolatedExploration, goalDirected, network, sources: goals.files}));
  if (contracts) network = contracts.network;
  if (goals && adviseGoals) {
    const prior = reuse?.checkpoint && reuse.run.goalGraph;
    const hints = goals.questions();
    try {
      const available = deadline - Date.now() - readiness.maxWaitMs;
      if (!hints.length || available < 1000) goals.model.ai = "unused";
      else if (prior && prior.suggestions.length) goals.review({choices: prior.suggestions}, true);
      else goals.review(await metrics.measure("goalReview", () => adviseGoals(hints, Math.min(180_000, Math.floor(available / 2)))));
    } catch { goals.model.ai = "failed"; }
  }
  const populations = new Map(dataProfiles.filter(({ report }) => report.variant === "populated")
    .map((profile) => [documentUrl(profile.address).href, profile]));
  const storageState = storageStatePath ? await metrics.measure("storageLoad", () => loadCaptureStorage(storageStatePath, origin, apiOrigins)) : undefined;
  const scope = captureScope({ isolatedExploration, projectPath, appDirectory, server: origin, viewport, privacy, readiness, network: configuredNetwork, sessionRole }, storageState);
  const mode = isolatedExploration ? explorationMode : undefined;
  if (reuse && reuse.run.exploration?.mode !== mode)
    throw new Error("The exploration mode changed. Start a new capture.");
  if (expectedScope && scope !== expectedScope) throw new Error("The test session changed after cache selection. Restart analysis.");
  if (reuse && (isolatedExploration || reuse.run.isolatedExploration || storageState || reuse.run.session === "storage-state") && !await matchesCaptureScope(reuse.directory, scope)) {
    throw new Error("The test session or capture settings changed. Start a new analysis before reusing authenticated frames.");
  }
  const pageReadiness = { ...readiness, routeInventory: inventory };
  const router = await createBrowserRouterAdapter(appDirectory, inventory);
  const environment = { hybrid, isolatedExploration, storageState, appDirectory, metrics, mask: privacy?.mask, navigationSelector: navigation?.selector,
    matchesRoute: (url: URL, concrete = false) => {
      const match = router.match(url);
      return match.status === "matched" && (!concrete || !match.pattern.includes("*"));
    } };
  const externalEntries = (navigation?.externalEntries ?? []).map((path) => new URL(path, origin));
  externalEntries.forEach((url) => {
    if (url.origin !== origin.origin) throw new Error("External entries must stay on the test server.");
  });
  const scenarioStarts = scenarios.map((scenario) => ({ scenario, url: new URL(scenario.startUrl, seeds[0]) }));
  const entryTabs: CaptureScenario[] = [];
  scenarioStarts.forEach(({ url }) => {
    if (url.origin !== origin.origin) throw new Error("Scenario start URLs must stay on the test server.");
  });
  const graph = explorationGraph(metrics, reuse?.checkpoint ? reuse.run.exploration?.rotation : undefined, evidence?.covered);
  const browser = await metrics.measure("browserLaunch", () => chromium.launch());
  try {
    await mkdir(outputDirectory, { recursive: true });
    const directory = await mkdtemp(join(outputDirectory, "run-"));
    let checkpointed = false;
    try {
      await mkdir(join(directory, "captures"));
      await saveCaptureScope(directory, scope);
      async function saveCapture(file: string, visit: Visit) {
        await metrics.measure("imageSave", () => writeFile(join(directory, file), visit.image));
        const capture: Capture = { kind: "viewport", file, ...viewport, capturedAt: visit.capturedAt };
        let fullCapture: Capture | undefined;
        if (visit.fullImage) {
          const fullFile = file.replace(/\.png$/, "-full.png");
          await metrics.measure("imageSave", () => writeFile(join(directory, fullFile), visit.fullImage!));
          fullCapture = { kind: "full-page", file: fullFile, width: visit.fullImage.readUInt32BE(16),
            height: visit.fullImage.readUInt32BE(20), capturedAt: visit.capturedAt, scrollRegions: visit.scrollRegions };
        }
        return { capture, fullCapture, scrollCaptureIssue: visit.scrollCaptureIssue };
      }
      const captured = new Map<string, CapturedVisit>();
      const failures: Error[] = [];
      const screens: Screen[] = [];
      const observed = new Map<string, Set<string>>();
      const groupedScreens = new Map<string, Screen>();
      const analyzeElements = createElementAnalyzer(projectPath, (path, url) => router.navigationTarget(path, url), appDirectory, goals?.project);
      const transitions: ObservedTransition[] = [];
      function recordClick(item: ObservedTransition) {
        graph.record(item);
        transitions.push(item);
      }
      const verifiedSteps = new Set<CaptureScenario["steps"][number]>();
      const visits: CapturedVisit[] = [];
      const savedUrls = new Set<string>();
      const queue = createCaptureQueue();
      const pendingDocuments = new Map<string, number>();
      const visitedDocuments = new Set<string>();
      const diagnostics: NonNullable<AnalysisRun["diagnostics"]> = [];
      if (contracts && !reuse?.checkpoint) for (const item of contracts.diagnostics) diagnostics.push({url:origin.origin,...item});
      const candidateLinks = new Map<string, Candidate["links"]>();
      const failureReasons = new Map<string, string>();
      const limitedDocuments = new Set<string>();
      const fundedRoots = new Set<string>();
      let primaryNavigation: { priority: number; links: { url: string; label: string }[] } = { priority: 0, links: [] };
      let rootKeys = new Set(starts.keys());
      let nodeCount = 0;
      let reusedCaptures = 0;
      let captureNumber = 0;
      let skippedActions = 0;
      const planned = new Map(discovery?.targets.map((target) => [target.id, target]));
      const plannedEdges = new Map(discovery?.structure?.transitions.map((edge) => [edge.id, edge]));
      const events = new Map<string, ExplorationEvent>();
      const failedScenarios = new Map<string, string>();
      const dataAttempts = new Set<string>();
      const scheduledSources = new Set<string>();
      const knownBranches = new Set<string>();
      const hasData = (visit: Visit) => visit.network.responses?.some(({ outcome }) => outcome === "ok") ?? false;

      const candidates: Candidate[] = [];
      function reportCapture() {
        if (!onProgress) return;
        onProgress({ ...captureProgress(screens, discovery, inventory, candidates), reusedCaptures,
          captureMetrics: metrics.snapshot() });
      }

      function recordTarget(id: string | undefined, status: "captured" | "incomplete" | "blocked", reason?: string, endpoint?: Endpoint,
        authoritative = false) {
        const target = id ? planned.get(id) : undefined;
        if (target && (authoritative || target.status !== "captured")) Object.assign(target, { status, reason, endpoint });
      }

      /** 여러 재생이 같은 전환을 공유해도 검증된 결과는 유지한다. */
      function recordTransition(id: string | undefined, status: "verified" | "failed" | "blocked", reason?: string) {
        const edge = id ? plannedEdges.get(id) : undefined;
        if (!edge || edge.execution?.status === "verified" || status === "blocked" && edge.execution?.status === "failed") return;
        edge.execution = { status, reason };
      }

      /** DOM에 관찰된 링크와 출발 상태를 보존해, 대상 캡처가 없어도 발견 근거를 표시한다. */
      function describeLinks(endpoint: CapturedVisit["endpoint"], links: URL[], elements: ScreenElement[]) {
        const navigationLinks = new Set<string>();
        for (const url of links) {
          const address = documentUrl(url).href;
          const matches = elements.filter((element) => element.href === url.href && element.bounds && !element.directBlocked);
          const element = matches.find((item) => !item.navigation) ?? matches[0];
          const relationship = element?.navigation ? "primary-navigation" as const : undefined;
          if (relationship) navigationLinks.add(address);
          const evidence = candidateLinks.get(address) ?? [];
          evidence.push({ from: endpoint, label: element?.name || "Linked screen", relationship });
          candidateLinks.set(address, evidence);
        }
        return navigationLinks;
      }

      function rememberNavigation(menu: Awaited<ReturnType<typeof import("./capture-navigation.js").captureNavigation>>) {
        const local = menu.links.filter(({ url }) => inScope(new URL(url)));
        if (!local.length) return;
        if (menu.priority < primaryNavigation.priority ||
            menu.priority === primaryNavigation.priority && local.length <= primaryNavigation.links.length) return;
        primaryNavigation = { priority: menu.priority, links: local.map(({ url, label }) => ({ url, label })) };
        const roots = primaryNavigation.links.map(({ url }) => new URL(url));
        rootKeys = new Set(roots.map((url) => documentUrl(url).href));
        if (expand && !isolatedExploration) roots.forEach((url) => enqueueDocument(url, phase.root, documentUrl(url).href, 0));
      }

      // 해시 앱의 최초 /와 복귀 #/는 저장 시에만 비교한다. 실제 재생 주소와 쿼리는 보존한다.
      function stateAddress(url: URL) {
        if (!inventory?.hash || url.pathname !== "/" || url.search || url.hash !== "#/") return url;
        return new URL("/", url);
      }

      /** URL의 라우트와 설정된 쿼리 키를 화면 식별과 이름에 공통으로 사용한다. */
      function screenIdentity(input: URL, title: string) {
        const address = stateAddress(input);
        const url = routeLocation(address);
        const matched = router.match(address);
        // 인벤토리에서 확인한 정적 화면은 표시용으로 분류하되 자동 클릭 허용 범위는 넓히지 않는다.
        const route = matched.status === "unknown" && inventory?.paths.includes(url.pathname) && !/[:*]/.test(url.pathname)
          ? { status: "matched" as const, pattern: url.pathname, params: {}, key: url.pathname } : matched;
        const query = Object.fromEntries([...screenQueryKeys].sort().filter((name) => url.searchParams.has(name))
          .map((name) => [name, url.searchParams.getAll(name)]));
        const key = JSON.stringify([url === address ? null : address.pathname,
          route.status === "matched" ? route.key : url.pathname, query]);
        const titleBase = route.status === "matched" && Object.keys(route.params).length ? route.pattern : title || url.pathname;
        const queryLabel = Object.entries(query).map(([name, values]) => name + "=" + values.join(", ")).join(" · ");
        return { key, route, pathname: route.status === "matched" ? route.pattern : url.pathname,
          title: queryLabel ? titleBase + " · " + queryLabel : titleBase, query: queryLabel ? query : undefined,
          routing: route.status === "matched" ? { status: "matched" as const } : route };
      }

      const entryExpectations = new Map([...(directTargets?.values() ?? [])].map(({ address, expect }) => [documentUrl(address).href, expect]));
      const directIds = new Map<string, string[]>();
      for (const [id, { address }] of directTargets ?? []) {
        const key = documentUrl(address).href;
        directIds.set(key, [...directIds.get(key) ?? [], id]);
      }
      const conditionKeys = new Map<string, string>();
      /** 같은 분기의 승인 읽기·계약·시나리오 또는 시작 조건이 달라질 때만 다시 판정한다. */
      function eventConditions(address: string) {
        const url = documentUrl(new URL(address));
        const known = conditionKeys.get(url.href);
        if (known) return known;
        const profile = populations.get(url.href);
        const replays = [...plannedEdges.values()].flatMap(({ id, replay }) => replay?.filter(({ startUrl }) =>
          routeLocation(new URL(startUrl, origin)).pathname === routeLocation(url).pathname).map((item) => [id, item.steps]) ?? []);
        const entry = [...planned.values()].find(({ path }) => path && routeLocation(new URL(path, origin)).pathname === routeLocation(url).pathname);
        const key = createHash("sha256").update(JSON.stringify([entry?.expect, replays,
          profile && [profile.expect, profile.getMocks, profile.mocks, profile.required], network, readiness,
          isolatedExploration, mode, limits.maxDataActionsPerFrame, limits.maxStateDepth, limits.maxDataDepth, limits.maxStatesPerScreen])).digest("hex");
        conditionKeys.set(url.href, key);
        return key;
      }

      const attemptedPaths = new Set<string>();
      async function visitPage(url: URL, actions: Parameters<typeof capturePage>[6] = [], entry?: EntryExpectation,
        profile = populations.get(documentUrl(url).href), detailReads?: DetailReads, onStep?: CaptureStep, expectedInitial?: string, from?: Endpoint) {
        if (isolatedExploration && !localTarget(url)) throw new Error("Out-of-origin isolated capture.");
        const pathKey = JSON.stringify([url.href, detailReads, actions.map((action) => "selector" in action ?
          [action.selector, action.expect, action.requiredOperations] : [action.token, action.before, action.expectedUrl, action.branch, action.inputAction])]);
        if (attemptedPaths.has(pathKey)) metrics.count("duplicatePaths");
        attemptedPaths.add(pathKey);
        const scoped = profile ? { ...network, mocks: [...network.mocks, ...profile.getMocks],
          graphqlMocks: [...profile.mocks, ...network.graphqlMocks] } : network;
        const required = profile ? { ...profile.required, ...detailReads } : undefined;
        const witness = conditions.get(documentUrl(url).href)?.witness;
        const args: Parameters<typeof capturePage> = [browser, url, projectPath, scoped, viewport, pageReadiness, actions,
          deadline, witness ? {...environment, witness} : environment, profile?.expect ?? entry, required, onStep, expectedInitial];
        const reusable = isolatedExploration && !profile && !detailReads && !onStep && !expectedInitial &&
          !entry && !scenarios.length && !dataProfiles.length && !actions.some(a => "selector" in a || a.inputAction);
        const visit = await metrics.measure("visit", () => reusable ? graph.visit(args, from) : capturePage(...args));
        // 계획 없는 목록 비교에서는 지정한 모의 조회와 화면이 모두 해당 상태여야 프레임도 검증된다.
        if (!discovery && profile && !actions.length && visit.ok && visit.readiness.status === "ready") {
          const { variant, operations } = profile.report;
          // 보류와 오류는 capturePage가 지정한 조회의 실제 보류·실패 및 전용 표시를 확인했다.
          const matched = variant === "loading" || variant === "error" || visit.network.responses?.some(response => response.read === "graphql" && response.source === "generated-mock" &&
            response.operation === operations[0] && response.outcome === "ok" && response.collection === variant);
          const failure = visit.access === "role-required" ? "The app displayed a role restriction." :
            visit.access ? "The collection is behind a login gate." :
            !matchesEntry(profile.address, visit.url) ? "The data variant did not render at its planned URL." :
            !matched ? `The configured mock did not match the expected collection state (${variant}).` : undefined;
          if (failure) return { ...visit, readiness: { status: "condition-unmet" as const, reasons: [failure], timedOut: false } };
        }
        return visit;
      }

      function recordData(profile: DataCaptureProfile, visit: Awaited<ReturnType<typeof capturePage>>, endpoint?: Endpoint) {
        const { report } = profile;
        const matchingEntry = visit.ok && matchesEntry(profile.address, visit.url);
        const collections = visit.ok && visit.network.responses?.filter(({ operation, collection }) =>
          collection && operation && profile.required.operations.includes(operation));
        const empty = report.variant === "populated" && collections && collections.some(({ collection }) => collection === "empty") &&
          !collections.some(({ collection }) => collection === "populated");
        const verified = Boolean(matchingEntry && endpoint && visit.ok && !empty && ready(visit));
        report.status = verified ? "verified" : "incomplete";
        report.endpoint = endpoint;
        report.failure = verified ? undefined : !visit.ok ? visit.error.message : empty ?
          "The populated fixture rendered an empty collection." : !matchingEntry ?
          "The data variant did not render at its planned URL." : visit.readiness.reasons.join(" ") || "Capture budget reached.";
      }

      let timeLimited = false;
      let nodeLimited = false;
      function timeExpired() {
        return Date.now() >= (mode ? readinessDeadline(deadline) : deadline);
      }

      function reportLimit(limit: keyof ExplorationLimits, url: URL, stage: string, action?: string) {
        timeLimited ||= limit === "maxDurationMs";
        nodeLimited ||= limit === "maxNodes";
        const message = limit + " reached " + stage + ` (${nodeCount}/${limits.maxNodes} frames).`;
        diagnostics.push({ url: url.href, code: limit, message });
        if (action) skippedActions++;
        return message;
      }

      function noteLimitedDocument(url: URL, reason: string) {
        const key = documentUrl(url).href;
        limitedDocuments.add(key);
        failureReasons.set(key, reason);
      }

      /** 문서 방문, 자동 클릭, 시나리오가 같은 상태를 발견해도 저장과 프레임 차감은 한 번만 한다. */
      async function storeVisit(visit: Visit, analyzed: AnalyzedElements, stage: string, label?: string, requested = visit.url,
        dataVariant?: DataReport["variant"]) {
        const { url, title } = visit;
        const address = documentUrl(url).href;
        const { key, route, ...fields } = screenIdentity(url, title);
        const previous = groupedScreens.get(key);
        const instance = previous?.instances.find((item) => routeLocation(new URL(item.url)).pathname === routeLocation(url).pathname);
        const identity = JSON.stringify([captureIdentity(visit), dataVariant === "populated" ? undefined : dataVariant]);
        // 같은 날짜가 보이더라도 직접 진입과 날짜를 지정한 이동의 주소가 다르면 재생 출발점도 다르다.
        const existing = instance?.states.find((item) => item.fingerprint === identity &&
          documentUrl(stateAddress(new URL(item.url))).href === documentUrl(stateAddress(url)).href);
        if (existing) {
          metrics.count("duplicateFrames");
          // 같은 주소와 화면에서 캐시 모의 요청만 발생해도 전환으로 세지 않는다. 사용한 대역의 이름은 남긴다.
          if (existing.network && visit.network.simulatedMutations?.length) {
            existing.network.simulatedMutations = [...new Set([...(existing.network.simulatedMutations ?? []), ...visit.network.simulatedMutations])];
          }
          // 재방문 시 저장한 PNG는 바뀌지 않는다. 같은 요소의 분석 결과만 갱신하고 두 이미지의 좌표는 보존한다.
          const saved = existing.elements;
          if (saved?.length === analyzed.length && analyzed.every((item, index) =>
            saved[index].id === item.id && saved[index].name === item.name && saved[index].sourceSelector === item.sourceSelector &&
            sameDeclaration(saved[index].source, item.source))) {
            existing.elements = analyzed.map(({ action, ...element }, index) => {
              const { bounds, viewportClip, fullBounds, fullPositionReason } = saved[index];
              return { ...element, bounds, viewportClip, fullBounds, fullPositionReason };
            });
          }
          savedUrls.add(address);
          return { endpoint: { screenId: previous!.id, instanceId: instance!.id, stateId: existing.id }, isNew: false };
        }
        const count = previous?.instances.reduce((total, item) => total + item.states.length - 1, 0) ?? 0;
        const limit = nodeCount >= limits.maxNodes ? "maxNodes" :
          instance && count >= limits.maxStatesPerScreen ? "maxStatesPerScreen" : undefined;
        if (limit) {
          const reason = reportLimit(limit, requested, stage, label);
          noteLimitedDocument(requested, reason);
          return;
        }

        const number = ++captureNumber;
        const endpoint = { screenId: previous?.id ?? `screen-${number}`, instanceId: instance?.id ?? `instance-${number}`,
          stateId: instance ? "state-" + Math.max(instance.states.length,
            ...instance.states.map(({ id }) => Number(id.match(/^state-(\d+)$/)?.[1] ?? 0) + 1)) : "initial" };
        const captures = await saveCapture(`captures/screen-${number}.png`, visit);
        const tokens = observed.get(endpoint.screenId) ?? new Set<string>();
        for (const token of visit.sourceTokens) tokens.add(token);
        if (tokens.size) observed.set(endpoint.screenId, tokens);
        const elements = analyzed.map(({ action, ...element }) => element);
        const state = { id: endpoint.stateId, url: url.href, label: instance ? label ?? (routeLocation(url).search || routeLocation(url).pathname) : undefined,
          renderedComponents: analyzeElements.publicTree(visit.renderedComponents, hybrid ? visit.siteTokens : undefined), simulations: visit.simulations,
          heading: visit.heading, overlay: visit.overlay, access: visit.access, fingerprint: identity, ...captures, elements, network: visit.network, readiness: visit.readiness, visual: visit.visual, dataVariant };
        const destination = instance ?? { id: endpoint.instanceId, url: url.href,
          params: route.status === "matched" ? route.params : undefined, initialStateId: endpoint.stateId, states: [] };
        destination.states.push(state);
        const screen = previous ?? { id: endpoint.screenId, ...fields, instances: [] };
        if (!instance) screen.instances.push(destination);
        if (!previous) {
          screens.push(screen);
          groupedScreens.set(key, screen);
        }
        nodeCount++;
        if (ready(visit)) graph.reached.add(address);
        savedUrls.add(address);
        if (!planned.size) reportCapture();
        return { endpoint, isNew: true };
      }

      function ready(visit: Visit) {
        return !visit.access && visit.readiness.status === "ready" && visit.network.missingRequired.length === 0;
      }

      function diagnoseVisit(visit: Visit) {
        for (const hop of visit.redirects) {
          diagnostics.push({ url: hop.from, destination: hop.to, code: "redirect", message: "HTTP " + hop.status + " redirected this document." });
        }
        if (visit.readiness.status !== "ready") {
          diagnostics.push({ url: visit.url.href, code: visit.readiness.status, message: visit.readiness.reasons.join(" ") });
        }
        if (visit.access === "role-required") diagnostics.push({ url: visit.url.origin + routeLocation(visit.url).pathname,
          code: "role-required", message: "The app displayed a role restriction." });
        else if (visit.access) diagnostics.push({ url: visit.requested.origin + routeLocation(visit.requested).pathname, code: "auth-required", message: storageState ?
          "The restored test session reached a login gate." : "The guest capture shows the application's login gate." });
        if (visit.partialCollection) diagnostics.push({ url: visit.url.href,
          message: "The DOM exposes only part of the list. Unrendered items were not collected by bounded scrolling." });
      }

      function collectLinks(visit: Visit, endpoint: Endpoint, elements: ScreenElement[], root: string, depth: number, expandBranch = expand) {
        rememberNavigation({ ...visit.navigation, links: visit.navigation.links.filter(({ elementId }) =>
          !elements.find(({ id }) => id === elementId)?.directBlocked) });
        const links = isolatedExploration ? [] : eligibleLinks(visit.links, elements).filter(inScope);
        const complete = ready(visit);
        const record = { endpoint, links, complete: complete && visit.redirects.length === 0,
          navigationLinks: describeLinks(endpoint, links, elements) };
        visits.push(record);
        if (complete && expandBranch) links.forEach((link) =>
          enqueueDocument(link, depth ? phase.deeper + depth : phase.rootLink, root, depth + 1));
        return record;
      }

      /** 하위 화면의 활성 탭도 부모로 이동할 수 있다. 시작 주소와 탭 링크가 모두 등록된 경우에만 재생한다. */
      function verifyEntryTabs(url: URL, visit: Visit, analyzed: AnalyzedElements) {
        if (!expand || discovery || !navigation?.verifyFromEntries || !navigation.verifyTabs) return;
        const key = documentUrl(url).href;
        if (!starts.has(key) || navigation.verifyTabs.some(tab => documentUrl(new URL(tab.startUrl, origin)).href === key)) return;
        const startUrl = localEntryPath(url);
        for (const tab of navigation.verifyTabs) {
          const target = new URL(tab.href, origin);
          const link = visit.navigation.links.find(link => link.reachable && link.url === target.href);
          const element = link && analyzed.find(item => item.id === link.elementId);
          // 별도 핸들러가 있는 링크는 프로젝트에서 지정한 메뉴의 소스를 확인할 수 있을 때만 시도한다.
          if (!element || element.href !== target.href || element.unverified === "safety" ||
              element.directBlocked && (!navigation.selector || !element.source || element.handler ||
                !analyzeElements.conditionalRouterLink(visit.elements.find(item => item.id === element.id)?.token))) continue;
          if (!starts.has(documentUrl(new URL(tab.startUrl, origin)).href) || !inScope(target) ||
              documentUrl(target).href === key ||
              [...scenarios, ...entryTabs].some(s => s.startUrl === startUrl && s.steps[0].expect.primaryTab &&
                s.steps[0].expect.url === tab.href)) continue;
          const selector = ':is(nav,[role=navigation],[role=tablist]) a[href=' + JSON.stringify(tab.href) + ']';
          const scenario = { startUrl, name: startUrl + ' → ' + tab.startUrl, steps: [{ label: tab.startUrl,
            selector, expect: { url: tab.href, primaryTab: true, passiveRouterLink: element.directBlocked, visible: [selector + '[aria-current=page]'] } }] };
          entryTabs.push(scenario);
          enqueueScenario(scenario, url);
        }
      }

      /** 중복 문서 작업은 한 번만 실행한다. 대기 중 메인 탭으로 확인되면 링크 탐색보다 앞으로 이동한다. */
      const conditions = new Map<string, NonNullable<ReturnType<NonNullable<typeof evidence>["defaultEntry"]>> &
        { witness?: NonNullable<Parameters<typeof capturePage>[8]>["witness"] }>();
      function enqueueDocument(url: URL, priority: number, root: string, depth: number) {
        if (!inScope(url)) return;
        const key = rememberUrl(url);
        if (visitedDocuments.has(key) || (pendingDocuments.get(key) ?? Infinity) <= priority) return;
        pendingDocuments.set(key, priority);
        queue.add(priority, root, async () => {
          if (pendingDocuments.get(key) !== priority) return;
          pendingDocuments.delete(key);
          visitedDocuments.add(key);
          const limit = timeExpired() ? "maxDurationMs" : nodeCount >= limits.maxNodes && !savedUrls.has(key) ? "maxNodes" : undefined;
          const stage = priority === phase.start ? "starting URL" : priority === phase.root ? "main navigation root" :
            priority === phase.entry ? "configured entry" : "linked screen";
          const profile = populations.get(key);
          if (limit) {
            const reason = reportLimit(limit, url, "before visiting " + stage);
            noteLimitedDocument(url, reason);
            if (profile?.required.collection) profile.report.failure = reason;
            return;
          }
          const visit = await visitPage(url, [], entryExpectations.get(key));
          if (!visit.ok) {
            if (profile) recordData(profile, visit);
            failureReasons.set(key, visit.error.message);
            failures.push(visit.error);
            diagnostics.push({ url: url.href, message: visit.error.message, code: visit.code, network: visit.network });
            if (timeExpired()) noteLimitedDocument(url, reportLimit("maxDurationMs", url, "while capturing " + stage));
            reportCapture();
            return;
          }
          if (!inScope(visit.url)) {
            const message = "The document redirected outside this tab run.";
            failureReasons.set(key, message);
            diagnostics.push({ url: url.href, message, code: "blocked", network: visit.network });
            reportCapture();
            return;
          }

          // 쿼리가 빠진 주소는 독립 진입이다. 실제 컴포넌트와 데이터 준비를 다시 확인한다.
          const condition = conditions.get(key);
          if (condition && (!ready(visit) || documentUrl(visit.url).href !== key ||
              !condition.matches(analyzeElements.publicTree(visit.renderedComponents, visit.siteTokens)) ||
              visit.network.responses?.some(r => r.outcome !== "ok" || r.source === "test-api"))) {
            diagnostics.push({url:key, code:"condition-unverified", message:"Default query state was not independently verified."});
            return;
          }
          const data = Boolean(profile) || hasData(visit);
          const analyzed = analyzeElements(visit.elements, visit.url, data);
          const elements = analyzed.map(({ action, ...element }) => element);
          diagnoseVisit(visit);
          const stored = await storeVisit(visit, analyzed, "before storing " + stage, undefined, url, profile?.report.variant);
          if (profile) recordData(profile, visit, stored?.endpoint);
          if (!stored) return;

          const expandBranch = expand || explore && stored.isNew;
          const record = collectLinks(visit, stored.endpoint, elements, root, depth, expandBranch);
          captured.set(key, record);
          // 리다이렉트와 생성 데이터의 최종 판정은 탐색 종료 시 다시 대조한다.
          if (matchesEntry(url, visit.url)) {
            if (record.complete && !visit.access) verifyEntryTabs(url, visit, analyzed);
            for (const id of directIds.get(key) ?? []) {
              recordTarget(id, record.complete ? "captured" : visit.access ? "blocked" : "incomplete",
                record.complete ? undefined : visit.readiness.reasons.join(" "), record.endpoint, profile?.report.targetId === id);
            }
          }
          if (planned.size) reportCapture();
          if (expandBranch) {
            enqueueActions(visit, stored.endpoint, analyzed, { root, initialUrl: url, depth, actions: [], stateDepth: 0, data, dataDepth: 0 });
          }
        });
      }

      /** 탭별 다음 행동을 대기열에 추가한다. 실제 재생 결과를 저장한 다음에만 해당 상태의 후속 행동을 예약한다. */
      function enqueueActions(visit: Visit, from: Endpoint, analyzed: AnalyzedElements, traversal: Traversal) {
        // 경로의 각 단계에서 실제 URL과 DOM을 확인한 후 선택한 요소 하나만 실행한다.
        // 하위 탐색이면 지정한 출발 상태에 도달한 뒤부터 기존 탐색 정책을 사용한다.
        const index = traversal.actions.length;
        const step = selection?.steps[index];
        const target = step ?? (index === selection?.steps.length ? selection.branch : undefined);
        const matches = !target || (documentUrl(visit.url).href === documentUrl(new URL(target.url)).href &&
          sourceFingerprint(target.identity) === visit.fingerprint);
        const share = graph.share(limits.maxNodes - nodeCount, limits.maxDataActionsPerFrame);
        let dataCount = 0;
        const unique = new Set<string>();
        const { initialUrl, detailReads, root: _root, ...prefix } = traversal;
        const path = { ...prefix, initialUrl: initialUrl.href, ...detailReads };
        const signature = eventConditions(path.initialUrl);
        // 정적 추론이 실패해도 격리된 환경에서 의미가 명확한 UI만 제한적으로 재생한다.
        const controls = new Map(visit.elements.map(control => [control.id, control]));
        const candidates: AnalyzedElements = !isolatedExploration ? analyzed : analyzed.map(item => {
          const control = controls.get(item.id);
          if ("reason" in item || item.action || !control?.probe || !control.token || !item.source || (item.unverified === "safety" && control.probe !== "link") ||
              item.callGraph?.nodes.some(node => node.kind === "api" || node.kind === "bridge") ||
              riskyProbe(item.name, item.href)) return item;
          const link = control.probe === "link";
          const action = { id: item.id, token: control.token, probe: control.probe, branch: control.branch,
            menuItem: control.menuItem, dataAction: link ? "route" as const : "state" as const,
            expectedUrl: link ? item.href : undefined };
          return { ...item, action };
        });
        const ordered = orderActions(candidates, scheduledSources, knownBranches);
        // 한 화면의 반복 위젯이 예산을 소진하기 전에 아직 방문하지 않은 목적지를 먼저 확인한다.
        if (isolatedExploration) {
          const targets = new Set<string>();
          const rank = new Map<string, number>();
          // 같은 목적지의 대표는 주 메뉴에서 먼저 고르고 선택된 분기는 미시도 분기 뒤에 둔다.
          const primaryFirst = [...ordered].sort((a, b) => Number(!!b.navigation) - Number(!!a.navigation));
          for (const item of primaryFirst) {
            const url = item.action?.expectedUrl;
            if (!url) {
              const branch = controls.get(item.id)?.branch;
              if (item.action?.menuItem === "current" || branch &&
                  /\["aria-(?:pressed|checked|selected)","true"\]/.test(branch)) rank.set(item.id, 5);
              continue;
            }
            const target = documentUrl(new URL(url)).href;
            const primary = item.navigation === "primary";
            rank.set(item.id, targets.has(target) ? 6 : graph.reached.has(target) ?
              (primary ? 2 : 4) : primary ? 0 : 1);
            targets.add(target);
          }
          ordered.sort((a, b) => (rank.get(a.id) ?? 3) - (rank.get(b.id) ?? 3));
        }
        for (const element of ordered) {
          const { action, name, id: elementId, bounds, skip, href, source, handler, directBlocked, unverified } = element;
          if (!bounds || !action && !href && !source && !handler) continue;
          const id = createHash("sha256").update(JSON.stringify([routeLocation(new URL(traversal.root)).pathname, from, elementId])).digest("hex").slice(0, 20);
          if (events.has(id)) continue;
          const expectedUrl = action?.expectedUrl ?? (href && new URL(href).origin === origin.origin ? href : undefined);
          const expected = source && [...plannedEdges.values()].filter((edge) => edge.source?.file === source.file && edge.source.line === source.line);
          const row: ExplorationEvent = { id, root: traversal.root, from, elementId, name, expectedUrl,
            expectedTarget: expected?.length === 1 ? expected[0].to : undefined, status: "discovered",
            requirements: [...(storageState ? ["Verified test session"] : []), ...(action?.dataAction ? ["Source-backed event and permitted read fixtures"] : [])] };
          events.set(id, row);
          if (!ready(visit)) {
            row.status = "blocked"; row.cause = visit.network.missingRequired.length ? "data" : "readiness";
            row.failureStage = visit.access ? "access" : visit.dataFailure || row.cause === "data" ? "data" : "loading";
            row.reason = visit.readiness.reasons.join(" ") || "The source screen was not ready.";
            row.recheck = { ...path, signature };
            continue;
          }
          if (!action) {
            if (!isolatedExploration && expectedUrl && !directBlocked) { row.recheck = { ...path, signature }; continue; }
            row.status = "blocked";
            row.reason = skip ?? "No safe source-backed replay was available.";
            row.cause = unverified === "analysis" && /scrolling|interaction cannot/.test(row.reason) ? "selector" : unverified ?? "unsupported";
            if (row.cause === "analysis" || row.cause === "selector") row.recheck = { ...path, signature };
            continue;
          }
          if (selection && (!matches || (step ? elementId !== step.id || name !== step.name : !selection.branch))) {
            row.reason = matches ? "Outside the selected actions." : "The recorded starting screen has changed.";
            row.cause = matches ? "scope" : "readiness";
            row.recheck = {...path, signature};
            continue;
          }
          const key = JSON.stringify([from, action.token, action.branch, action.expectedUrl,
            isolatedExploration ? action.id : undefined]);
          const dataAction = Boolean(action.dataAction);
          if (dataAction && (unique.has(key) || dataAttempts.has(key))) {
            row.status = "blocked";
            row.cause = "duplicate";
            row.reason = "A representative of this source event and data state is already queued.";
            continue;
          }
          if (dataAction && (!mode || limits.maxDataActionsPerFrame === 0) && dataCount >= limits.maxDataActionsPerFrame) {
            row.status = "blocked";
            row.cause = "budget";
            row.reason = "maxDataActionsPerFrame reached.";
            row.recheck = { ...path, signature };
            skippedActions++;
            continue;
          }
          if (dataAction) {
            // 빠른 탐색은 다른 화면의 첫 기회를 우선한다. 전체 탐색은 같은 깊이의
            // 미실행 동작을 더 일찍 회수한다. 두 모드 모두 대기 경로를 저장한다.
            if (mode) {
              const round = Math.floor(dataCount / share);
              const repeated = scheduledSources.has(action.token) && knownBranches.has(branchKey(action));
              row.queueRank = round * (mode === "fast" ? 2 : 1) + (repeated ? 2 : 0);
            }
            unique.add(key);
            scheduledSources.add(action.token);
            knownBranches.add(branchKey(action));
            dataCount++;
          }
          row.traversal = { ...path, fingerprint: visit.fingerprint, action };
          row.recheck = { ...path, signature };
          evidence?.hint(row, controls.get(elementId)?.hintRole, visit.url);
          scheduleEvent(row, visit.url, visit.heading);
        }
        if (isolatedExploration) graph.attach(visit, from, documentUrl(visit.url).href);
      }

      const freshReplay = new WeakSet<ExplorationEvent>();
      // 먼저 발견한 긴 경로 때문에 깊이 제한에 걸린 하위 동작을 복구한다. 성공·실패한 클릭은 건드리지 않는다.
      function shortenPending(endpoint: Endpoint, root: string, direct: Omit<EventTask, "action">) {
        const previous = new Set<string>();
        for (const source of events.values()) {
          const old = source.traversal;
          if (!old || source.root !== root || old.depth <= direct.depth || old.dataDepth <= direct.dataDepth ||
              source.from.screenId !== endpoint.screenId || source.from.instanceId !== endpoint.instanceId ||
              source.from.stateId !== endpoint.stateId) continue;
          const key = JSON.stringify(old.actions);
          if (previous.has(key)) continue;
          previous.add(key);
          for (const candidate of events.values()) {
            const work = candidate.traversal;
            const blocked = candidate.status === "blocked" && candidate.cause === "budget" &&
              work?.action.dataAction && work.dataDepth >= limits.maxDataDepth;
            if (!work || candidate.root !== root || !(blocked || candidate.status === "discovered" && graph.waiting(candidate))) continue;
            const shorter = shortenGoalPath(old, direct, work);
            if (!shorter || blocked && shorter.dataDepth >= limits.maxDataDepth) continue;
            const frame = screens.find(s=>s.id===candidate.from.screenId)?.instances.find(i=>i.id===candidate.from.instanceId)
              ?.states.find(s=>s.id===candidate.from.stateId);
            if (!frame) continue;
            candidate.traversal = shorter;
            if (candidate.recheck) Object.assign(candidate.recheck, {
              actions:shorter.actions, depth:shorter.depth, dataDepth:shorter.dataDepth
            });
            freshReplay.add(candidate);
            metrics.count("shorterPaths");
            if (blocked) {
              const control = frame.elements?.find(e=>e.id===candidate.elementId);
              if (control && control.skip===candidate.reason) control.skip=undefined;
              candidate.status="discovered";
              candidate.cause=candidate.reason=undefined;
              scheduleEvent(candidate,new URL(frame.url),frame.heading);
            }
          }
        }
      }

      /** 저장된 재생 경로에도 실시간 이벤트와 동일한 검사를 적용한다. */
      function scheduleEvent(row: ExplorationEvent, url: URL, heading?: string) {
          const work: EventTask | undefined = row.traversal;
          if (!work) return;
          const { from, name } = row;
          const { action, initialUrl, fingerprint, detailStep, detailOperations, ...path } = work;
          const traversal: Traversal = { ...path, root: row.root, initialUrl: new URL(initialUrl),
            detailReads: detailOperations && { detailOperations, detailStep } };
          const screen = screens.find(({ id }) => id === from.screenId);
          const state = screen?.instances.find(({ id }) => id === from.instanceId)?.states.find(({ id }) => id === from.stateId);
          if (!screen || !state) return;
          const element = state.elements?.find(({ id }) => id === action.id);
          const key = JSON.stringify([from, action.token, action.branch, action.expectedUrl,
            isolatedExploration ? action.id : undefined]);
          const dataAction = Boolean(action.dataAction);
          const navigates = Boolean(action.expectedUrl) || action.dataAction === "route";
          const priority = isolatedExploration ? actionPriority(traversal.depth, navigates) :
            dataAction ? actionPriority(Math.min(traversal.dataDepth, 1), navigates) :
            actionPriority(traversal.depth, navigates);
          const destination = action.expectedUrl ? new URL(action.expectedUrl) : undefined;
          if (destination && !inScope(destination)) {
            row.status = "blocked"; row.cause = "scope"; row.recheck = undefined;
            row.reason = "The action leads outside the requested root scope.";
            return;
          }
          // 고정된 깊이 제약은 새 시간 구간에도 바뀌지 않는다. 실행할 수 없는 경로가
          // 대기열과 체크포인트에서 미실행 동작으로 계속 집계되지 않도록 분리한다.
          const depthLimit = dataAction && traversal.dataDepth >= limits.maxDataDepth ? "maxDataDepth" :
            !navigates && traversal.stateDepth >= limits.maxStateDepth ? "maxStateDepth" : undefined;
          if (mode && depthLimit && !graph.observed(from, action.id)) {
            row.status = "blocked";
            row.cause = "budget";
            row.reason = reportLimit(depthLimit, url, "before scheduling " + name, name);
            if (element) element.skip = row.reason;
            return;
          }
          const execute = async (commit?: Promise<void>, visited?: () => void) => {
            // 이전 실행 결과 파일은 그대로 두고, 현재 시도에는 새 관측만 연결한다.
            delete row.outcome;
            const observed = graph.observed(from, action.id);
            if (observed) { metrics.count("reusedEvents"); row.status = "verified"; row.to = observed; row.recheck = undefined; return; }
            if (dataAction && dataAttempts.has(key)) {
              row.status = "blocked"; row.cause = "duplicate"; row.reason = "A representative was already attempted."; row.recheck = undefined; return;
            }
            const additionalStates = screen.instances.reduce((sum, item) => sum + item.states.length - 1, 0);
            const limit = timeExpired() ? "maxDurationMs" :
              nodeCount >= limits.maxNodes && (!destination || !savedUrls.has(documentUrl(destination).href)) ? "maxNodes" :
              depthLimit ? depthLimit :
              !navigates && additionalStates >= limits.maxStatesPerScreen ? "maxStatesPerScreen" : undefined;
            if (limit) {
              const stage = traversal.depth ? "deep action" : destination ? "root navigation" : "root UI state";
              const reason = reportLimit(limit, url, "before exploring " + stage + " · " + name, name);
              row.status = limit === "maxDurationMs" || limit === "maxNodes" ? "deferred" : "blocked";
              row.cause = "budget";
              row.reason = reason;
              if (element) element.skip = reason;
              if (destination && !savedUrls.has(documentUrl(destination).href)) {
                describeLinks(from, [destination], element ? [{ ...element, href: destination.href, name }] : []);
                noteLimitedDocument(destination, reason);
              }
              return;
            }

            if (freshReplay.has(row) && row.traversal) {
              const { actions, depth, dataDepth } = row.traversal;
              Object.assign(traversal, { actions, depth, dataDepth });
            }
            if (dataAction) dataAttempts.add(key);
            const actions = [...traversal.actions, { ...action, before: fingerprint, beforeUrl: documentUrl(url).href }];
            const entry = traversal.data ? entryExpectations.get(documentUrl(traversal.initialUrl).href) : undefined;
            const replay = await visitPage(traversal.initialUrl, actions, entry,
              undefined, traversal.detailReads, undefined, undefined, freshReplay.has(row) ? undefined : from);
            visited?.();
            await commit;
            if (replay.ok && !inScope(replay.url)) {
              if (element) element.skip = "The action opened a route outside this tab run.";
              row.status = "blocked"; row.cause = "scope"; row.reason = "The action opened a route outside the requested scope."; row.recheck = undefined;
              return;
            }
            if (!replay.ok || (!dataAction && !destination && replay.url.href !== url.href)) {
              row.status = timeExpired() ? "deferred" : "failed";
              row.cause = replay.ok ? "readiness" : replay.cause;
              row.failureStage = replay.ok ? "interaction" : replay.failureStage;
              if (row.cause === "safety") row.recheck = undefined;
              row.reason = replay.ok ? "The action left its verified screen." : replay.error.message;
              if (element) element.skip = replay.ok ? "The action left its verified screen." : replay.error.message;
              if (dataAction && element?.skip) diagnostics.push({ url: traversal.initialUrl.href, code: "data-action", message: name + ": " + element.skip,
                network: replay.network });
              if (timeExpired()) reportLimit("maxDurationMs", url, "while exploring " + name, name);
              return;
            }
            evidence?.observe(row,replay.execution);
            const data = traversal.data || hasData(replay);
            const analysis = analyzeElements(replay.elements, replay.url, data);
            if (!ready(replay)) {
              const reason = replay.readiness.reasons.join(" ") || "The follow-up did not complete.";
              if (!timeExpired() && replay.readiness.reasons.length === 1 && replay.readiness.reasons[0] === "The click did not produce a distinct screen state.") {
                row.status = "unchanged"; row.reason = reason; row.recheck = undefined;
                return;
              }
              row.status = timeExpired() ? "deferred" : "failed"; row.reason = reason;
              row.cause = replay.missingFollowUp.length || replay.network.missingRequired.length ? "data" : "readiness";
              row.failureStage = replay.access ? "access" : row.cause === "data" || replay.dataFailure ? "data" :
                timeExpired() ? "timeout" : replay.actionFailure ? "interaction" : "loading";
              if (element) element.skip = reason;
              // 단일 UI 클릭의 로딩·오류 프레임을 진단 자료로 남기고, 검증된 전이에는 포함하지 않는다.
              if (!dataAction && !replay.access) await storeVisit(replay, analysis, "before saving incomplete action · " + name, name);
              diagnostics.push({ url: traversal.initialUrl.href, code: "data-action", message: name + ": " + reason, network: replay.network });
              for (const read of new Set(replay.missingFollowUp)) {
                diagnostics.push({ url: traversal.initialUrl.href, code: "data-dependency", message: read });
              }
              return;
            }
            // 실제 클릭 후 준비된 도착 상태의 증거는 PNG 저장 여부와 무관하다.
            // 세션이나 읽기 오류, 동일 화면, 단순 핸들러 진입은 증거를 만들지 않는다.
            const changed = documentUrl(stateAddress(replay.url)).href !== documentUrl(stateAddress(url)).href ||
              replay.fingerprint !== fingerprint;
            if (hybrid && element && changed && !action.inputAction && !replay.network.renderFailures?.length &&
                !replay.missingFollowUp.length && !replay.dataFailure && !replay.actionFailure &&
                replay.url.origin === url.origin && replay.privateDestination === false) {
              row.outcome = {
                url: replay.url.href, heading: replay.heading, overlay: replay.overlay,
                fingerprint: replay.fingerprint, readiness: replay.readiness,
                network: { missingRequired: [], renderFailures: [] },
                elements: analysis.filter(e => e.bounds).map(({ id, name, bounds, source }) => ({ id, name, bounds, source })),
              };
            }
            const stored = await storeVisit(replay, analysis, "before storing action · " + name, name);
            // 이미 저장한 정점은 같은 증거를 중복 직렬화하지 않는다.
            if (stored)
              delete row.outcome;
            if (!stored) {
              row.status = nodeCount >= limits.maxNodes || timeExpired() ? "deferred" : "blocked";
              row.cause = "budget";
              row.reason = "The destination frame could not be saved within the capture budget.";
              if (destination) describeLinks(from, [destination], element ? [{ ...element, href: destination.href, name }] : []);
              return;
            }
            const changedRoute = navigates || action.probe === "widget" && routeLocation(replay.url).pathname !== routeLocation(url).pathname;
            if (ready(replay) && (stored.endpoint.screenId !== from.screenId || stored.endpoint.instanceId !== from.instanceId || stored.endpoint.stateId !== from.stateId)) {
              const dataEvent = changedRoute ? "route" : replay.dataRead || Boolean(replay.heading && replay.heading !== heading) ||
                replay.overlay !== state.overlay && Boolean(replay.overlay) ? "detail" : "state";
              recordClick({ from, to: stored.endpoint, trigger: "element-click", elementId: action.id, label: name, dataEvent });
              row.status = "verified"; row.to = stored.endpoint;
              row.cause = stored.isNew ? undefined : "duplicate";
              row.reason = stored.isNew ? undefined : "The destination was already captured.";
            } else {
              row.status = "unchanged"; row.reason = "No distinct state was observed.";
            }
            row.recheck = undefined;
            evidence?.complete(row);
            goals?.complete(row, screens.find(s=>s.id===stored.endpoint.screenId)?.instances.find(i=>i.id===stored.endpoint.instanceId)?.states.find(s=>s.id===stored.endpoint.stateId));
            if (!stored.isNew) {
              if (goals && mode && row.status==="verified" && !traversal.detailReads && !dataProfiles.length && !scenarios.length) {
                shortenPending(stored.endpoint, traversal.root, { initialUrl:traversal.initialUrl.href, actions,
                  depth:traversal.depth+1, data, dataDepth:traversal.dataDepth+Number(dataAction),
                  stateDepth:changedRoute ? 0 : traversal.stateDepth+1, fingerprint:replay.fingerprint });
              }
              return;
            }
            graph.funded.add(traversal.root);
            diagnoseVisit(replay);
            const depth = traversal.depth + 1;
            const reached = collectLinks(replay, stored.endpoint, analysis.map(({ action, ...item }) => item), traversal.root, depth, explore);
            const reachedUrl = documentUrl(replay.url).href;
            if (reached.complete && reachedUrl !== documentUrl(url).href && !captured.get(reachedUrl)?.complete) captured.set(reachedUrl, reached);
            if (ready(replay)) {
              enqueueActions(replay, stored.endpoint, analysis,
                { ...traversal, actions, depth, data, dataDepth: traversal.dataDepth + Number(dataAction),
                  stateDepth: changedRoute ? 0 : traversal.stateDepth + 1 });
            }
          };
          if (isolatedExploration) {
            const base = traversal.depth * 2 + (navigates ? 0 : 1) + (row.queueRank ?? 0);
            const suggested = evidence?.bind(row,state,base) ?? base;
            const planned = goals?.bind(row,state,base) ?? base;
            const rank = row.runtime?.hinted ? Math.min(suggested,planned) : planned;
            const run: typeof execute = goals ? async (...args) => {
              try { await execute(...args); } finally { goals.complete(row); }
            } : execute;
            if (!graph.add(row, run, rank, destination && documentUrl(destination).href)) {
              goals?.complete(row);
              row.status = "blocked";
              row.cause = "duplicate";
              row.reason = "The same control at this state already has a replay path.";
              row.recheck = undefined;
            }
          } else queue.add(priority, traversal.root, execute);
      }

      type SourceFrame = { url: string; fingerprint: string };
      const verifiedPrefixes = new Map<string, { from: Endpoint; to: Endpoint; elementId?: string; sourceFrame: SourceFrame }>();
      const attemptedPrefixes = new Set<string>();

      /** 독립 경로는 격리하되 동일 입력의 검증된 선행 단계와 연속 시나리오의 상태는 재사용한다. */
      function enqueueScenario(scenario: CaptureScenario, url: URL, index = 0, from?: Endpoint, allowContinuous = true) {
        const first = scenario.steps[index];
        if (!first) return;
        const root = documentUrl(url).href;
        const profile = populations.get(root);
        const detailReads = scenario.id ? profile?.scenarioIds?.get(scenario.id) : undefined;
        // 자동 보완으로 추가한 마지막 클릭은 일반 재생의 결과를 빌리지 않고 도착 조건의 변화를 검증한다.
        const recovered = /^observed-[a-f0-9]{20}$/.test(scenario.id ?? "");
        const actions = scenario.steps.map((step, i) => recovered && i === scenario.steps.length - 1 ?
          { ...step, recoveredEntry: true } : step);
        function prefixKey(end: number) {
          return JSON.stringify([url.href, eventConditions(url.href), detailReads, recovered && end === actions.length - 1,
            actions.slice(0, end + 1).map(({ selector, expect, requiredOperations }) => [selector,
              expect, [...requiredOperations ?? []].sort()])]);
        }
        const generatedScenario = detailReads !== undefined;
        const priority = first.transitionId || generatedScenario || !discovery ? phase.planned : actionPriority(index, Boolean(first.expect.url));
        queue.add(priority, root, async () => {
          const start = captured.get(root);
          let previous = from ?? (start?.complete ? start.endpoint : undefined);
          let current = index;
          let stopped = false;
          function diagnose(reason: string, status: "blocked" | "incomplete" = "incomplete", endpoint?: Endpoint, network?: Visit["network"]) {
            const step = scenario.steps[current];
            diagnostics.push({ url: url.href, code: "scenario-step", message: scenario.name + " · " + step.label + ": " + reason, network });
            if (scenario.id) failedScenarios.set(scenario.id, reason);
            recordTarget(step.targetId, status, reason, endpoint);
            if (step.targetId) reportCapture();
            recordTransition(step.transitionId, status === "blocked" ? "blocked" : "failed", reason);
            for (const later of scenario.steps.slice(current + 1)) {
              recordTransition(later.transitionId, "blocked", "An earlier step failed: " + step.label);
            }
            stopped = true;
          }
          function record(from: Endpoint, to: Endpoint, elementId?: string) {
            const step = scenario.steps[current];
            verifiedSteps.add(step);
            if (!generatedScenario || step.targetId !== profile?.report.targetId) recordTarget(step.targetId, "captured", undefined, to);
            if (step.targetId) reportCapture();
            recordTransition(step.transitionId, "verified");
            recordClick({ from, to, trigger: "scenario-click", elementId,
              scenario: scenario.name, label: step.label, transitionId: step.transitionId });
          }
          if (!previous) {
            diagnostics.push({ url: url.href, code: "scenario-start-incomplete", message: scenario.name + " could not start because its screen was incomplete." });
            if (scenario.id) diagnose(failureReasons.get(root) ?? "The scenario entry screen was incomplete.", "blocked");
            return;
          }
          const key = prefixKey(current);
          const saved = verifiedPrefixes.get(key);
          if (saved && JSON.stringify(saved.from) === JSON.stringify(previous)) {
            metrics.count("duplicateReplaysAvoided");
            record(previous, saved.to, saved.elementId);
            enqueueScenario(scenario, url, current + 1, saved.to);
            return;
          }
          if (timeExpired()) {
            const reason = reportLimit("maxDurationMs", url, "before exploring " + scenario.name + " · " + first.label, first.label);
            if (scenario.id) diagnose(reason, "blocked");
            const destination = first.expect.url && URL.parse(first.expect.url, url);
            if (destination && destination.origin === url.origin) noteLimitedDocument(destination, reason);
            return;
          }
          async function accept(visit: Visit) {
            const step = scenario.steps[current];
            if (!inScope(visit.url)) { diagnose("The scenario opened a route outside this tab run.", "blocked", undefined, visit.network); return false; }
            const source = screens.find(s => s.id === previous?.screenId)?.instances.find(i => i.id === previous?.instanceId)
              ?.states.find(s => s.id === previous?.stateId);
            const clicked = visit.clickedControl;
            const item = clicked && source?.elements?.[clicked.index];
            // 가린 이름과 DOM 순번이 같아도 재생한 부모 버튼의 선언이 달라지면 연결하지 않는다.
            const parent = clicked?.maskedParentToken ? analyzeElements.parentLocation(clicked.maskedParentToken) : undefined;
            const matches = clicked?.token ? item?.sourceSelector === `[${sourceAttribute}="${clicked.token}"]:visible` :
              (!clicked?.maskedParentToken || !!parent) && sameDeclaration(parent, item?.source);
            const elementId = clicked && item && matches && item.name === clicked.name ? item.id : undefined;
            if (!elementId) {
              diagnose("The clicked control did not match the captured source frame.");
              return false;
            }
            const data = Boolean(profile) || hasData(visit);
            const analysis = analyzeElements(visit.elements, visit.url, data);
            const stored = await storeVisit(visit, analysis, "before storing scenario · " + scenario.name + " · " + step.label, step.label);
            if (!stored) { diagnose(failureReasons.get(documentUrl(visit.url).href) ?? "Capture budget reached.", "blocked", undefined, visit.network); return false; }
            if (stored.isNew) {
              diagnoseVisit(visit);
              collectLinks(visit, stored.endpoint, analysis.map(({ action, ...element }) => element), root, current + 1, explore);
            }
            if (!ready(visit)) { diagnose(visit.readiness.reasons.join(" "), visit.access ? "blocked" : "incomplete", stored.endpoint, visit.network); return false; }
            const to = stored.endpoint;
            if (!previous || previous.instanceId === to.instanceId && previous.stateId === to.stateId) {
              diagnose("The click did not produce a distinct screen state.", "incomplete", undefined, visit.network); return false;
            }
            record(previous, to, elementId);
            verifiedPrefixes.set(prefixKey(current), { from: previous, to, elementId, sourceFrame: replaySteps[current].sourceFrame! });
            if (explore && stored.isNew) enqueueActions(visit, to, analysis, { root, initialUrl: url,
              actions: replaySteps.slice(0, current + 1), depth: current + 1, stateDepth: 0, data, dataDepth: 0, detailReads });
            previous = to;
            current++;
            return true;
          }
          const before = screens.find(({ id }) => id === previous?.screenId)?.instances
            .find(({ id }) => id === previous?.instanceId)?.states.find(({ id }) => id === previous?.stateId);
          const startingFingerprint = sourceFingerprint(before?.fingerprint);
          if (!before || !startingFingerprint) {
            diagnose("Missing source frame fingerprint. Capture the entry again.");
            return;
          }
          // 공통 구간을 다시 누를 때도 앞에서 확인한 각 단계의 주소와 활성 DOM을 대조한다.
          const replaySteps = actions.map((step, i) => ({ ...step,
            sourceFrame: i < index ? verifiedPrefixes.get(prefixKey(i))?.sourceFrame : undefined }));
          if (replaySteps.slice(0, index).some(step => !step.sourceFrame)) {
            diagnose("Missing verified source for an earlier step.");
            return;
          }
          replaySteps[index].sourceFrame = { url: documentUrl(new URL(before.url)).href, fingerprint: startingFingerprint };
          const continuous = allowContinuous && Boolean(startingFingerprint) && index === 0 && scenario.steps.length > 1;
          if (attemptedPrefixes.has(key)) metrics.count("duplicateReplayAttempts");
          attemptedPrefixes.add(key);
          const visit = await visitPage(url, continuous ? replaySteps : replaySteps.slice(0, index + 1),
            undefined, profile, detailReads, continuous ? async (frame) => {
              const accepted = await accept(frame);
              if (accepted) {
                metrics.count("continuousSteps");
                const next = replaySteps[current];
                if (next) next.sourceFrame = { url: documentUrl(frame.url).href, fingerprint: frame.fingerprint };
                if (timeExpired() || nodeCount >= limits.maxNodes) {
                  stopped = true;
                  if (current < scenario.steps.length) enqueueScenario(scenario, url, current, previous);
                  return false;
                }
              }
              return accepted;
            } : undefined, continuous ? startingFingerprint : undefined);
          if (stopped) return;
          if (!visit.ok) {
            // 연속 재생에서 상태가 달라졌다면 저장된 출발 경로를 격리 환경에서 한 번 복원한다.
            if (continuous && (current > index || visit.cause === "readiness") && !timeExpired()) {
              metrics.count("isolatedFallbacks");
              enqueueScenario(scenario, url, current, previous, false);
              return;
            }
            diagnose(visit.error.message, "incomplete", undefined, visit.network);
            if (timeExpired()) reportLimit("maxDurationMs", url, "while exploring " + scenario.name, first.label);
            return;
          }
          if (await accept(visit)) enqueueScenario(scenario, url, current, previous);
        });
      }

      /** 갱신된 조건으로 부모 경로만 재생한 뒤 DOM과 소스에 맞춰 실행 자격을 다시 계산한다. */
      function enqueueRecheck(root: string, rows: ExplorationEvent[], work: Recheck) {
        const { initialUrl, detailStep, detailOperations, signature: _signature, ...prefix } = work;
        const url = new URL(initialUrl);
        const signature = eventConditions(initialUrl);
        const detailReads = detailOperations && { detailOperations, detailStep };
        queue.add(phase.deeper + prefix.depth, root, async () => {
          if (timeExpired()) return;
          const replay = await visitPage(url, prefix.actions, entryExpectations.get(documentUrl(url).href), undefined, detailReads);
          for (const row of rows) if (row.recheck) row.recheck.signature = signature;
          if (!replay.ok || !ready(replay) || !inScope(replay.url)) return;
          const data = prefix.data || hasData(replay);
          const analysis = analyzeElements(replay.elements, replay.url, data);
          const stored = await storeVisit(replay, analysis, "before reviewing revised event conditions");
          if (!stored) return;
          for (const row of rows) if (stored.endpoint.screenId === row.from.screenId && stored.endpoint.instanceId === row.from.instanceId && stored.endpoint.stateId === row.from.stateId) events.delete(row.id);
          collectLinks(replay, stored.endpoint, analysis, root, prefix.depth, true);
          enqueueActions(replay, stored.endpoint, analysis, { ...prefix, initialUrl: url, root, data, detailReads });
        });
      }

      // 기존 프레임의 식별자와 그래프 관찰을 유지해 새 캡처에서도 같은 도착 상태를 참조할 수 있게 한다.
      if (reuse) {
        for (const screen of reuse.run.screens) {
          const first = screen.instances[0].states[0];
          const identity = screenIdentity(new URL(first.url), screen.title);
          if (groupedScreens.has(identity.key)) continue;
          screens.push(screen);
          const tokens = reuse.run.componentGraph?.sourceTokens?.[screen.id];
          if (tokens?.length) observed.set(screen.id, new Set(tokens));
          groupedScreens.set(identity.key, screen);
          for (const instance of screen.instances) for (const state of instance.states) {
            const endpoint = { screenId: screen.id, instanceId: instance.id, stateId: state.id };
            for (const image of [state.capture, state.fullCapture]) if (image) {
              await copyFile(join(reuse.directory, image.file), join(directory, image.file));
              captureNumber = Math.max(captureNumber, Number(image.file.match(/screen-(\d+)/)?.[1] ?? 0));
            }
            nodeCount++;
            const url = new URL(state.url);
            const key = rememberUrl(url);
            savedUrls.add(key);
            const elements = state.elements ?? [];
            const links = isolatedExploration ? [] : eligibleLinks(elements.flatMap(({ href }) => {
              const link = href && URL.parse(href);
              return link && link.origin === origin.origin ? [link] : [];
            }), elements);
            const complete = !state.access && state.readiness?.status === "ready" && !state.network?.missingRequired.length;
            const record = { endpoint, links, complete, navigationLinks: describeLinks(endpoint, links, elements) };
            visits.push(record);
            if (complete) graph.reached.add(key);
            if (state.id !== instance.initialStateId) continue;
            captured.set(key, record);
            const requiresDocument = reuse.checkpoint && (populations.has(key) ||
              navigation?.verifyFromEntries && navigation.verifyTabs?.length && starts.has(key));
            if (complete && !requiresDocument && (reuse.checkpoint || !explore || reuse.run.exploration?.events?.some(({ from }) =>
              from.screenId === endpoint.screenId && from.instanceId === endpoint.instanceId && from.stateId === endpoint.stateId))) {
              visitedDocuments.add(key);
            }
          }
        }
        const has = ({ screenId, instanceId, stateId }: Endpoint) => screens.some((screen) => screen.id === screenId &&
          screen.instances.some((instance) => instance.id === instanceId && instance.states.some(({ id }) => id === stateId)));
        for (const item of reuse.run.transitions) {
          // 직접 링크는 보존한 DOM과 새 도착 화면을 대조해 아래에서 다시 계산한다.
          if (item.trigger === "direct-url" || !has(item.from) || !has(item.to) || item.transitionId && !plannedEdges.has(item.transitionId)) continue;
          recordClick(item);
          recordTransition(item.transitionId, "verified");
        }
        for (const target of reuse.run.discovery?.targets ?? []) {
          if (target.status === "captured" && target.endpoint && has(target.endpoint)) recordTarget(target.id, target.status, target.reason, target.endpoint);
        }
        const revised = new Map<string, { root: string; rows: ExplorationEvent[]; work: Recheck }>();
        if (explore) for (const row of reuse.run.exploration?.events ?? []) {
          if (!has(row.from) || row.to && !has(row.to) || !inScope(new URL(row.root))) continue;
          events.set(row.id, row);
          if (evidence && row.status==="verified" && row.runtime?.entered) {
            const frame=screens.find(s=>s.id===row.from.screenId)?.instances.find(i=>i.id===row.from.instanceId)?.states.find(f=>f.id===row.from.stateId);
            if(frame)evidence.bind(row,frame,0);
          }
          const prior = row.traversal?.action;
          if (reuse.checkpoint && prior?.dataAction) {
            scheduledSources.add(prior.token);
            knownBranches.add(branchKey(prior));
          }
          if (row.status === "deferred" && row.traversal && inScope(new URL(row.traversal.initialUrl))) {
            const state = screens.find(({ id }) => id === row.from.screenId)?.instances.find(({ id }) => id === row.from.instanceId)
              ?.states.find(({ id }) => id === row.from.stateId);
            if (state) {
              const control = state.elements?.find(item => item.id === row.elementId);
              if (control && control.skip === row.reason) control.skip = undefined;
              row.status = "discovered";
              row.cause = row.reason = row.failureStage = undefined;
              scheduleEvent(row, new URL(state.url), state.heading);
            }
          } else if (row.recheck && inScope(new URL(row.recheck.initialUrl)) &&
              row.recheck.signature !== eventConditions(row.recheck.initialUrl)) {
            const key = JSON.stringify([row.root, row.from, row.recheck.actions]);
            const group = revised.get(key) ?? { root: row.root, rows: [], work: row.recheck };
            group.rows.push(row);
            revised.set(key, group);
          }
        }
        for (const { root, rows, work } of revised.values()) enqueueRecheck(root, rows, work);
        primaryNavigation.links = (reuse.run.navigation?.roots ?? []).filter(({ url }) => inScope(new URL(url)));
        for (const candidate of reuse.run.candidates ?? []) {
          const links = candidate.links.filter(({ from }) => has(from));
          if (!links.length) continue;
          candidateLinks.set(candidate.url, links);
          failureReasons.set(candidate.url, candidate.reason);
        }
        diagnostics.push(...(reuse.run.diagnostics ?? []).filter(({ code }) => code !== "maxNodes" && code !== "maxDurationMs"));
        reusedCaptures = nodeCount;
        if (nodeCount && !onProgress) console.error(`Reused ${nodeCount} app capture frame(s).`);
      }
      reportCapture();

      for (const [key, url] of starts) enqueueDocument(url, phase.start, key, 0);
      if (expand) for (const url of externalEntries) enqueueDocument(url, phase.entry, documentUrl(url).href, 0);
      for (const { address } of directTargets?.values() ?? []) {
        const key = documentUrl(address).href;
        if (!expand || !sourceTabs.length || starts.has(key) || sourceTabs.includes(normalize(routeLocation(address).pathname))) {
          enqueueDocument(address, phase.entry, key, 0);
        }
      }
      for (const { scenario, url } of scenarioStarts) {
        enqueueDocument(url, phase.entry, documentUrl(url).href, 0);
        enqueueScenario(scenario, url);
      }
      for (const profile of dataProfiles.filter(({ report }) => report.variant !== "populated" && report.status !== "verified" &&
        (!focused || focused.profiles.has(JSON.stringify([report.targetId, report.variant]))))) {
        const { address, report } = profile;
        const root = documentUrl(address).href;
        queue.add(phase.rootLink, root, async () => {
          if (!captured.has(root) || timeExpired() || nodeCount >= limits.maxNodes) {
            report.failure = "The screen was unavailable or the capture budget was exhausted.";
            if (profile.required.collection) {
              const limit = timeExpired() ? "maxDurationMs" : nodeCount >= limits.maxNodes ? "maxNodes" : undefined;
              report.failure = failureReasons.get(root) ?? (limit ? limit + " reached before the collection check." : report.failure);
            }
            return;
          }
          const visit = await visitPage(address, [], undefined, profile);
          const stored = visit.ok ? await storeVisit(visit, analyzeElements(visit.elements, visit.url),
            "before storing data variant", report.variant, address, report.variant) : undefined;
          recordData(profile, visit, stored?.endpoint);
        });
      }
      // 작업 도중에는 모든 이미지와 간선의 저장이 끝난 지점만 공개한다.
      let lastCheckpoint = 0;
      async function checkpoint(final?: AnalysisRun) {
        if (!writeCheckpoint || !screens.length || !final && (timeExpired() || Date.now() - lastCheckpoint < 1500)) return;
        const run = final ?? snapshot(false);
        await metrics.measure("checkpoint", () => writeCheckpoint(directory, { ...run,
          exploration: run.exploration && { ...run.exploration, rotation: graph.rotation() } }));
        checkpointed = true;
        lastCheckpoint = Date.now();
      }

      async function drain() {
        let next;
        while ((next = queue.take())) {
          const { task, root, priority } = next;
          const shallow = priority >= phase.rootNavigation && priority <= phase.rootState;
          const remaining = limits.maxNodes - nodeCount;
          if (shallow && !timeExpired() && remaining > 0 && (fundedRoots.has(root) || !rootKeys.has(root))) {
            // 한 탭의 두 번째 프레임보다 아직 한 장도 얻지 못한 탭의 첫 전이를 우선한다.
            const pending = [...queue.rootsBetween(phase.rootNavigation, phase.rootState)]
              .filter((owner) => rootKeys.has(owner) && !fundedRoots.has(owner));
            if (remaining <= pending.length) {
              queue.add(phase.deeper, root, task);
              continue;
            }
          }
          await task();
          await graph.release();
          await checkpoint();
          if (shallow && nodeCount > limits.maxNodes - remaining && rootKeys.has(root)) fundedRoots.add(root);
        }
        if (isolatedExploration) {
          const capacity = () => Math.max(1, limits.maxNodes - nodeCount);
          while (await graph.advance(3, goals?.capacity(capacity()) ?? capacity())) {
            await checkpoint();
          }
        }
      }
      await drain();

      // 확인한 선행 클릭의 실제 도착점에서만 기본값을 준비한다. 주소 방문을 클릭으로 저장하지 않는다.
      if (expand && evidence && !timeExpired() && nodeCount < limits.maxNodes && !network.allowReads.length &&
          !network.allowGraphqlReads.length) {
        for (const event of events.values()) {
          if (event.status !== "verified" || !event.to || !event.traversal) continue;
          const to = event.to;
          const state = screens.find(s=>s.id===to.screenId)?.instances.find(i=>i.id===to.instanceId)?.states.find(s=>s.id===to.stateId);
          if (!state || state.access || state.readiness?.status !== "ready" || state.network?.missingRequired.length ||
              state.network?.responses?.some(r=>r.outcome !== "ok" || r.source === "test-api")) continue;
          const condition = evidence.defaultEntry(state, inventory);
          if (!condition || !inScope(condition.url)) continue;
          const key = documentUrl(condition.url).href;
          if (savedUrls.has(key) || visitedDocuments.has(key) || conditions.has(key)) continue;
          const fingerprint = sourceFingerprint(state.fingerprint);
          const witness = fingerprint && state.overlay && state.heading && state.network ?
            { fingerprint, overlay: state.overlay, heading: state.heading, blocked: state.network.blocked } : undefined;
          conditions.set(key, {...condition, witness});
          diagnostics.push({url:key, code:"condition-entry", message:
            `Default query from ${condition.site.file}:${condition.site.line}:${condition.site.column}, observed after ${event.id}.`});
          enqueueDocument(condition.url, phase.entry, key, 0);
        }
        if (conditions.size) await drain();
      }

      if (repair && failedScenarios.size && !timeExpired() && nodeCount < limits.maxNodes) {
        const waitingSince = Date.now();
        let replacements: CaptureScenario[] = [];
        try {
          replacements = await repair([...failedScenarios].map(([id, reason]) => ({ id, reason })));
        } catch {
          discovery?.diagnostics.push("Codex could not propose a valid scenario repair.");
        }
        deadline += Date.now() - waitingSince;
        for (const scenario of replacements) {
          const url = new URL(scenario.startUrl, origin);
          if (url.origin === origin.origin) enqueueScenario(scenario, url);
        }
        if (replacements.length) {
          discovery?.diagnostics.push(`Retried ${replacements.length} failed scenario(s) using a revised plan.`);
          await drain();
        }
      }

      if (!screens.length && !discovery) throw new Error([...failures.map((failure) => failure.message),
        ...diagnostics.map(({ url, message }) => url + ": " + message)].join("\n"));
      const instances = new Map(screens.flatMap((screen) => screen.instances.map((instance) => [instance.id, instance] as const)));
      for (const [key, { endpoint }] of captured) {
        const instance = instances.get(endpoint.instanceId)!;
        instance.observedUrls = [...new Set([instance.url, ...(instance.observedUrls ?? []), ...(observedUrls.get(key) ?? [])])];
      }
      for (const [id, { address }] of directTargets ?? []) {
        const key = documentUrl(address).href;
        // 생성 데이터 화면은 다른 주소에서 들어온 기본 상태보다 자체 데이터 검증 결과를 우선한다.
        const authoritative = populations.get(key)?.report.targetId === id;
        const visit = captured.get(key);
        const state = visit && instances.get(visit.endpoint.instanceId)?.states.find(({ id }) => id === visit.endpoint.stateId);
        if (state && matchesEntry(address, new URL(state.url))) {
          recordTarget(id, visit.complete ? "captured" : state.access ? "blocked" : "incomplete",
            visit.complete ? undefined : state.readiness?.reasons.join(" "), visit.endpoint, authoritative);
        } else {
          recordTarget(id, "blocked", failureReasons.get(key) ?? "The requested screen did not render at its planned URL.", undefined, authoritative);
        }
      }
      // 관찰 클릭과 별개로 두 주소의 캡처가 있으면 원래 링크의 방향을 보존한다.
      for (const visit of explore ? visits : []) {
        if (!visit.complete) continue;
        for (const link of visit.links) {
          const destination = captured.get(documentUrl(link).href);
          if (destination) transitions.push({ from: visit.endpoint, to: destination.endpoint, trigger: "direct-url", href: link.href,
            relationship: visit.navigationLinks?.has(documentUrl(link).href) ? "primary-navigation" : undefined });
        }
      }
      // 같은 주소의 다른 링크나 직접 진입은 해당 요소를 클릭한 증거가 아니다.
      const clickKey = (from: Endpoint, id?: string) => JSON.stringify([from.screenId, from.instanceId, from.stateId, id]);
      const clicks = new Map(transitions.filter(t => t.trigger !== "direct-url" && t.elementId)
        .map(t => [clickKey(t.from, t.elementId), t.to]));
      for (const row of events.values()) {
        const observed = clicks.get(clickKey(row.from, row.elementId));
        if (observed) {
          row.status = "verified"; row.to = observed; row.reason = row.cause = row.recheck = row.failureStage = undefined;
        } else if (row.expectedUrl && (row.status === "discovered" || row.status === "verified")) {
          row.status = "discovered"; row.to = undefined;
          row.reason = failureReasons.get(documentUrl(new URL(row.expectedUrl)).href) ?? "No click on this link was verified.";
        }
      }
      const steps = [...scenarios, ...entryTabs].flatMap(s => s.steps);
      const scenarioChecks = !discovery && steps.length ? { done: steps.filter(step => verifiedSteps.has(step)).length, total: steps.length } : undefined;

      for (const url of new Set([...observedUrls.keys(), ...candidateLinks.keys(), ...limitedDocuments])) {
        if (captured.has(url) || savedUrls.has(url)) continue;
        const links = candidateLinks.get(url) ?? [];
        const address = new URL(url);
        const sameRoute = groupedScreens.get(screenIdentity(address, "").key);
        const label = primaryNavigation.links.find((link) => documentUrl(new URL(link.url)).href === url)?.label;
        candidates.push({ url, links, label: label ?? links[0]?.label ?? routeLocation(address).pathname,
          reason: failureReasons.get(url) ?? "No capture was saved for this destination.",
          screenId: sameRoute?.routing?.status === "matched" && sameRoute.pathname.includes(":") ? sameRoute.id : undefined });
      }

      function eventSnapshot(row: ExplorationEvent, final: boolean): ExplorationEvent {
        if (!final && row.status === "discovered" && row.traversal) return { ...row, status: "deferred" };
        if (row.failureStage || row.status === "verified" || row.status === "unchanged") return row;
        const cause = row.cause;
        const failureStage = cause === "analysis" ? "source" : cause === "readiness" ? "loading" :
          cause === "duplicate" || cause === "scope" || cause === "unsupported" ? undefined : cause;
        return failureStage ? { ...row, failureStage } : row;
      }
      function snapshot(final: boolean): AnalysisRun {
        const rows = [...events.values()].map(row => eventSnapshot(row, final));
        const pendingActions = rows.filter(row => row.status === "deferred" && row.traversal).length;
        const stopped = pendingActions || limitedDocuments.size;
        const stopReason = !final ? "interrupted" : timeLimited ? "time" :
          nodeLimited ? "nodes" : pendingActions && timeExpired() ? "time" :
          stopped || rows.some(row => row.status === "blocked" && row.cause === "budget") ? "limits" : "exhausted";
        return {
        schemaVersion: 1,
        isolatedExploration: isolatedExploration || undefined,
        projectPath,
        viewport,
        startUrl: focused?.roots[0]?.href ?? seeds[0],
        startUrls: focused?.roots.map(({ href }) => href) ?? seeds,
        startedAt,
        finishedAt: new Date().toISOString(),
        session: storageState ? "storage-state" : "guest",
        sessionRole: storageState ? sessionRole : undefined,
        navigation: { roots: primaryNavigation.links.length ? primaryNavigation.links : [...starts.values()].map((url) =>
          ({ url: url.href, label: routeLocation(url).pathname })), externalEntries: externalEntries.map((url) => url.href) },
        candidates,
        routeInventory: inventory,
        screens,
        goalGraph: goals?.report(rows,screens,final),
        componentGraph: final ? analyzeElements.componentGraph(screens, observed) : {
          roots: {}, components: [], truncated: true, sourceTokens: analyzeElements.checkpointTokens(observed),
        },
        discovery,
        scenarioChecks: final ? scenarioChecks : undefined,
        collectionChecks: !discovery && dataProfiles.length ? dataProfiles.map(({ report }) => ({
          path: report.targetId, operationName: report.operations[0], variant: report.variant,
          status: report.status, endpoint: report.endpoint, failure: report.failure,
        })) : undefined,
        transitions: [...new Map(transitions.map((item) => [JSON.stringify(item), item])).values()],
        limits,
        captureMetrics: metrics.snapshot(),
        exploration: { maxNodes: limits.maxNodes, usedNodes: nodeCount, remainingNodes: limits.maxNodes - nodeCount,
          skippedScreens: candidates.filter(({ url }) => limitedDocuments.has(url)).length, skippedActions, events: rows,
          mode, pendingActions, stopReason,
          completion: !final || candidates.length || scenarioChecks && scenarioChecks.done < scenarioChecks.total ||
            inventory && captureProgress(screens, discovery, inventory).failed || [...events.values()].some(({ status, cause }) => status === "discovered" ||
            status === "deferred" || status === "failed" || status === "blocked" &&
            Boolean(cause && ["analysis", "data", "selector", "readiness", "timeout", "budget"].includes(cause))) ? "partial" : "complete" },
        diagnostics,
      };
      }
      const run = snapshot(true);
      // 캡처를 전부 쓴 뒤 결과 파일을 공개한다.
      const pendingManifest = join(directory, "result.tmp");
      reportCapture();
      await checkpoint(run);
      await writeFile(join(directory, "analysis-trace.json"), JSON.stringify(analysisTrace(run), null, 2) + "\n");
      await writeFile(pendingManifest, JSON.stringify(run, null, 2) + "\n");
      await rename(pendingManifest, join(directory, "result.json"));
      return { directory, failures };
    } catch (error) {
      if (!checkpointed) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  } finally {
    try { await graph.release(true); } finally { await browser.close(); }
  }
}
