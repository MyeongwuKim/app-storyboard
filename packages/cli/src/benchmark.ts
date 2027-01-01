import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { readBoard, runtimeFile } from "./direct-board.js";
import { compare, facts, score } from "./benchmark-score.js";
import type { BrowserCase } from "./benchmark-browser.js";
import { reportHtml } from "./benchmark-report.js";

const digest = (input: Buffer | string) => createHash("sha256").update(input).digest("hex");
const identity = (data: unknown) => digest(JSON.stringify(data));
function regular(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw Error("Expected local regular file up to 64 MiB");
  return readFileSync(file);
}
function below(dir: string, name: string) {
  const path = resolve(dir, name);
  if (!path.startsWith(dir + sep) || realpathSync(path) !== path)
    throw Error("Expected file inside benchmark root");
  return path;
}
type Sample = {
  sourceCommit: string;
  conditions: string;
  sourceRefs: string[];
  samples: Record<string, Parameters<typeof score>[1]>;
};

// 정답 파일을 분석기나 모델에 넘기지 않는다. 명시적으로 고정한 입력만 읽고 결과는 새 경로에 쓴다.
export async function benchmarkCommand(args: string[], cwd: string) {
  const str = { type: "string" } as const;
  const { values: v } = parseArgs({
    args,
    options: {
      board: str,
      truth: str,
      output: str,
      baseline: str,
      version: str,
      "trusted-html": { type: "boolean" },
      usage: str,
      cases: str,
      show: str,
      project: str,
      map: str,
      gate: { type: "boolean" },
    },
  });
  const json = (path: string) => JSON.parse(regular(resolve(cwd, path)).toString("utf8"));
  if (v.show) {
    const { summary, comparison } = json(v.show);
    console.log(JSON.stringify({ summary, comparison }, null, 2));
    return;
  }
  if (!v.output || !v.board) throw Error("Use benchmark --board file.json --output new-directory");
  const start = Date.now();
  const output = resolve(cwd, v.output);
  const b = await readBoard(cwd, v.board);
  const truth: Sample | undefined = v.truth ? json(v.truth) : undefined;
  if (
    v.truth &&
    (!truth ||
      !truth.conditions ||
      !truth.sourceCommit ||
      !Array.isArray(truth.sourceRefs) ||
      !truth.sourceRefs.length ||
      !truth.samples ||
      !Object.keys(truth.samples).length)
  )
    throw Error("Incomplete benchmark reference");
  const cases: BrowserCase[] = v.cases ? json(v.cases) : [];
  if (!Array.isArray(cases) || new Set(cases.map((c) => c.id)).size !== cases.length)
    throw Error("Expected distinct case IDs");
  const resources = cases.map((c) => {
    if (!/\.(png|html)$/.test(c.reference)) throw Error("Expected frozen PNG or standalone HTML");
    if (c.reference.endsWith(".html") && !v["trusted-html"])
      throw Error("Review standalone reference first and explicitly pass --trusted-html");
    const file = below(realpathSync(dirname(resolve(cwd, v.cases!))), c.reference);
    return { file, hash: digest(regular(file)) };
  });
  const { progress } = await import(runtimeFile("runner/quality.mjs"));
  const stages = progress(b);
  let service,
    graphStatus = "unverified";
  if (v.map) {
    const path = resolve(cwd, v.map);
    if (join(dirname(path), "map.json") !== path) throw Error("Expected map.json");
    regular(path);
    const { serviceMap } = await import(runtimeFile("runner/orchestrate.mjs"));
    try {
      service = serviceMap(dirname(path), b);
      graphStatus = "linked";
    } catch {
      graphStatus = "broken";
    }
  }
  const { rows, unresolved } = facts(b, service);
  const losses: Record<string, number> = Object.create(null);
  if (v.map) losses.graph = Number(graphStatus === "broken");
  const scores: Record<string, ReturnType<typeof score>> = Object.create(null);
  const skipped: string[] = [];
  for (const [category, sample] of Object.entries(truth?.samples ?? {})) {
    if (!Object.hasOwn(rows, category)) throw Error("Unknown benchmark dimension " + category);
    if (!service && ["groups", "journeys", "links"].includes(category)) {
      skipped.push(category);
      continue;
    }
    const result = (scores[category] = score(rows[category], sample));
    losses[category + ".fp"] = result.fp;
    losses[category + ".fn"] = result.fn;
    for (const [kind, list] of [
      ["missing", result.missing],
      ["extra", result.extra],
    ] as const)
      for (const row of list) {
        const key = "tuple/" + category + "/" + kind + "/" + JSON.stringify(row);
        losses[key] = (losses[key] ?? 0) + 1;
      }
    if (result.f1 !== null) losses[category + ".error"] = 1 - result.f1;
  }
  const hashes: Record<string, string> = b.metadata.sourceHashes;
  const mismatched: string[] = [];
  if (v.project) {
    const dir = realpathSync(resolve(cwd, v.project));
    for (const [file, hash] of Object.entries(hashes)) {
      try {
        if (digest(regular(below(dir, file))) === hash) continue;
      } catch {
        /* missing or unsafe */
      }
      mismatched.push(file);
    }
  }
  const revision = b.metadata.revision;
  const conflict =
    truth &&
    /^[a-f0-9]{7,40}$/i.test(revision) &&
    !revision.startsWith(truth.sourceCommit) &&
    !truth.sourceCommit.startsWith(revision);
  const sourceChecked = !!v.project && Object.keys(hashes).length > 0 && !mismatched.length && !conflict;
  if (conflict || (v.project && !sourceChecked)) skipped.push("source mismatch");
  // 실행 환경, 정답, 원본 및 대표 데이터가 달라진 결과를 동일 버전 시험으로 간주하지 않는다.
  const baseKey =
    (!sourceChecked && v.project) || conflict
      ? ""
      : identity([
          1,
          truth,
          cases,
          resources.map((r) => r.hash),
          sourceChecked && truth ? truth.sourceCommit : [revision, Object.entries(hashes).sort()],
          b.samples,
          !!v.map,
          process.platform,
          process.arch,
          process.version,
        ]);
  mkdirSync(output, { mode: 0o700 });
  const save = (file: string, body: string) =>
    writeFileSync(join(output, file), body, { flag: "wx", mode: 0o600 });
  const { render } = await import(runtimeFile("renderer/render.mjs"));
  save("board.html", render(b, { map: service }));
  const capture = async () => {
    if (!cases.length) return [];
    try {
      if (!sourceChecked || !truth) throw Error("Visual comparison requires matched --project and --truth");
      const { compareBrowser } = await import("./benchmark-browser.js");
      return await compareBrowser(
        join(output, "board.html"),
        cases.map((c, i) => ({ ...c, reference: resources[i].file })),
        output,
      );
    } catch (error) {
      return cases.map((c) => ({
        id: c.id,
        status: "unverified",
        images: [],
        reason: String(error).split("\n")[0],
        metrics: {} as Record<string, number>,
      }));
    }
  };
  const visual = await capture();
  const observed: string[] = [];
  for (const c of visual) {
    if (c.status !== "measured") skipped.push(c.id);
    for (const [metric, value] of Object.entries(c.metrics)) {
      if (c.metrics.viewport && ["geometry", "style", "pixelRatio"].includes(metric)) continue;
      losses["visual." + c.id + "." + metric] = value;
    }
    if (c.metrics.viewport) skipped.push(c.id + " pixels · viewport mismatch");
    if ("selectedDevice" in c && cases.find((x) => x.id === c.id)?.device && !c.selectedDevice)
      skipped.push(c.id + " switch");
    if (c.metrics.elementsUnverified) skipped.push(c.id + " DOM");
    if ("elements" in c && c.elements)
      for (const e of c.elements) {
        if (e.status === "unverified") continue;
        // 없는 요소에 글꼴과 위치 오차 0을 부여하면 복원된 요소가 새 회귀로 보인다.
        const absent = e.differences.includes("missing") || e.differences.includes("unexpected");
        losses[JSON.stringify([c.id, e.id, "visibility"])] = Number(absent);
        if (!e.expected || absent || c.metrics.viewport) continue;
        for (const field of [
          ...Object.keys(e.expected).filter((k) => k !== "styles"),
          ...Object.keys(e.expected.styles ?? {}),
        ])
          losses["probe/" + JSON.stringify([c.id, e.id, field])] = Number(e.differences.includes(field));
      }
    if ("actions" in c && c.actions)
      for (const a of c.actions) {
        observed.push(a.status);
        losses[JSON.stringify([c.id, a.index, "action"])] = Number(a.status !== "correct");
      }
  }
  const count = (label: string) => observed.filter((x) => x === label).length;
  const runtime = score(
    [...observed.entries()].flatMap(([i, s]) => (["correct", "wrong"].includes(s) ? [[String(i), s]] : [])),
    {
      expected: [...observed.entries()]
        .filter(([, s]) => ["correct", "wrong", "missing"].includes(s))
        .map(([i]) => [String(i), "correct"]),
    },
  );
  const planned = cases.reduce((n, c) => n + (c.steps?.length ?? 0), 0);
  const runtimeActions = {
    planned,
    correct: count("correct"),
    wrong: count("wrong"),
    missing: count("missing"),
    unavailable: count("unavailable"),
    unverified: planned - observed.length + count("unverified"),
    runtime,
  };
  if (runtimeActions.unverified || runtimeActions.unavailable) skipped.push("runtime actions");
  const browserVersions = [...new Set(visual.flatMap((c) => ("browser" in c ? [c.browser] : [])))];
  const key = baseKey && identity([baseKey, browserVersions]);
  const version = v.version ?? "local";
  const baseline = v.baseline ? json(v.baseline) : undefined;
  const comparison = baseline ? compare(baseline, { key, losses, version, sourceHashes: hashes }) : undefined;
  const records = v.usage
    ? regular(resolve(cwd, v.usage))
        .toString("utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];
  const sum = (field: string) =>
    records.length && records.every((r) => Number.isSafeInteger(r.usage?.[field]))
      ? records.reduce((n, r) => n + r.usage[field], 0)
      : null;
  const usage = b.metadata.usage;
  const verdict = !truth
    ? "inventory"
    : comparison?.status === "regression" || comparison?.status === "incomparable"
      ? comparison.status
      : skipped.length
        ? "incomplete"
        : (comparison?.status ?? (Object.values(losses).some((x) => x > 0) ? "differences" : "matched sample"));
  const summary = {
    project: b.project.name,
    version,
    verdict,
    browserVersions,
    baselineVersion: baseline?.version,
    sourceCommit: truth?.sourceCommit ?? revision,
    sourceChecked,
    mismatched,
    inventory: Object.fromEntries(Object.entries(rows).map(([k, r]) => [k, r.length])),
    graphStatus,
    unresolved: unresolved.length,
    skipped,
    device: b.project.devices ?? null,
    usage: {
      ...usage,
      calls: records.length || null,
      inputTokens: sum("input_tokens") ?? usage.inputTokens,
      outputTokens: sum("output_tokens") ?? usage.outputTokens,
      cachedInputTokens: sum("cached_input_tokens"),
      uncachedInputTokens: sum("uncached_input_tokens"),
      analysisMs:
        records.length && records.every((r) => Number.isSafeInteger(r.elapsedMs))
          ? records.reduce((n, r) => n + r.elapsedMs, 0)
          : null,
      evaluationCalls: 0,
    },
    evaluationMs: Date.now() - start,
    comparison: comparison?.status,
    coverage: truth ? "sample" : "inventory only",
  };
  const report = {
    summary,
    key,
    version,
    losses,
    comparison,
    truth,
    scores,
    stages,
    unresolved,
    visual,
    runtimeActions,
    citations: b.sources,
    sourceHashes: hashes,
    conditions: cases.map((c, i) => ({ id: c.id, referenceHash: resources[i].hash })),
  };
  save("report.json", JSON.stringify(report, null, 2));
  save("index.html", reportHtml(report));
  console.log(JSON.stringify({ output, summary }, null, 2));
  if (
    v.gate &&
    (!truth ||
      skipped.length ||
      Object.values(losses).some((n) => n > 0 && !v.baseline) ||
      ["unverified", "regression", "incomparable"].includes(comparison?.status ?? ""))
  )
    process.exitCode = 1;
}
