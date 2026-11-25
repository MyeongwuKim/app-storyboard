import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import type { AnalysisRun } from "./result.js";
import { restrictCaptureRequests } from "./request-policy.js";

const viewport = { width: 1440, height: 900 };
const pageTimeout = 15_000;

type CaptureOptions = {
  projectPath: string;
  startUrl: URL;
  outputDirectory: string;
};

/** 시작 URL을 새 브라우저 세션에서 열고 Viewport 캡처와 초기 상태를 저장한다. */
export async function captureScreen({ projectPath, startUrl, outputDirectory }: CaptureOptions): Promise<string> {
  const startedAt = new Date().toISOString();
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport, serviceWorkers: "block", acceptDownloads: false });
    const page = await context.newPage();
    const getDocumentError = await restrictCaptureRequests(context, page, startUrl, projectPath);

    let title: string;
    let url: URL;
    let image: Buffer;
    try {
      const response = await page.goto(startUrl.href, { waitUntil: "load", timeout: pageTimeout });
      if (!response?.ok()) throw new Error(`HTTP ${response?.status() ?? "response unavailable"}`);
      await page.locator("body").waitFor({ state: "visible", timeout: pageTimeout });
      title = (await page.title()).trim();
      url = new URL(page.url());
      image = await page.screenshot({ type: "png", timeout: pageTimeout });
    } catch (error) {
      const reason = getDocumentError() ?? error;
      throw new Error(`Could not capture ${startUrl.href}: ${reason instanceof Error ? reason.message : reason}`, { cause: reason });
    }

    const captureFile = "captures/viewport.png";
    const capturedAt = new Date().toISOString();
    const run: AnalysisRun = {
      schemaVersion: 1,
      projectPath,
      viewport,
      startUrl: startUrl.href,
      startedAt,
      finishedAt: capturedAt,
      screens: [{
        id: "screen-1",
        title: title || url.pathname,
        pathname: url.pathname,
        instances: [{
          id: "instance-1",
          url: url.href,
          initialStateId: "initial",
          states: [{
            id: "initial",
            url: url.href,
            capture: { kind: "viewport", file: captureFile, ...viewport, capturedAt },
          }],
        }],
      }],
    };

    await mkdir(outputDirectory, { recursive: true });
    const directory = await mkdtemp(join(outputDirectory, "run-"));
    try {
      await mkdir(join(directory, "captures"));
      await writeFile(join(directory, captureFile), image);
      // JSON 저장을 마친 뒤 공개 경로로 옮겨 독자가 일부만 저장된 결과를 열지 않게 한다.
      const pendingManifest = join(directory, "result.tmp");
      await writeFile(pendingManifest, JSON.stringify(run, null, 2) + "\n");
      await rename(pendingManifest, join(directory, "result.json"));
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    return directory;
  } finally {
    await browser.close();
  }
}
