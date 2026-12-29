import type { CaptureMetrics } from "./result.js";

/** 캡처 작업의 누적 수행 시간과 전체 경과 시간을 독립적으로 기록한다. 읽기 요청은 로드·안정화와 겹칠 수 있다. */
export function createCaptureMetrics() {
  const started = performance.now();
  const stages: CaptureMetrics["stages"] = {};
  function stage(name: string) {
    return stages[name] ??= { count: 0, elapsedMs: 0, failures: 0, timeouts: 0 };
  }
  function begin(name: string) {
    const entry = stage(name);
    const time = performance.now();
    entry.count++;
    return () => { entry.elapsedMs += performance.now() - time; };
  }
  function failure(name: string, timeout = false) {
    const entry = stage(name);
    entry.failures++;
    if (timeout) entry.timeouts++;
  }
  async function measure<T>(name: string, task: () => Promise<T>) {
    const finish = begin(name);
    try { return await task(); }
    catch (error) {
      failure(name, /timeout|time limit|maxDurationMs/i.test(String(error)));
      throw error;
    } finally { finish(); }
  }
  return {
    begin, failure, measure,
    count(name: string) { stage(name).count++; },
    snapshot(): CaptureMetrics {
      return { wallMs: Math.round(performance.now() - started), stages: Object.fromEntries(
        Object.entries(stages).map(([name, item]) => [name, { ...item, elapsedMs: Math.round(item.elapsedMs) }])) };
    },
  };
}

export type CaptureMeasurement = ReturnType<typeof createCaptureMetrics>;
