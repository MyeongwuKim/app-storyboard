import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { createElementAnalyzer } from "./analyze-elements.js";
import { capturePage } from "./capture-page.js";
import type { Capture, NetworkSettings, PrivacySettings, PreviewReport, ReadinessSettings, ScreenNetwork, Viewport } from "./result.js";
import type { PreviewPlan } from "./plan.js";

/** 앱 재생과 같은 요청 정책과 DOM 캡처를 사용한다. 프리뷰에는 앱 세션이나 관찰 전이를 만들지 않는다. */
export async function openPreviewBrowser(projectPath: string, viewport: Viewport, readiness: ReadinessSettings, privacy: PrivacySettings,
  appDirectory = projectPath) {
  const browser = await chromium.launch();
  const analyze = createElementAnalyzer(projectPath, () => undefined, appDirectory);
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
      const visit = await capturePage(browser, url, projectPath, network, viewport, { ...readiness, screens: [] },
        steps, Date.now() + 20_000, { mask: privacy.mask, previewModule: modulePath, appDirectory }, steps.length ? undefined : plan.expect);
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
          capturedAt: visit.capturedAt };
      }
      return { frame: { id, url: visit.url.href, heading: visit.heading, capture, fullCapture, elements,
        readiness: visit.readiness, network: visit.network }, reason: "Preview rendered and passed its visible assertion.",
        evidence, network: visit.network, observations };
    },
  };
}
