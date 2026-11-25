import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { capturePage, documentUrl, viewport } from "./capture-page.js";
import { createBrowserRouterAdapter } from "./browser-router.js";
import { createProjectCode, projectFile, sourceLocation } from "./project-code.js";
import { analyzeCalls } from "./call-graph.js";
import { resolveHookHandler } from "./state-calls.js";
import type { AnalysisRun, ObservedTransition, Screen } from "./result.js";

type CaptureOptions = {
  projectPath: string;
  startUrls: URL[];
  outputDirectory: string;
};

type CapturedVisit = {
  links: URL[];
  endpoint: ObservedTransition["from"];
};

/**
 * 각 문서에서 처음 발견한 URL로 탐색하고, 캡처에 성공한 두 상태 사이의 전이를 저장한다.
 * 일부 방문이 실패하면 결과 경로와 실패 목록을 반환한다. 성공한 캡처가 없으면 오류로 종료한다.
 */
export async function captureStoryboard({ projectPath, startUrls, outputDirectory }: CaptureOptions) {
  const queue = new Map<string, URL>();
  for (const url of startUrls) {
    const key = documentUrl(url).href;
    if (!queue.has(key)) queue.set(key, url);
  }
  const seeds = [...queue.values()].map((url) => url.href);
  if (!seeds.length) throw new Error("At least one start URL is required.");
  const startedAt = new Date().toISOString();
  const router = await createBrowserRouterAdapter(projectPath);
  const browser = await chromium.launch();
  try {
    await mkdir(outputDirectory, { recursive: true });
    const directory = await mkdtemp(join(outputDirectory, "run-"));
    try {
      await mkdir(join(directory, "captures"));
      const captured = new Map<string, CapturedVisit>();
      const failures: Error[] = [];
      const screens: Screen[] = [];
      const groupedScreens = new Map<string, Screen>();
      let projectCode: ReturnType<typeof createProjectCode> | undefined;

      // 새 링크는 대기열 뒤에 추가한다. 이미 방문했거나 대기 중이면 다시 열지 않는다.
      for (const [key, requested] of queue) {
        const visit = await capturePage(browser, requested, projectPath);
        if (!visit.ok) {
          failures.push(visit.error);
          continue;
        }

        const { url, title, image, links } = visit;
        const number = captured.size + 1;
        const file = `captures/screen-${number}.png`;
        const route = router.match(url);
        const previous = route.status === "matched" ? groupedScreens.get(route.key) : undefined;
        const endpoint = { screenId: previous?.id ?? `screen-${number}`, instanceId: `instance-${number}`, stateId: "initial" };

        await writeFile(join(directory, file), image);
        const elements = visit.elements.map(({ token, ...element }) => {
          if (!token) return { ...element, reason: "Element is not instrumented." };
          projectCode ??= createProjectCode(projectPath);
          const mapping = projectCode.lookup(token);
          if (!mapping) return { ...element, reason: "Instrumented source could not be verified." };
          const resolved = mapping.handler ? undefined : resolveHookHandler(projectCode.checker, mapping.handlerDeclaration);
          const origin = resolved && projectFile(projectPath, resolved.hook.getSourceFile().fileName) &&
            projectFile(projectPath, resolved.handler.getSourceFile().fileName) ? resolved : undefined;
          const fn = origin?.handler ?? (mapping.handler ? mapping.function : undefined);
          return { ...element, source: mapping.source, handler: fn ? sourceLocation(projectPath, fn) : undefined,
            callGraph: fn ? analyzeCalls(projectPath, projectCode.checker, fn, origin) : undefined };
        });
        const instance = {
          id: endpoint.instanceId,
          url: url.href,
          params: route.status === "matched" ? route.params : undefined,
          initialStateId: endpoint.stateId,
          states: [{
            id: endpoint.stateId,
            url: url.href,
            capture: { kind: "viewport" as const, file, ...viewport, capturedAt: visit.capturedAt },
            elements,
          }],
        };
        const screen: Screen = previous ?? {
          id: endpoint.screenId,
          title: route.status === "matched" && Object.keys(route.params).length ? route.pattern : title || url.pathname,
          pathname: route.status === "matched" ? route.pattern : url.pathname,
          routing: route.status === "matched" ? { status: "matched" } : route,
          instances: [],
        };
        screen.instances.push(instance);
        if (!previous) {
          screens.push(screen);
          if (route.status === "matched") groupedScreens.set(route.key, screen);
        }
        captured.set(key, { endpoint, links });

        for (const link of links) {
          const destination = documentUrl(link).href;
          if (!queue.has(destination)) queue.set(destination, link);
        }
      }

      if (!screens.length) throw new Error(failures.map((failure) => failure.message).join("\n"));
      const transitions: ObservedTransition[] = [];
      // 대상이 시작 URL이었거나 먼저 방문됐어도 양쪽 캡처가 있으면 방향을 보존한다.
      for (const visit of captured.values()) {
        for (const link of visit.links) {
          const destination = captured.get(documentUrl(link).href);
          if (destination) transitions.push({ from: visit.endpoint, to: destination.endpoint, trigger: "direct-url" });
        }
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
