import { routeLocation } from "@app-storyboard/core/router-location";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { coverageReport, eligibleEvent } from "@app-storyboard/core/exploration-stats";
import { viewportSettingsSchema } from "@app-storyboard/core/result";
import type { AnalysisRun, Viewport } from "@app-storyboard/core/result";
import { writeCache } from "./analysis-cache.js";
import { fingerprint } from "./inventory.js";
import type { AuthPrompt } from "./auth-interaction.js";

const presets = [
  { value: "1", label: "Mobile", viewport: { width: 390, height: 844 } },
  { value: "2", label: "Desktop", viewport: { width: 1440, height: 900 } },
  { value: "3", label: "Tablet", viewport: { width: 768, height: 1024 } },
];

type Ask = (question: Extract<AuthPrompt, { kind: "menu" | "input" }>) => Promise<string | null>;
export type AnalysisAction = "initial" | "resume" | "another-root" | "changed-files" | "viewport";
export type AnalysisSelection = { viewport?: Viewport; tabs?: string[]; scopeChosen?: boolean };
export type AnalysisWorkflow = { action: AnalysisAction; selection: AnalysisSelection; ask: Ask };
type Preferences = { viewport?: Viewport; tabs?: string[]; incomplete?: boolean };

export type AnalysisSummary = {
  directory: string;
  viewport: Viewport;
  roots: { label: string; path: string }[];
  report: ReturnType<typeof coverageReport>;
  discovered: number;
  rendered: number;
  transitions: number;
  pending: number;
  failed: number;
  partial: boolean;
  diagnostics: string[];
  viewer?: { url: string; close: () => Promise<void> };
};

/** 명시한 프리셋이나 가로×세로 값을 브라우저와 같은 스키마로 확인한다. */
export function parseViewport(value: string) {
  const preset = presets.find(({ label }) => label.toLowerCase() === value.toLowerCase() || label === "Desktop" && value === "web");
  const dimensions = /^(\d+)[x×](\d+)$/i.exec(value.trim());
  return viewportSettingsSchema.parse(preset?.viewport ?? (dimensions ?
    { width: Number(dimensions[1]), height: Number(dimensions[2]) } : value));
}

export function preferencesFile(output: string, project: string, app: string) {
  return join(output, "preferences-" + fingerprint(JSON.stringify([project, app])).slice(0, 20) + ".json");
}

/** 잘못되거나 이전 형식인 환경 설정은 기본값을 사용한다. */
export async function readPreferences(file: string): Promise<Preferences> {
  try {
    const value = JSON.parse(await readFile(file, "utf8")) as Preferences;
    const viewport = value.viewport && viewportSettingsSchema.safeParse(value.viewport);
    return { viewport: viewport && viewport.success ? viewport.data : undefined,
      tabs: Array.isArray(value.tabs) && value.tabs.every((tab) => typeof tab === "string") ? value.tabs : undefined,
      incomplete: value.incomplete === true };
  } catch { return {}; }
}

export async function savePreferences(file: string, settings: Preferences) {
  await mkdir(dirname(file), { recursive: true });
  await writeCache(file, settings);
}

/** 저장 해상도가 선택된 상태로 메뉴를 열고, 사용자 지정값은 두 정수 입력에서 구성한다. */
export async function chooseViewport(ask: Ask, current: Viewport, cancel = false): Promise<Viewport> {
  for (;;) {
    const selected = presets.find(({ viewport }) => viewport.width === current.width && viewport.height === current.height)?.value ?? "4";
    const choice = await ask({ kind: "menu", title: "Capture viewport", selected, escape: cancel ? "back" : undefined, choices: [
      ...presets.map(({ value, label, viewport }) => ({ value, label: `${label} · ${viewport.width} × ${viewport.height}` })),
      { value: "4", label: "Custom viewport", description: selected === "4" ? `Current: ${current.width} × ${current.height}` : "Enter the width and height." },
    ] });
    if (choice === "back") return current;
    const preset = presets.find(({ value }) => value === choice);
    if (preset) return preset.viewport;
    const hint = "Enter a positive whole number, or press Esc to return.";
    const width = await ask({ kind: "input", title: "Viewport width", hint, initial: selected === "4" ? String(current.width) : undefined });
    if (!width || !/^\d+$/.test(width)) continue;
    const height = await ask({ kind: "input", title: "Viewport height", hint, initial: selected === "4" ? String(current.height) : undefined });
    if (!height || !/^\d+$/.test(height)) continue;
    const checked = viewportSettingsSchema.safeParse({ width: Number(width), height: Number(height) });
    if (checked.success) return checked.data;
  }
}

/** 소스에서 확인한 Root 목록으로 범위를 선택하며 이전 실행은 같은 Root를 이어 받는다. */
export async function chooseRoots(ask: Ask, roots: AnalysisSummary["roots"], previous: Preferences, direct = false): Promise<{ tabs?: string[]; resume?: boolean }> {
  if (!roots.length) return {};
  if (!direct) {
    const scope = await ask({ kind: "menu", title: "Analysis scope", choices: [
      { value: "1", label: "Analyze the entire app" },
      { value: "2", label: "Choose a root or tab" },
      ...(previous.incomplete ? [{ value: "3", label: "Resume incomplete analysis" }] : []),
    ] });
    if (scope === "3") return { tabs: previous.tabs?.filter((tab) => roots.some(({ path }) => path === tab)), resume: true };
    if (scope !== "2") return {};
  }
  const choice = await ask({ kind: "menu", title: "Choose a root", escape: "back", choices: roots.map(({ path, label }, index) =>
    ({ value: String(index + 1), label, description: path })) });
  if (choice === "back") return chooseRoots(ask, roots, previous);
  const root = roots[Number(choice) - 1];
  return root ? { tabs: [root.path] } : {};
}

/** 완료 화면은 실제 렌더링, 클릭 재생 및 미검증 이벤트를 각각 집계한다. */
export function summarizeRun(run: AnalysisRun, directory: string): AnalysisSummary {
  const events = run.exploration?.events ?? [];
  const recheck = events.filter(event => eligibleEvent(event) && ["discovered", "deferred", "blocked"].includes(event.status));
  const report = coverageReport(run);
  const { done: rendered, total: discovered } = report.primary;
  return { directory, viewport: run.viewport, report,
    roots: (run.navigation?.roots ?? []).map(({ url, label }) => ({ path: routeLocation(new URL(url)).pathname, label })),
    discovered, rendered, transitions: report.activity.verifiedTransitions,
    pending: recheck.length, failed: report.events.failed,
    partial: report.partial,
    diagnostics: [...new Set([
      ...events.filter(({ status }) => status === "failed").flatMap(({ reason }) => reason ?? []),
      ...recheck.flatMap(({ reason }) => reason ?? []),
      ...run.discovery?.diagnostics ?? [],
    ])].slice(0, 10),
  };
}
