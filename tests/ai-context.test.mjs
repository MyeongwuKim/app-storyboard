import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openAnalysisCache } from "../packages/cli/dist/analysis-cache.js";
import { resolveCaptureOptions } from "../packages/cli/dist/config.js";
import { compactObservations } from "../packages/cli/dist/observations.js";
import * as analysis from "../packages/cli/dist/analyze.js";

test("clicks share the exact control evidence and retain distinct handler evidence", () => {
  const source = { file: "app.jsx", line: 2, column: 3, snippet: "<button>Talk</button>" };
  const handler = { file: "app.jsx", line: 1, column: 4, snippet: "function talk() {}" };
  const other = { ...handler, line: 8 };
  const observations = { frames: [{ controls: [{ source, handler, name: "Talk", calls: [] }] }],
    clicks: [handler, other].map(fn => ({ source, handler: fn, label: "Talk" })), failures: [], reads: [] };
  const result = compactObservations(observations, new Map(), []);
  assert.equal(result.clicks.length, 2);
  const first = result.clicks[0];
  assert.equal(first.evidenceIndex, result.frames[0].controls[0].evidenceIndex);
  assert.equal(first.source, undefined);
  assert.equal(first.handler, undefined);
  assert.equal(first.label, "Talk");
  assert.deepEqual(result.controlEvidence[first.evidenceIndex].handler, handler);
  assert.deepEqual(result.clicks[1].handler, other);
});

test("only identical guest review requests share responses across pass budgets", async t => {
  const root = await mkdtemp(join(tmpdir(), "ai-review-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const options = resolveCaptureOptions({}, root, { projectPath: root, outputDirectory: root, settings: {} }, "http://localhost:4321");
  let calls = 0;
  async function request(budget, { overrides = {}, full = false, source = "same", key = "same", engine = "runtime" } = {}) {
    const runtime = await openAnalysisCache(root, root, { budget }, full, engine);
    const cache = await analysis.feedbackCache({ ...options, ...overrides }, source, runtime);
    return cache.remembered(key, value => value, async () => ++calls, value => value > 0);
  }
  assert.equal(await request(2), 1);
  assert.equal(await request(4), 1);
  assert.equal(await request(5, { source: "changed" }), 2);
  assert.equal(await request(6, { key: "different-observations" }), 3);
  assert.equal(await request(7, { overrides: { isolatedExploration: true } }), 4);
  assert.equal(await request(8, { overrides: { storageStatePath: "test" } }), 5);
  assert.equal(await request(9, { overrides: { storageStatePath: "test" } }), 6);
  assert.equal(await request(10, { engine: "other" }), 7);
  assert.equal(await request(11, { full: true }), 8);
  assert.equal(await request(12, { overrides: { isolatedExploration: true, explorationMode: "fast" } }), 9);
  assert.equal(await request(13, { overrides: { isolatedExploration: true, explorationMode: "full" } }), 10);
});
