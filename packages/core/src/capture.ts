import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { capturePage, documentUrl } from "./capture-page.js";
import type { DataExpectation, EntryExpectation, ReplayAction } from "./capture-page.js";
import { createBrowserRouterAdapter } from "./browser-router.js";
import { createElementAnalyzer } from "./analyze-elements.js";
import { createCaptureQueue } from "./capture-queue.js";
import { loadCaptureStorage } from "./capture-session.js";
import type { AnalysisRun, Capture, CaptureScenario, ExplorationLimits, NavigationSettings, NetworkSettings, ObservedTransition, PrivacySettings, ReadinessSettings, Screen, ScreenElement, Viewport } from "./result.js";

type CaptureOptions = {
  projectPath: string;
  appDirectory?: string;
  startUrls: URL[];
  outputDirectory: string;
  limits: ExplorationLimits;
  screenQueryKeys: string[];
  network: NetworkSettings;
  viewport: Viewport;
  readiness: ReadinessSettings;
  scenarios?: CaptureScenario[];
  storageStatePath?: string;
  privacy?: PrivacySettings;
  navigation?: NavigationSettings;
  discovery?: NonNullable<AnalysisRun["discovery"]>;
  directTargets?: ReadonlyMap<string, { address: URL; expect: EntryExpectation }>;
  dataProfiles?: DataCaptureProfile[];
  scopePaths?: readonly string[];
  explore?: boolean;
  focused?: { roots: readonly URL[]; profiles: ReadonlySet<string> };
  repair?: (failures: { id: string; reason: string }[]) => Promise<CaptureScenario[]>;
  reuse?: { directory: string; run: AnalysisRun };
};

type Candidate = NonNullable<AnalysisRun["candidates"]>[number];
type Visit = Extract<Awaited<ReturnType<typeof capturePage>>, { ok: true }>;
type AnalyzedElements = ReturnType<ReturnType<typeof createElementAnalyzer>>;
type Endpoint = ObservedTransition["from"];
type DataReport = NonNullable<NonNullable<AnalysisRun["discovery"]>["dataProfiles"]>[number];
type DetailReads = Pick<DataExpectation, "detailOperations" | "detailStep">;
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

function eligibleLinks(links: URL[], elements: ScreenElement[]) {
  const result = new Map<string, URL>();
  for (const link of links) {
    const key = documentUrl(link).href;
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
export async function captureStoryboard({ projectPath, appDirectory = projectPath, startUrls, outputDirectory, limits, screenQueryKeys, network, viewport, readiness,
  scenarios = [], storageStatePath, privacy, navigation, discovery, directTargets, dataProfiles = [], scopePaths, explore = true, repair, reuse, focused }: CaptureOptions) {
  const normalize = (path: string) => path.replace(/\/+$/, "") || "/";
  const allowedPaths = scopePaths && new Set(scopePaths.map((path) => normalize(new URL(path, "http://localhost").pathname)));
  const tabPaths = new Set((focused?.roots ?? startUrls).map(({ pathname }) => normalize(pathname)));
  const expand = explore && !focused;
  const sourceTabs = discovery?.structure?.navigation?.map(({ path }) => normalize(path)) ?? [];
  const knownTabs = [...new Set([...tabPaths, ...sourceTabs])].sort((a, b) => b.length - a.length);
  function inScope({ pathname }: URL) {
    if (!allowedPaths) return true;
    const path = normalize(pathname);
    const tab = knownTabs.find((root) => path === root || root !== "/" && path.startsWith(root + "/"));
    return tab ? tabPaths.has(tab) : allowedPaths.has(path);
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
  const populations = new Map(dataProfiles.filter(({ report }) => report.variant === "populated")
    .map((profile) => [documentUrl(profile.address).href, profile]));
  const storageState = storageStatePath ? await loadCaptureStorage(storageStatePath, origin) : undefined;
  const router = await createBrowserRouterAdapter(appDirectory);
  const environment = { storageState, appDirectory, mask: privacy?.mask, navigationSelector: navigation?.selector,
    matchesRoute: (url: URL) => router.match(url).status === "matched" };
  const externalEntries = (navigation?.externalEntries ?? []).map((path) => new URL(path, origin));
  externalEntries.forEach((url) => {
    if (url.origin !== origin.origin) throw new Error("External entries must stay on the test server.");
  });
  const scenarioStarts = scenarios.map((scenario) => ({ scenario, url: new URL(scenario.startUrl, seeds[0]) }));
  scenarioStarts.forEach(({ url }) => {
    if (url.origin !== origin.origin) throw new Error("Scenario start URLs must stay on the test server.");
  });
  const startedAt = new Date().toISOString();
  let deadline = Date.now() + limits.maxDurationMs;
  const browser = await chromium.launch();
  try {
    await mkdir(outputDirectory, { recursive: true });
    const directory = await mkdtemp(join(outputDirectory, "run-"));
    try {
      await mkdir(join(directory, "captures"));
      async function saveCapture(file: string, visit: Visit) {
        await writeFile(join(directory, file), visit.image);
        const capture: Capture = { kind: "viewport", file, ...viewport, capturedAt: visit.capturedAt };
        let fullCapture: Capture | undefined;
        if (visit.fullImage) {
          const fullFile = file.replace(/\.png$/, "-full.png");
          await writeFile(join(directory, fullFile), visit.fullImage);
          fullCapture = { kind: "full-page", file: fullFile, width: visit.fullImage.readUInt32BE(16),
            height: visit.fullImage.readUInt32BE(20), capturedAt: visit.capturedAt };
        }
        return { capture, fullCapture };
      }
      const captured = new Map<string, CapturedVisit>();
      const failures: Error[] = [];
      const screens: Screen[] = [];
      const groupedScreens = new Map<string, Screen>();
      const analyzeElements = createElementAnalyzer(projectPath, (path, url) => router.navigationTarget(path, url), appDirectory);
      const transitions: ObservedTransition[] = [];
      const visits: CapturedVisit[] = [];
      const savedUrls = new Set<string>();
      const queue = createCaptureQueue();
      const pendingDocuments = new Map<string, number>();
      const visitedDocuments = new Set<string>();
      const diagnostics: NonNullable<AnalysisRun["diagnostics"]> = [];
      const candidateLinks = new Map<string, Candidate["links"]>();
      const failureReasons = new Map<string, string>();
      const limitedDocuments = new Set<string>();
      const fundedRoots = new Set<string>();
      let primaryNavigation: { priority: number; links: { url: string; label: string }[] } = { priority: 0, links: [] };
      let rootKeys = new Set(starts.keys());
      let nodeCount = 0;
      let captureNumber = 0;
      let skippedActions = 0;
      const planned = new Map(discovery?.targets.map((target) => [target.id, target]));
      const plannedEdges = new Map(discovery?.structure?.transitions.map((edge) => [edge.id, edge]));
      const failedScenarios = new Map<string, string>();
      const dataAttempts = new Set<string>();
      const hasData = (visit: Visit) => visit.network.responses?.some(({ outcome }) => outcome === "ok") ?? false;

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
        if (menu.priority < primaryNavigation.priority ||
            menu.priority === primaryNavigation.priority && menu.links.length <= primaryNavigation.links.length) return;
        primaryNavigation = { priority: menu.priority, links: menu.links.map(({ url, label }) => ({ url, label })) };
        const roots = primaryNavigation.links.map(({ url }) => new URL(url));
        rootKeys = new Set(roots.map((url) => documentUrl(url).href));
        if (expand) roots.forEach((url) => enqueueDocument(url, phase.root, documentUrl(url).href, 0));
      }

      /** URL의 라우트와 설정된 쿼리 키를 화면 식별과 이름에 공통으로 사용한다. */
      function screenIdentity(url: URL, title: string) {
        const route = router.match(url);
        const query = Object.fromEntries([...screenQueryKeys].sort().filter((name) => url.searchParams.has(name))
          .map((name) => [name, url.searchParams.getAll(name)]));
        const key = JSON.stringify([route.status === "matched" ? route.key : url.pathname, query]);
        const titleBase = route.status === "matched" && Object.keys(route.params).length ? route.pattern : title || url.pathname;
        const queryLabel = Object.entries(query).map(([name, values]) => name + "=" + values.join(", ")).join(" · ");
        return { key, route, pathname: route.status === "matched" ? route.pattern : url.pathname,
          title: queryLabel ? titleBase + " · " + queryLabel : titleBase, query: queryLabel ? query : undefined,
          routing: route.status === "matched" ? { status: "matched" as const } : route };
      }

      const entryExpectations = new Map([...(directTargets?.values() ?? [])].map(({ address, expect }) => [documentUrl(address).href, expect]));

      function visitPage(url: URL, actions: Parameters<typeof capturePage>[6] = [], entry?: EntryExpectation,
        profile = populations.get(documentUrl(url).href), detailReads?: DetailReads) {
        const scoped = profile ? { ...network, mocks: [...network.mocks, ...profile.getMocks],
          graphqlMocks: [...profile.mocks, ...network.graphqlMocks] } : network;
        const required = profile ? { ...profile.required, ...detailReads } : undefined;
        return capturePage(browser, url, projectPath, scoped, viewport, readiness, actions, deadline, environment,
          profile?.expect ?? entry, required);
      }

      function recordData(profile: DataCaptureProfile, visit: Awaited<ReturnType<typeof capturePage>>, endpoint?: Endpoint) {
        const { report } = profile;
        const matchingEntry = visit.ok && documentUrl(visit.url).href === documentUrl(profile.address).href;
        const verified = Boolean(matchingEntry && endpoint && visit.ok && ready(visit));
        report.status = verified ? "verified" : "incomplete";
        report.endpoint = endpoint;
        report.failure = verified ? undefined : !visit.ok ? visit.error.message : !matchingEntry ?
          "The data variant did not render at its planned URL." : visit.readiness.reasons.join(" ") || "Capture budget reached.";
      }

      function timeExpired() {
        return Date.now() >= deadline;
      }

      function reportLimit(limit: keyof ExplorationLimits, url: URL, stage: string, action?: string) {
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
        const instance = previous?.instances.find((item) => new URL(item.url).pathname === url.pathname);
        const identity = JSON.stringify([captureIdentity(visit), dataVariant === "populated" ? undefined : dataVariant]);
        const existing = instance?.states.find((item) => item.fingerprint === identity);
        if (existing) {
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
          stateId: instance ? "state-" + instance.states.length : "initial" };
        const captures = await saveCapture(`captures/screen-${number}.png`, visit);
        const elements = analyzed.map(({ action, ...element }) => element);
        const state = { id: endpoint.stateId, url: url.href, label: instance ? label ?? (url.search || url.pathname) : undefined,
          heading: visit.heading, access: visit.access, fingerprint: identity, ...captures, elements, network: visit.network, readiness: visit.readiness, dataVariant };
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
        savedUrls.add(address);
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
        if (visit.access) diagnostics.push({ url: visit.requested.origin + visit.requested.pathname, code: "auth-required", message: storageState ?
          "The restored test session reached a login gate." : "The guest capture shows the application's login gate." });
        if (visit.partialCollection) diagnostics.push({ url: visit.url.href,
          message: "The DOM exposes only part of the list. Unrendered items were not collected by bounded scrolling." });
      }

      function collectLinks(visit: Visit, endpoint: Endpoint, elements: ScreenElement[], root: string, depth: number) {
        rememberNavigation({ ...visit.navigation, links: visit.navigation.links.filter(({ elementId }) =>
          !elements.find(({ id }) => id === elementId)?.directBlocked) });
        const links = eligibleLinks(visit.links, elements);
        const complete = ready(visit);
        const record = { endpoint, links, complete: complete && visit.redirects.length === 0,
          navigationLinks: describeLinks(endpoint, links, elements) };
        visits.push(record);
        if (complete && expand) links.forEach((link) =>
          enqueueDocument(link, depth ? phase.deeper + depth : phase.rootLink, root, depth + 1));
        return record;
      }

      /** 중복 문서 작업은 한 번만 실행한다. 대기 중 메인 탭으로 확인되면 링크 탐색보다 앞으로 이동한다. */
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
          if (limit) {
            noteLimitedDocument(url, reportLimit(limit, url, "before visiting " + stage));
            return;
          }
          const profile = populations.get(key);
          const visit = await visitPage(url, [], entryExpectations.get(key));
          if (!visit.ok) {
            if (profile) recordData(profile, visit);
            failureReasons.set(key, visit.error.message);
            failures.push(visit.error);
            diagnostics.push({ url: url.href, message: visit.error.message, code: visit.code, network: visit.network });
            if (timeExpired()) noteLimitedDocument(url, reportLimit("maxDurationMs", url, "while capturing " + stage));
            return;
          }
          if (!inScope(visit.url)) {
            const message = "The document redirected outside this tab run.";
            failureReasons.set(key, message);
            diagnostics.push({ url: url.href, message, code: "blocked", network: visit.network });
            return;
          }

          const data = Boolean(profile) || hasData(visit);
          const analyzed = analyzeElements(visit.elements, visit.url, data);
          const elements = analyzed.map(({ action, ...element }) => element);
          diagnoseVisit(visit);
          const stored = await storeVisit(visit, analyzed, "before storing " + stage, undefined, url, profile?.report.variant);
          if (profile) recordData(profile, visit, stored?.endpoint);
          if (!stored) return;

          const record = collectLinks(visit, stored.endpoint, elements, root, depth);
          captured.set(key, record);
          if (expand && stored.isNew && ready(visit)) {
            enqueueActions(visit, stored.endpoint, analyzed, { root, initialUrl: url, depth, actions: [], stateDepth: 0, data, dataDepth: 0 });
          }
        });
      }

      /** 탭별 다음 행동을 대기열에 추가한다. 실제 재생 결과를 저장한 다음에만 해당 상태의 후속 행동을 예약한다. */
      function enqueueActions(visit: Visit, from: Endpoint, analyzed: AnalyzedElements, traversal: Traversal) {
        const screen = screens.find(({ id }) => id === from.screenId)!;
        const instance = screen.instances.find(({ id }) => id === from.instanceId)!;
        const elements = instance.states.find(({ id }) => id === from.stateId)!.elements ?? [];
        let dataCount = 0;
        const unique = new Set<string>();
        for (const { action, name } of analyzed) {
          if (!action) continue;
          const key = JSON.stringify([from, action.token, action.branch]);
          const dataAction = Boolean(action.dataAction);
          const element = elements.find(({ id }) => id === action.id);
          if (dataAction && (unique.has(key) || dataAttempts.has(key))) {
            if (element) element.skip = "A representative of this source event and data state is already queued.";
            continue;
          }
          if (dataAction && dataCount >= limits.maxDataActionsPerFrame) {
            if (element) element.skip = "maxDataActionsPerFrame reached.";
            skippedActions++;
            continue;
          }
          if (dataAction) { unique.add(key); dataCount++; }
          const navigates = Boolean(action.expectedUrl) || action.dataAction === "route";
          const priority = dataAction ? actionPriority(Math.min(traversal.dataDepth, 1), navigates) :
            actionPriority(traversal.depth, navigates);
          const destination = action.expectedUrl ? new URL(action.expectedUrl) : undefined;
          if (destination && !inScope(destination)) continue;
          queue.add(priority, traversal.root, async () => {
            if (dataAction && (dataAttempts.has(key) || transitions.some((item) => item.from.stateId === from.stateId &&
                item.from.instanceId === from.instanceId && item.elementId === action.id && item.trigger !== "direct-url"))) return;
            if (dataAction) dataAttempts.add(key);
            const additionalStates = screen.instances.reduce((sum, item) => sum + item.states.length - 1, 0);
            const limit = timeExpired() ? "maxDurationMs" :
              nodeCount >= limits.maxNodes && (!destination || !savedUrls.has(documentUrl(destination).href)) ? "maxNodes" :
              dataAction && traversal.dataDepth >= limits.maxDataDepth ? "maxDataDepth" :
              !navigates && traversal.stateDepth >= limits.maxStateDepth ? "maxStateDepth" :
              !navigates && additionalStates >= limits.maxStatesPerScreen ? "maxStatesPerScreen" : undefined;
            if (limit) {
              const stage = traversal.depth ? "deep action" : destination ? "root navigation" : "root UI state";
              const reason = reportLimit(limit, visit.url, "before exploring " + stage + " · " + name, name);
              if (element) element.skip = reason;
              if (destination && !savedUrls.has(documentUrl(destination).href)) {
                describeLinks(from, [destination], element ? [{ ...element, href: destination.href, name }] : []);
                noteLimitedDocument(destination, reason);
              }
              return;
            }

            const actions = [...traversal.actions, { ...action, before: visit.fingerprint }];
            const entry = traversal.data ? entryExpectations.get(documentUrl(traversal.initialUrl).href) : undefined;
            const replay = await visitPage(traversal.initialUrl, actions, entry,
              undefined, traversal.detailReads);
            if (replay.ok && !inScope(replay.url)) {
              if (element) element.skip = "The action opened a route outside this tab run.";
              return;
            }
            if (!replay.ok || (!dataAction && replay.url.href !== (action.expectedUrl ?? visit.url.href))) {
              if (element) element.skip = replay.ok ? "The action left its verified screen." : replay.error.message;
              if (dataAction && element?.skip) diagnostics.push({ url: traversal.initialUrl.href, code: "data-action", message: name + ": " + element.skip,
                network: replay.network });
              if (timeExpired()) reportLimit("maxDurationMs", visit.url, "while exploring " + name, name);
              return;
            }
            const data = traversal.data || hasData(replay);
            const analysis = analyzeElements(replay.elements, replay.url, data);
            if (dataAction && !ready(replay)) {
              const reason = replay.readiness.reasons.join(" ") || "The follow-up did not complete.";
              if (element) element.skip = reason;
              diagnostics.push({ url: traversal.initialUrl.href, code: "data-action", message: name + ": " + reason, network: replay.network });
              for (const read of new Set(replay.missingFollowUp)) {
                diagnostics.push({ url: traversal.initialUrl.href, code: "data-dependency", message: read });
              }
              return;
            }
            const stored = await storeVisit(replay, analysis, "before storing action · " + name, name);
            if (!stored) {
              if (destination) describeLinks(from, [destination], element ? [{ ...element, href: destination.href, name }] : []);
              return;
            }
            if (ready(replay) && (stored.endpoint.instanceId !== from.instanceId || stored.endpoint.stateId !== from.stateId)) {
              const dataEvent = dataAction ? navigates ? "route" : replay.dataRead || replay.heading !== visit.heading ? "detail" : "state" : undefined;
              transitions.push({ from, to: stored.endpoint, trigger: "element-click", elementId: action.id, label: name, dataEvent });
            }
            if (!stored.isNew) return;
            diagnoseVisit(replay);
            const depth = traversal.depth + 1;
            collectLinks(replay, stored.endpoint, analysis.map(({ action, ...item }) => item), traversal.root, depth);
            if (ready(replay)) {
              enqueueActions(replay, stored.endpoint, analysis,
                { ...traversal, actions, depth, data, dataDepth: traversal.dataDepth + Number(dataAction),
                  stateDepth: navigates ? 0 : traversal.stateDepth + 1 });
            }
          });
        }
      }

      /** 각 단계는 먼저 시작 화면을 재생한다. 확인된 도착 상태를 저장한 뒤 다음 단계를 예약한다. */
      function enqueueScenario(scenario: CaptureScenario, url: URL, index = 0, from?: Endpoint) {
        const step = scenario.steps[index];
        if (!step) return;
        const root = documentUrl(url).href;
        const profile = populations.get(root);
        const detailReads = scenario.id ? profile?.scenarioIds?.get(scenario.id) : undefined;
        const generatedScenario = detailReads !== undefined;
        const priority = step.transitionId || generatedScenario ? phase.planned : actionPriority(index, Boolean(step.expect.url));
        queue.add(priority, root, async () => {
          const describe = scenario.name + " · " + step.label;
          const diagnose = (reason: string, status: "blocked" | "incomplete" = "incomplete", endpoint?: Endpoint, network?: Visit["network"]) => {
            // 캡처를 재사용하거나 저장하지 못해도 이번 단계에서 관찰한 읽기 결과는 보존한다.
            diagnostics.push({ url: url.href, code: "scenario-step", message: `${describe}: ${reason}`, network });
            if (scenario.id) failedScenarios.set(scenario.id, reason);
            recordTarget(step.targetId, status, reason, endpoint);
            recordTransition(step.transitionId, status === "blocked" ? "blocked" : "failed", reason);
            for (const later of scenario.steps.slice(index + 1)) {
              recordTransition(later.transitionId, "blocked", "An earlier step failed: " + step.label);
            }
          };
          const start = captured.get(root);
          const previous = from ?? (start?.complete ? start.endpoint : undefined);
          if (!previous) {
            diagnostics.push({ url: url.href, code: "scenario-start-incomplete", message: scenario.name + " could not start because its screen was incomplete." });
            if (scenario.id) diagnose(failureReasons.get(root) ?? "The scenario entry screen was incomplete.", "blocked");
            return;
          }
          if (timeExpired()) {
            const reason = reportLimit("maxDurationMs", url, "before exploring " + describe, step.label);
            if (scenario.id) diagnose(reason, "blocked");
            const destination = step.expect.url && URL.parse(step.expect.url, url);
            if (destination && destination.origin === url.origin) noteLimitedDocument(destination, reason);
            return;
          }
          const visit = await visitPage(url, scenario.steps.slice(0, index + 1), undefined, profile, detailReads);
          if (!visit.ok) {
            diagnose(visit.error.message, "incomplete", undefined, visit.network);
            if (timeExpired()) reportLimit("maxDurationMs", url, "while exploring " + describe, step.label);
            return;
          }
          if (!inScope(visit.url)) {
            diagnose("The scenario opened a route outside this tab run.", "blocked", undefined, visit.network);
            return;
          }
          const data = Boolean(profile) || hasData(visit);
          const analysis = analyzeElements(visit.elements, visit.url, data);
          const stored = await storeVisit(visit, analysis, "before storing scenario · " + describe, step.label);
          if (!stored) {
            if (scenario.id) diagnose(failureReasons.get(documentUrl(visit.url).href) ?? "Capture budget reached.", "blocked", undefined, visit.network);
            return;
          }
          if (stored.isNew) {
            diagnoseVisit(visit);
            collectLinks(visit, stored.endpoint, analysis.map(({ action, ...element }) => element), root, index + 1);
          }
          if (!ready(visit)) {
            diagnose(visit.readiness.reasons.join(" "), visit.access ? "blocked" : "incomplete", stored.endpoint, visit.network);
            return;
          }
          const to = stored.endpoint;
          if (step.targetId && previous.instanceId === to.instanceId && previous.stateId === to.stateId) {
            diagnose("The click did not produce a distinct screen state.", "incomplete", undefined, visit.network);
            return;
          }
          if (!generatedScenario || step.targetId !== profile?.report.targetId) recordTarget(step.targetId, "captured", undefined, to);
          const changed = previous.instanceId !== to.instanceId || previous.stateId !== to.stateId;
          if (changed) {
            recordTransition(step.transitionId, "verified");
            transitions.push({ from: previous, to, trigger: "scenario-click", elementId: visit.lastActionElementId,
              scenario: scenario.name, label: step.label, transitionId: step.transitionId });
          }
          if (expand && stored.isNew && data && changed) {
            enqueueActions(visit, to, analysis, { root, initialUrl: url, actions: scenario.steps.slice(0, index + 1),
              depth: index + 1, stateDepth: 0, data, dataDepth: 0, detailReads });
          }
          enqueueScenario(scenario, url, index + 1, to);
        });
      }

      // 기존 프레임의 식별자와 그래프 관찰을 유지해 새 캡처에서도 같은 도착 상태를 참조할 수 있게 한다.
      if (reuse) {
        for (const screen of reuse.run.screens) {
          const first = screen.instances[0].states[0];
          const identity = screenIdentity(new URL(first.url), screen.title);
          if (groupedScreens.has(identity.key)) continue;
          screens.push(screen);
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
            if (state.id !== instance.initialStateId) continue;
            const elements = state.elements ?? [];
            const links = eligibleLinks(elements.flatMap(({ href }) => {
              const link = href && URL.parse(href);
              return link && link.origin === origin.origin ? [link] : [];
            }), elements);
            const complete = !state.access && state.readiness?.status === "ready" && !state.network?.missingRequired.length;
            const record = { endpoint, links, complete, navigationLinks: describeLinks(endpoint, links, elements) };
            visits.push(record);
            captured.set(key, record);
            visitedDocuments.add(key);
          }
        }
        const has = ({ screenId, instanceId, stateId }: Endpoint) => screens.some((screen) => screen.id === screenId &&
          screen.instances.some((instance) => instance.id === instanceId && instance.states.some(({ id }) => id === stateId)));
        for (const item of reuse.run.transitions) {
          // 직접 링크는 보존한 DOM과 새 도착 화면을 대조해 아래에서 다시 계산한다.
          if (item.trigger === "direct-url" || !has(item.from) || !has(item.to) || item.transitionId && !plannedEdges.has(item.transitionId)) continue;
          transitions.push(item);
          recordTransition(item.transitionId, "verified");
        }
        for (const target of reuse.run.discovery?.targets ?? []) {
          if (target.status === "captured" && target.endpoint && has(target.endpoint)) recordTarget(target.id, target.status, target.reason, target.endpoint);
        }
        primaryNavigation.links = reuse.run.navigation?.roots ?? [];
        for (const candidate of reuse.run.candidates ?? []) {
          const links = candidate.links.filter(({ from }) => has(from));
          if (!links.length) continue;
          candidateLinks.set(candidate.url, links);
          failureReasons.set(candidate.url, candidate.reason);
        }
        diagnostics.push(...(reuse.run.diagnostics ?? []).filter(({ code }) => code !== "maxNodes" && code !== "maxDurationMs"));
        if (nodeCount) console.error(`Reused ${nodeCount} app capture frame(s).`);
      }

      for (const [key, url] of starts) enqueueDocument(url, phase.start, key, 0);
      if (expand) for (const url of externalEntries) enqueueDocument(url, phase.entry, documentUrl(url).href, 0);
      for (const { address } of directTargets?.values() ?? []) enqueueDocument(address, phase.entry, documentUrl(address).href, 0);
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
            return;
          }
          const visit = await visitPage(address, [], undefined, profile);
          const stored = visit.ok ? await storeVisit(visit, analyzeElements(visit.elements, visit.url),
            "before storing data variant", report.variant, address, report.variant) : undefined;
          recordData(profile, visit, stored?.endpoint);
        });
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
          if (shallow && nodeCount > limits.maxNodes - remaining && rootKeys.has(root)) fundedRoots.add(root);
        }
      }
      await drain();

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
        if (state && documentUrl(new URL(state.url)).href === key) {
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

      const candidates: Candidate[] = [];
      for (const url of new Set([...observedUrls.keys(), ...candidateLinks.keys(), ...limitedDocuments])) {
        if (captured.has(url) || savedUrls.has(url)) continue;
        const links = candidateLinks.get(url) ?? [];
        const address = new URL(url);
        const sameRoute = groupedScreens.get(screenIdentity(address, "").key);
        const label = primaryNavigation.links.find((link) => documentUrl(new URL(link.url)).href === url)?.label;
        candidates.push({ url, links, label: label ?? links[0]?.label ?? address.pathname,
          reason: failureReasons.get(url) ?? "No capture was saved for this destination.",
          screenId: sameRoute?.routing?.status === "matched" && sameRoute.pathname.includes(":") ? sameRoute.id : undefined });
      }

      const run: AnalysisRun = {
        schemaVersion: 1,
        projectPath,
        viewport,
        startUrl: focused?.roots[0]?.href ?? seeds[0],
        startUrls: focused?.roots.map(({ href }) => href) ?? seeds,
        startedAt,
        finishedAt: new Date().toISOString(),
        session: storageState ? "storage-state" : "guest",
        navigation: { roots: primaryNavigation.links, externalEntries: externalEntries.map((url) => url.href) },
        candidates,
        screens,
        discovery,
        transitions: [...new Map(transitions.map((item) => [JSON.stringify(item), item])).values()],
        limits,
        exploration: { maxNodes: limits.maxNodes, usedNodes: nodeCount, remainingNodes: limits.maxNodes - nodeCount,
          skippedScreens: candidates.filter(({ url }) => limitedDocuments.has(url)).length, skippedActions },
        diagnostics,
      };
      // 캡처를 전부 쓴 뒤 결과 파일을 공개한다.
      const pendingManifest = join(directory, "result.tmp");
      await writeFile(pendingManifest, JSON.stringify(run, null, 2) + "\n");
      await rename(pendingManifest, join(directory, "result.json"));
      return { directory, failures };
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  } finally {
    await browser.close();
  }
}
