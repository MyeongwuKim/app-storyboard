import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { analysisTrace } from "@app-storyboard/core/capture";
import { writeWireframeRun } from "../packages/cli/dist/wireframe-analysis.js";
import { writeAnalysisResult } from "../packages/cli/dist/analysis-cache.js";

test("CLI publishes the trace for the final manifest and replaces stale evidence on rewrite", async t => {
  const projectPath = await mkdtemp(join(tmpdir(), "cli-trace-"));
  t.after(() => rm(projectPath, { recursive: true, force: true }));
  const directory = await writeWireframeRun({
    schemaVersion: 1, projectPath, app: { summary: "", stack: [], devScript: null },
    inventory: { skillHash: "", fingerprint: "", files: [] }, scenarios: [], fixtures: [], diagnostics: [], targets: [],
  }, projectPath);
  const json = async name => JSON.parse(await readFile(join(directory, name), "utf8"));
  const run = await json("result.json");
  const trace = await json("analysis-trace.json");
  assert.deepEqual(trace, JSON.parse(JSON.stringify(analysisTrace(run))));
  run.discovery.inventory.analyzed++;
  await writeAnalysisResult(directory, run);
  const updated = await json("analysis-trace.json");
  assert.notDeepEqual(updated, trace);
  assert.deepEqual(updated, JSON.parse(JSON.stringify(analysisTrace(await json("result.json")))));
  await assert.rejects(writeAnalysisResult(directory, { ...run, screens: null }));
  assert.deepEqual(await json("analysis-trace.json"), updated);
  assert.deepEqual(await json("result.json"), run);
});

test("preview-only isolated manifests keep both a fresh trace and a verifiable guest scope", async t => {
  const { analyzeHybrid } = await import("../packages/cli/dist/hybrid-analysis.js");
  const { resolveCaptureOptions } = await import("../packages/cli/dist/config.js");
  const { verifyCachedCapture } = await import("../packages/cli/dist/visual-refresh.js");
  const projectPath = await mkdtemp(join(tmpdir(), "preview-trace-"));
  t.after(() => rm(projectPath, { recursive: true, force: true }));
  const options = resolveCaptureOptions({}, projectPath,
    { projectPath, outputDirectory: projectPath, settings: { isolatedExploration: true } }, "http://127.0.0.1:5173");
  const plan = { schemaVersion: 1, projectPath, app: { summary: "", stack: [], devScript: null },
    inventory: { skillHash: "", fingerprint: "", files: [] }, scenarios: [], fixtures: [], diagnostics: [], targets: [] };
  const { directory } = await analyzeHybrid(options, plan, { jobs: 1, attempts: 1, limit: 1 });
  const run = JSON.parse(await readFile(join(directory, "result.json"), "utf8"));
  assert.equal(run.discovery.previewOnly, true);
  await verifyCachedCapture(options, { directory, run, plan });
  const trace = JSON.parse(await readFile(join(directory, "analysis-trace.json"), "utf8"));
  assert.deepEqual(trace, JSON.parse(JSON.stringify(analysisTrace(run))));
});
