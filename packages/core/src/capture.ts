import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { capturePage, documentUrl, viewport } from "./capture-page.js";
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
  const browser = await chromium.launch();
  try {
    await mkdir(outputDirectory, { recursive: true });
    const directory = await mkdtemp(join(outputDirectory, "run-"));
    try {
      await mkdir(join(directory, "captures"));
      const captured = new Map<string, CapturedVisit>();
      const failures: Error[] = [];
      const screens: Screen[] = [];

      // 새 링크는 대기열 뒤에 추가한다. 이미 방문했거나 대기 중이면 다시 열지 않는다.
      for (const [key, requested] of queue) {
        const visit = await capturePage(browser, requested, projectPath);
        if (!visit.ok) {
          failures.push(visit.error);
          continue;
        }

        const { url, title, image, links } = visit;
        const number = screens.length + 1;
        const file = `captures/screen-${number}.png`;
        const endpoint = { screenId: `screen-${number}`, instanceId: `instance-${number}`, stateId: "initial" };

        await writeFile(join(directory, file), image);
        screens.push({
          id: endpoint.screenId,
          title: title || url.pathname,
          pathname: url.pathname,
          instances: [{
            id: endpoint.instanceId,
            url: url.href,
            initialStateId: endpoint.stateId,
            states: [{
              id: endpoint.stateId,
              url: url.href,
              capture: { kind: "viewport", file, ...viewport, capturedAt: visit.capturedAt },
            }],
          }],
        });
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
