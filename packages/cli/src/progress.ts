import { AsyncLocalStorage } from "node:async_hooks";
import type { AuthTerminal } from "./auth-interaction.js";
import type { CaptureMetrics } from "@app-storyboard/core/result";

export const analysisStages = {
  project: "Locate project",
  cache: "Check cache and checkpoints",
  source: "Analyze source files",
  relationships: "Integrate screen and component relationships",
  auth: "Check authentication",
  data: "Analyze APIs and prepare mock data",
  render: "Render original screens",
  review: "Review missing screens and retry",
  code: "Build code flow",
  viewer: "Start storyboard viewer",
};

export type Stage = keyof typeof analysisStages;
export type StageStatus = "pending" | "running" | "waiting" | "done" | "reused" | "skipped" | "partial" | "failed";
type Usage = { calls: number; inputTokens: number; cachedInputTokens: number; outputTokens: number };
export type StageMetrics = { elapsedMs: number; waitingMs: number; aiCalls: number; aiCacheHits: number; aiInputBytes: number; aiTimeouts: number; aiUsage?: Usage };
type Measurement = {
  budget: AiBudget;
  started: number; files: Set<string>; batches: number;
  active?: { stage: Stage; since: number; waiting: boolean };
  stages: Partial<Record<Stage, StageMetrics>>;
  reuse: { files?: number; relationships?: number; captures?: number; transitions?: number; fixtures?: number;
    apiContracts?: number; fixtureData?: number; relationshipUnits?: number };
};
export type ProgressMetrics = {
  files?: { done: number; total: number; reused: number; requested: number };
  batches?: { round: number; first: number; last: number; total: number };
  relationships?: { done: number; total: number; reused?: number };
  screens?: { label?: string; discovered: number; rendered?: number; failed?: number };
  rendering?: { pass: number; budget: number; retries: number };
  reusedCaptures?: number;
  reusedTransitions?: number;
  reusedProfiles?: number;
  reusedContracts?: number;
  reusedFixtureData?: number;
  captureMetrics?: CaptureMetrics;
  analysis?: { stages: Measurement["stages"]; active?: Measurement["active"] };
};
export type ProgressEvent =
  | { type: "project"; project: string; app?: string; framework?: string }
  | { type: "stage"; stage: Stage; status: StageStatus; task?: string }
  | { type: "metrics"; values: ProgressMetrics }
  | { type: "checkpoint"; path: string }
  | { type: "notice"; text: string }
  | { type: "output"; text: string };
type ProgressSink = { send: (event: ProgressEvent) => void; auth: AuthTerminal; prompt: <T>(ask: () => Promise<T>) => Promise<T> };
const progress = new AsyncLocalStorage<ProgressSink>();
const measurement = new AsyncLocalStorage<Measurement>();

type AiBudget = { limit?: number; used: number; blocked?: Error };
let standalone: AiBudget | undefined;
function aiBudget(): AiBudget {
  const value = process.env.APP_STORYBOARD_MAX_AI_CALLS;
  if (value === undefined) return { used: 0 };
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error("APP_STORYBOARD_MAX_AI_CALLS must be a non-negative safe integer.");
  }
  return { limit: Number(value), used: 0 };
}

/** 동시 작업과 재시도가 같은 실행의 한도를 공유한다. 캐시를 통과한 직후 프로세스 생성 전에 동기적으로 차감한다. */
export function reserveAiCall() {
  const budget = measurement.getStore()?.budget ?? (standalone ??= aiBudget());
  if (budget.limit !== undefined && budget.used >= budget.limit) {
    if (!budget.blocked) {
      budget.blocked = new Error(`AI call limit reached (APP_STORYBOARD_MAX_AI_CALLS=${budget.limit}). No more Codex processes will start in this analysis.`);
      analysisLog(budget.blocked.message, true);
    }
    throw budget.blocked;
  }
  budget.used++;
}

/** 마지막 허용 호출이 성공하면 캐시만으로 나머지 작업을 완료할 수 있다. 실제 요청이 거절됐을 때만 중단한다. */
export function aiLimitError() {
  return (measurement.getStore()?.budget ?? standalone)?.blocked;
}

function stageMetrics(state: Measurement, stage: Stage) {
  return state.stages[stage] ??= { elapsedMs: 0, waitingMs: 0, aiCalls: 0, aiCacheHits: 0, aiInputBytes: 0, aiTimeouts: 0 };
}

function closeStage(state: Measurement, now: number) {
  const active = state.active;
  if (!active) return;
  stageMetrics(state, active.stage)[active.waiting ? "waitingMs" : "elapsedMs"] += Math.round(now - active.since);
  state.active = undefined;
}

/** 실제 활동 시간과 인증 입력 대기 시간을 구분하고, 에이전트 호출과 입력 바이트를 단계별로 집계한다. */
export function measureAnalysis<T>(run: () => Promise<T>) {
  const state: Measurement = { started: performance.now(), files: new Set(), batches: 0, stages: {}, reuse: {}, budget: aiBudget() };
  return measurement.run(state, async () => {
    try { return await run(); }
    finally {
      const now = performance.now();
      closeStage(state, now);
      const stages = Object.values(state.stages);
      analysisLog("Analysis metrics: " + JSON.stringify({ files: state.files.size, batches: state.batches,
        aiCallLimit: state.budget.limit, aiLimitReached: state.budget.blocked ? true : undefined,
        aiCalls: stages.reduce((total, item) => total + item.aiCalls, 0),
        aiInputBytes: stages.reduce((total, item) => total + item.aiInputBytes, 0),
        aiUsage: stages.reduce<Usage | undefined>((total, item) => item.aiUsage ? addUsage(total, item.aiUsage) : total, undefined),
        aiCacheHits: stages.reduce((total, item) => total + item.aiCacheHits, 0),
        aiTimeouts: stages.reduce((total, item) => total + item.aiTimeouts, 0),
        elapsedMs: Math.round(now - state.started), reuse: state.reuse, stages: state.stages }));
    }
  });
}

/** 캐시 조회와 실제 호출을 구분한다. 입력 바이트는 민감 값이 제거된 뒤 전송한 프롬프트 길이다. */
export function countAnalysis(kind: "batch" | "call" | "hit" | "timeout", files: readonly string[] = [], bytes = 0, stage?: Stage) {
  const state = measurement.getStore();
  if (!state) return;
  for (const file of files) state.files.add(file);
  if (kind === "batch") state.batches++;
  if (kind !== "batch") {
    const current = stage ?? state.active?.stage ?? "cache";
    const metrics = stageMetrics(state, current);
    if (kind === "call") { metrics.aiCalls++; metrics.aiInputBytes += bytes; }
    else if (kind === "hit") metrics.aiCacheHits++;
    else metrics.aiTimeouts++;
    reportMeasurement(state);
    return current;
  }
}

function addUsage(previous: Usage | undefined, value: Usage) {
  return { calls: (previous?.calls ?? 0) + value.calls,
    inputTokens: (previous?.inputTokens ?? 0) + value.inputTokens,
    cachedInputTokens: (previous?.cachedInputTokens ?? 0) + value.cachedInputTokens,
    outputTokens: (previous?.outputTokens ?? 0) + value.outputTokens };
}

/** Codex가 사용량을 보고한 호출만 합산한다. 캐시 입력은 전체 입력 토큰에 포함된 수치다. */
export function recordUsage(stage: Stage, usage: Omit<Usage, "calls">) {
  const state = measurement.getStore();
  if (!state) return;
  const metrics = stageMetrics(state, stage);
  metrics.aiUsage = addUsage(metrics.aiUsage, { calls: 1, ...usage });
  reportMeasurement(state);
}

/** 계약 인덱스와 fixture 원문 재사용은 화면 검증 재사용과 별도로 누적한다. */
export function countDataReuse(kind: "apiContracts" | "fixtureData" | "relationshipUnits", count: number) {
  const state = measurement.getStore();
  if (!state) return;
  state.reuse[kind] = (state.reuse[kind] ?? 0) + count;
  reportProgress({ type: "metrics", values: {
    reusedContracts: state.reuse.apiContracts, reusedFixtureData: state.reuse.fixtureData,
  } });
}
function reportMeasurement({ stages, active }: Measurement) {
  if (hasAnalysisProgress()) reportProgress({ type: "metrics", values: { analysis: { stages, active } } });
}

/** 실행 단위로 분석 이벤트 수신자를 연결한다. 일반 텍스트 모드에서는 수신자가 없다. */
export function withAnalysisProgress<T>(sink: ProgressSink, run: () => Promise<T>) {
  return progress.run(sink, run);
}

/** 분석 엔진이 계산한 상태만 전달하며 분석 결과나 로그 문구를 해석하지 않는다. */
export function reportProgress(event: ProgressEvent) {
  const reuse = measurement.getStore()?.reuse;
  if (reuse && event.type === "metrics") {
    const { files, relationships, reusedCaptures, reusedTransitions, reusedProfiles } = event.values;
    if (files) reuse.files = files.reused;
    if (relationships?.reused !== undefined) reuse.relationships = relationships.reused;
    if (reusedCaptures !== undefined) reuse.captures = reusedCaptures;
    if (reusedTransitions !== undefined) reuse.transitions = reusedTransitions;
    if (reusedProfiles !== undefined) reuse.fixtures = reusedProfiles;
  }
  progress.getStore()?.send(event);
}

export function hasAnalysisProgress() {
  return Boolean(progress.getStore());
}

export function reportStage(stage: Stage, status: StageStatus, task?: string) {
  const state = measurement.getStore();
  if (state) {
    const now = performance.now();
    const active = state.active;
    const waiting = status === "waiting";
    if (status === "running" || waiting) {
      if (active?.stage !== stage || active.waiting !== waiting) {
        closeStage(state, now);
        state.active = { stage, since: now, waiting };
      }
    } else if (active?.stage === stage) closeStage(state, now);
    reportMeasurement(state);
  }
  reportProgress({ type: "stage", stage, status, task });
}

/** 상세 로그는 텍스트 모드에서 출력하고, 대시보드는 중요한 안내만 한 줄로 표시한다. */
export function analysisLog(text: string, notice = false) {
  const sink = progress.getStore();
  if (!sink) console.error(text);
  else if (notice) sink.send({ type: "notice", text });
}

/** 결과 경로와 뷰어 주소는 대시보드가 내려간 뒤에도 터미널에 남긴다. */
export function analysisOutput(text: string) {
  const sink = progress.getStore();
  if (sink) sink.send({ type: "output", text });
  else console.log(text);
}

/** Ink가 인증 화면을 표시할 때 입력과 상태를 같은 터미널에 전달한다. */
export function authenticationTerminal() {
  return progress.getStore()?.auth;
}

/** 대화형 대시보드에서는 인증 화면을 열고 텍스트 모드에서는 기존 입력을 사용한다. */
export function withAnalysisPrompt<T>(ask: () => Promise<T>) {
  const sink = progress.getStore();
  return sink ? sink.prompt(ask) : ask();
}

/** 소스 보드를 저장할 때 현재 분석 범위에서 보고된 사용량만 남긴다. */
export function sourceUsage() {
  const state = measurement.getStore();
  if (!state) return;
  const stages = Object.values(state.stages);
  const usage = stages.reduce<Usage | undefined>((sum, stage) =>
    stage.aiUsage ? addUsage(sum, stage.aiUsage) : sum, undefined);
  const calls = stages.reduce((sum, stage) => sum + stage.aiCalls, 0);
  return {
    calls, cached: stages.reduce((sum, stage) => sum + stage.aiCacheHits, 0),
    input: usage?.calls === calls ? usage.inputTokens : undefined,
    output: usage?.calls === calls ? usage.outputTokens : undefined,
  };
}
