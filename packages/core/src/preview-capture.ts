import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { createElementAnalyzer } from "./analyze-elements.js";
import { capturePage } from "./capture-page.js";
import type { Capture, NetworkSettings, PrivacySettings, PreviewReport, ReadinessSettings, ScreenNetwork, Viewport } from "./result.js";
import type { PreviewPlan } from "./plan.js";

/** 한 브라우저에서 진행 중인 동일 입력만 공유하고, 대기 순서대로 격리 컨텍스트를 연다. */
function previewQueue(slots: number) {
  const waiting: Array<() => void> = [];
  const pending = new Map<string, ReturnType<typeof capturePage>>();
  return (key: string, render: () => ReturnType<typeof capturePage>) => {
    const running = pending.get(key);
    if (running) return running;
    const ready = new Promise<void>((start) => {
      if (slots > 0) {
        slots--;
        start();
      } else waiting.push(start);
    });
    const task = ready.then(render).finally(() => {
      pending.delete(key);
      const next = waiting.shift();
      if (next) next();
      else slots++;
    });
    pending.set(key, task);
    return task;
  };
}

/** 앱 재생과 같은 요청 정책과 DOM 캡처를 사용한다. 프리뷰에는 앱 세션이나 관찰 전이를 만들지 않는다. */
export async function openPreviewBrowser(projectPath: string, viewport: Viewport, readiness: ReadinessSettings, privacy: PrivacySettings,
  appDirectory = projectPath, jobs = 4) {
  if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error("Preview concurrency must be a positive integer.");
  const browser = await chromium.launch();
  const analyze = createElementAnalyzer(projectPath, () => undefined, appDirectory);
  const schedule = previewQueue(jobs);
  return {
    close: () => browser.close(),
    async capture(url: URL, modulePath: string, plan: PreviewPlan, network: NetworkSettings,
      output: string, id: string): Promise<{ frame?: PreviewReport["frame"]; reason: string; evidence: string[]; network?: ScreenNetwork;
        observations?: { heading?: string; controls: { name: string; sourceSelector?: string; file?: string; line?: number }[] } }> {
      const steps = plan.steps.map(({ selector, label, expect, input }, index) => ({
        selector, label, previewInput: input ?? undefined, expect: index + 1 === plan.steps.length ? {
          visible: [...expect.visible, ...plan.expect.visible], hidden: [...expect.hidden, ...plan.expect.hidden], text: [...expect.text, ...plan.expect.text],
        } : expect,
      }));
      // 모듈 URL에 props와 Provider가 반영된다. 조회 응답과 검증 조건까지 같을 때만 캡처를 공유하고 파일은 대상별로 저장한다.
      const key = JSON.stringify([url.href, modulePath, network, steps, plan.expect]);
      const visit = await schedule(key, () => capturePage(browser, url, projectPath, network, viewport, { ...readiness, screens: [] },
        steps, Date.now() + 20_000, { mask: privacy.mask, previewModule: modulePath, appDirectory }, steps.length ? undefined : plan.expect));
      const reported = visit.network.blocked.slice(0, 20).map(({ url, method, operation, reason }) =>
        [method, new URL(url).pathname, operation, reason].filter(Boolean).join(" · "));
      const evidence = [...new Set([...reported, ...visit.consoleErrors, ...(visit.network.renderFailures ?? [])])];
      const elements = analyze(visit.elements ?? [], visit.ok ? visit.url : url).map(({ action, ...element }) => element);
      const observations = { heading: visit.ok ? visit.heading : undefined, controls: elements.filter(({ sourceSelector }) => sourceSelector).slice(0, 24)
        .map(({ name, sourceSelector, source }) => ({ name: name.slice(0, 180), sourceSelector, file: source?.file, line: source?.line })) };
      if (!visit.ok) return { reason: visit.error.message, evidence, network: visit.network, observations };
      if (visit.readiness.status !== "ready" || visit.access || visit.url.pathname !== url.pathname) {
        return { reason: visit.readiness.reasons.join(" ") || "The preview left its assigned document.", evidence,
          network: visit.network, observations };
      }
      const file = "captures/preview-" + id + ".png";
      await writeFile(join(output, file), visit.image);
      const capture = { kind: "viewport" as const, file, ...viewport, capturedAt: visit.capturedAt };
      const fullFile = "captures/preview-" + id + "-full.png";
      let fullCapture: Capture | undefined;
      if (visit.fullImage) {
        await writeFile(join(output, fullFile), visit.fullImage);
        fullCapture = { kind: "full-page", file: fullFile, width: visit.fullImage.readUInt32BE(16), height: visit.fullImage.readUInt32BE(20),
          capturedAt: visit.capturedAt, scrollRegions: visit.scrollRegions };
      }
      return { frame: { id, url: visit.url.href, heading: visit.heading, capture, fullCapture, scrollCaptureIssue: visit.scrollCaptureIssue, elements,
        renderedComponents: analyze.publicTree(visit.renderedComponents), simulations: visit.simulations,
        readiness: visit.readiness, network: visit.network, visual: visit.visual }, reason: "Preview rendered and passed its visible assertion.",
        evidence, network: visit.network, observations };
    },
  };
}
