import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { capturePage, documentUrl } from "./capture-page.js";
import type { BrowserAction } from "./capture-page.js";
import { createBrowserRouterAdapter } from "./browser-router.js";
import { createElementAnalyzer } from "./analyze-elements.js";
import type { AnalysisRun, Capture, ExplorationLimits, NetworkSettings, ObservedTransition, ReadinessSettings, Screen, ScreenElement, Viewport } from "./result.js";

type CaptureOptions = {
  projectPath: string;
  startUrls: URL[];
  outputDirectory: string;
  limits: ExplorationLimits;
  screenQueryKeys: string[];
  network: NetworkSettings;
  viewport: Viewport;
  readiness: ReadinessSettings;
};

type CapturedVisit = {
  links: URL[];
  endpoint: ObservedTransition["from"];
  complete: boolean;
};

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
 * 각 문서에서 처음 발견한 URL로 탐색하고, 캡처에 성공한 두 상태 사이의 전이를 저장한다.
 * 일부 방문이 실패하면 결과 경로와 실패 목록을 반환한다. 성공한 캡처가 없으면 오류로 종료한다.
 */
export async function captureStoryboard({ projectPath, startUrls, outputDirectory, limits, screenQueryKeys, network, viewport, readiness }: CaptureOptions) {
  const queue = new Map<string, URL>();
  const observedUrls = new Map<string, Set<string>>();
  function enqueue(url: URL) {
    const key = documentUrl(url).href;
    if (!queue.has(key)) queue.set(key, url);
    const known = observedUrls.get(key) ?? new Set<string>();
    known.add(url.href);
    observedUrls.set(key, known);
  }
  startUrls.forEach(enqueue);
  const seeds = [...queue.values()].map((url) => url.href);
  if (!seeds.length) throw new Error("At least one start URL is required.");
  const startedAt = new Date().toISOString();
  const deadline = Date.now() + limits.maxDurationMs;
  const router = await createBrowserRouterAdapter(projectPath);
  const browser = await chromium.launch();
  try {
    await mkdir(outputDirectory, { recursive: true });
    const directory = await mkdtemp(join(outputDirectory, "run-"));
    try {
      await mkdir(join(directory, "captures"));
      async function saveCapture(file: string, visit: Extract<Awaited<ReturnType<typeof capturePage>>, { ok: true }>) {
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
      const analyzeElements = createElementAnalyzer(projectPath, (path, url) => router.navigationTarget(path, url));
      const transitions: ObservedTransition[] = [];
      const clickedRoutes: { from: ObservedTransition["from"]; key: string; elementId: string }[] = [];
      const observedRoutes = new Map<string, { visit: Extract<Awaited<ReturnType<typeof capturePage>>, { ok: true }>;
        initialUrl: URL; actions: BrowserAction[] }>();
      const stateVisits: CapturedVisit[] = [];
      const diagnostics: NonNullable<AnalysisRun["diagnostics"]> = [];
      let nodeCount = 0;

      // 새 링크는 대기열 뒤에 추가한다. 이미 방문했거나 대기 중이면 다시 열지 않는다.
      for (const [key, requested] of queue) {
        const limit = Date.now() >= deadline ? "maxDurationMs" : nodeCount >= limits.maxNodes ? "maxNodes" : undefined;
        if (limit) {
          diagnostics.push({ url: requested.href, message: limit + " reached before visiting this URL." });
          continue;
        }
        const observation = observedRoutes.get(key);
        const visit = observation?.visit ?? await capturePage(browser, requested, projectPath, network, viewport, readiness, [], deadline);
        observedRoutes.delete(key);
        if (!visit.ok) {
          failures.push(visit.error);
          diagnostics.push({ url: requested.href, message: visit.error.message, code: visit.code });
          if (Date.now() >= deadline) diagnostics.push({ url: requested.href, message: "maxDurationMs reached while capturing this URL." });
          continue;
        }

        const { url, title } = visit;
        const analyzed = analyzeElements(visit.elements, url);
        const elements = analyzed.map(({ action, ...element }) => element);
        const links = eligibleLinks(visit.links, elements);
        const identity = captureIdentity(visit);
        for (const hop of visit.redirects) {
          diagnostics.push({ url: hop.from, destination: hop.to, code: "redirect", message: "HTTP " + hop.status + " redirected this document." });
        }
        const ready = visit.readiness.status === "ready" && visit.network.missingRequired.length === 0;
        if (visit.readiness.status !== "ready") {
          diagnostics.push({ url: url.href, code: visit.readiness.status, message: visit.readiness.reasons.join(" ") });
        }
        if (visit.partialCollection) diagnostics.push({ url: url.href,
          message: "The DOM exposes only part of the list. Unrendered items were not collected by bounded scrolling." });
        const number = captured.size + 1;
        const file = `captures/screen-${number}.png`;
        const route = router.match(url);
        const query = Object.fromEntries([...screenQueryKeys].sort().filter((name) => url.searchParams.has(name))
          .map((name) => [name, url.searchParams.getAll(name)]));
        const screenKey = JSON.stringify([route.status === "matched" ? route.key : url.pathname, query]);
        const previous = groupedScreens.get(screenKey);
        const priorInstance = previous?.instances.find((item) => new URL(item.url).pathname === url.pathname);
        const priorState = priorInstance?.states.find((item) => item.fingerprint === identity);
        const addedNodes = priorState ? 0 : priorInstance ? 1 : previous ? 2 : 3;
        if (nodeCount + addedNodes > limits.maxNodes) {
          diagnostics.push({ url: requested.href, message: "maxNodes reached before storing this URL." });
          continue;
        }
        const priorStateCount = previous?.instances.reduce((total, item) => total + item.states.length - 1, 0) ?? 0;
        if (priorInstance && !priorState && priorStateCount >= limits.maxStatesPerScreen) {
          diagnostics.push({ url: requested.href, message: "maxStatesPerScreen reached before storing this URL." });
          continue;
        }
        const endpoint = { screenId: previous?.id ?? `screen-${number}`, instanceId: priorInstance?.id ?? `instance-${number}`,
          stateId: priorState?.id ?? (priorInstance ? "state-" + priorInstance.states.length : "initial") };
        captured.set(key, { endpoint, links, complete: ready && visit.redirects.length === 0 });
        if (ready) links.forEach(enqueue);
        if (priorState) continue;
        nodeCount += addedNodes;

        const captures = await saveCapture(file, visit);
        const instance: Screen["instances"][number] = priorInstance ?? {
          id: endpoint.instanceId,
          url: url.href,
          params: route.status === "matched" ? route.params : undefined,
          initialStateId: endpoint.stateId,
          states: [],
        };
        instance.states.push({
            id: endpoint.stateId,
            url: url.href,
            label: priorInstance ? url.search || url.pathname : undefined,
            fingerprint: identity,
            ...captures,
            elements,
            network: visit.network,
            readiness: visit.readiness,
        });
        const titleBase = route.status === "matched" && Object.keys(route.params).length ? route.pattern : title || url.pathname;
        const queryLabel = Object.entries(query).map(([name, values]) => name + "=" + values.join(", ")).join(" · ");
        const screen: Screen = previous ?? {
          id: endpoint.screenId,
          title: queryLabel ? titleBase + " · " + queryLabel : titleBase,
          pathname: route.status === "matched" ? route.pattern : url.pathname,
          query: queryLabel ? query : undefined,
          routing: route.status === "matched" ? { status: "matched" } : route,
          instances: [],
        };
        if (!priorInstance) screen.instances.push(instance);
        if (!previous) {
          screens.push(screen);
          groupedScreens.set(screenKey, screen);
        }
        const states = new Map(instance.states.map((state) => [state.fingerprint, { ...endpoint, stateId: state.id }]));
        let additionalStates = screen.instances.reduce((sum, item) => sum + item.states.length - 1, 0);
        const branches: { endpoint: ObservedTransition["from"]; fingerprint: string; actions: BrowserAction[];
          analyzed: typeof analyzed; elements: ScreenElement[] }[] = [
          { endpoint, fingerprint: visit.fingerprint, actions: [], analyzed, elements },
        ];
        for (const branch of ready ? branches : []) {
          for (const { action, name } of branch.analyzed) {
            if (!action) continue;
            const element = branch.elements.find(({ id }) => id === action.id);
            const limit = Date.now() >= deadline ? "maxDurationMs" :
              nodeCount >= limits.maxNodes ? "maxNodes" :
                !action.expectedUrl && branch.actions.length >= limits.maxStateDepth ? "maxStateDepth" :
                  !action.expectedUrl && additionalStates >= limits.maxStatesPerScreen ? "maxStatesPerScreen" : undefined;
            if (limit) {
              const message = limit + " reached before exploring " + name + ".";
              diagnostics.push({ url: url.href, message });
              if (element) element.skip = message;
              continue;
            }
            const actions = [...branch.actions, { ...action, before: branch.fingerprint }];
            const initialUrl = observation?.initialUrl ?? requested;
            const path = [...(observation?.actions ?? []), ...actions];
            const replay = await capturePage(browser, initialUrl, projectPath, network, viewport, readiness, path, deadline);
            if (!replay.ok || replay.url.href !== (action.expectedUrl ?? url.href)) {
              if (element) element.skip = replay.ok ? "The action left its verified screen." : replay.error.message;
              continue;
            }
            if (action.expectedUrl) {
              const destination = documentUrl(replay.url).href + "\0" + captureIdentity(replay);
              if (!queue.has(destination)) {
                queue.set(destination, replay.url);
                observedRoutes.set(destination, { visit: replay, initialUrl, actions: path });
              }
              clickedRoutes.push({ from: branch.endpoint, key: destination, elementId: action.id });
              continue;
            }
            const replayIdentity = captureIdentity(replay);
            const existing = states.get(replayIdentity);
            if (existing) {
              if (existing.stateId !== branch.endpoint.stateId) {
                transitions.push({ from: branch.endpoint, to: existing, trigger: "element-click", elementId: action.id });
              }
              continue;
            }
            const stateId = "state-" + instance.states.length;
            nodeCount++;
            additionalStates++;
            const stateFile = `captures/screen-${number}-${stateId}.png`;
            const stateEndpoint = { ...endpoint, stateId };
            const stateAnalysis = analyzeElements(replay.elements, replay.url);
            const replayReady = replay.readiness.status === "ready" && replay.network.missingRequired.length === 0;
            const stateElements = stateAnalysis.map(({ action, ...element }) => element);
            const captures = await saveCapture(stateFile, replay);
            instance.states.push({ id: stateId, label: name, url: replay.url.href, fingerprint: replayIdentity,
              ...captures,
              elements: stateElements, network: replay.network, readiness: replay.readiness });
            states.set(replayIdentity, stateEndpoint);
            if (replayReady) branches.push({ endpoint: stateEndpoint, fingerprint: replay.fingerprint, actions, analyzed: stateAnalysis, elements: stateElements });
            transitions.push({ from: branch.endpoint, to: stateEndpoint, trigger: "element-click", elementId: action.id });
            const outcomeLinks = eligibleLinks(replay.links, stateElements);
            stateVisits.push({ endpoint: stateEndpoint, links: outcomeLinks, complete: replayReady });
            if (replayReady) outcomeLinks.forEach(enqueue);
          }
        }
      }

      if (!screens.length) throw new Error([...failures.map((failure) => failure.message),
        ...diagnostics.map(({ url, message }) => url + ": " + message)].join("\n"));
      const instances = new Map(screens.flatMap((screen) => screen.instances.map((instance) => [instance.id, instance] as const)));
      for (const [key, { endpoint }] of captured) {
        const instance = instances.get(endpoint.instanceId)!;
        instance.observedUrls = [...new Set([instance.url, ...(instance.observedUrls ?? []), ...(observedUrls.get(key) ?? [])])];
      }
      // 대상이 시작 URL이었거나 먼저 방문됐어도 양쪽 캡처가 있으면 방향을 보존한다.
      for (const visit of [...captured.values(), ...stateVisits]) {
        if (!visit.complete) continue;
        for (const link of visit.links) {
          const destination = captured.get(documentUrl(link).href);
          if (destination?.complete) transitions.push({ from: visit.endpoint, to: destination.endpoint, trigger: "direct-url", href: link.href });
        }
      }
      for (const { from, key, elementId } of clickedRoutes) {
        const to = captured.get(key)?.endpoint;
        if (to) transitions.push({ from, to, trigger: "element-click", elementId });
      }

      const run: AnalysisRun = {
        schemaVersion: 1,
        projectPath,
        viewport,
        startUrl: seeds[0],
        startUrls: seeds,
        startedAt,
        finishedAt: new Date().toISOString(),
        screens,
        transitions,
        limits,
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
