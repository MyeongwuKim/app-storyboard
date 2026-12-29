import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { startProject } from "./support/project.mjs";
import { captureStoryboard } from "@app-storyboard/core/capture";
import { resolveCaptureOptions, resolveProjectSettings } from "../packages/cli/dist/config.js";
import { summarizeRun } from "../packages/cli/dist/analysis-selection.js";

const cli = fileURLToPath(new URL("../packages/cli/bin/app-storyboard.js", import.meta.url));
const viewport = { width: 390, height: 844 };
const url = "http://localhost:5173/";
const date = "2026-01-01T00:00:00.000Z";
const endpoint = stateId => ({ screenId: "s", instanceId: "i", stateId });
const target = (id, kind) => ({ id, title: id, kind, status: "captured", endpoint: endpoint(id),
  path: kind === "route" ? "/" : null, group: null, parentId: kind === "route" ? null : "home",
  requiresAuth: false, preconditions: [], expect: { visible: [], hidden: [], text: [] }, evidence: [] });
function fixture() {
  const states = ["home", "dialog"].map(id => ({ id, url, capture: { ...viewport, kind: "viewport", file: "captures/" + id + ".png", capturedAt: date } }));
  return { schemaVersion: 1, projectPath: "/test", viewport, startUrl: url, startedAt: date, finishedAt: date,
    screens: [{ id: "s", pathname: "/", title: "Home", instances: [{ id: "i", url, initialStateId: "home", states }] }],
    discovery: { inventory: { analyzed: 1, unanalyzed: 0, excluded: 0 }, diagnostics: [],
      targets: [target("home", "route"), target("dialog", "overlay")] },
    transitions: [{ trigger: "scenario-click", from: endpoint("home"), to: endpoint("dialog"), label: "Open" }] };
}
async function report(t, run) {
  const directory = await mkdtemp(join(tmpdir(), "coverage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "result.json"), JSON.stringify(run));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "report", "--result", directory]);
  return JSON.parse(stdout);
}

test("one page and its captured overlay count as two targets in both completion and saved report", async t => {
  const run = fixture();
  const summary = summarizeRun(run, ".");
  assert.deepEqual([summary.rendered, summary.discovered, summary.partial], [2, 2, false]);
  const result = await report(t, run);
  assert.deepEqual(result.primary, { label: "App targets", done: 2, total: 2 });
  assert.equal(result.pages.done, 1);
  assert.equal(result.overlays.done, 1);
  assert.equal(result.activity.verifiedTransitions, 1);
});

test("a pending relationship keeps a fully captured plan resumable, and safety blocks stay separate", async t => {
  const run = fixture();
  run.discovery.structure = { nodes: [], relations: [], screens: {}, features: [], transitions: [],
    relationshipAnalysis: { status: "pending", reviewed: [], pending: ["home"] } };
  run.discovery.targets.push({ ...target("part", "component"), endpoint: undefined, status: "unattempted" });
  const row = { from: endpoint("home"), root: url, name: "Open", elementId: "a" };
  run.transitions[0].elementId = row.elementId;
  run.exploration = { maxNodes: 10, usedNodes: 2, remainingNodes: 8, skippedScreens: 0, skippedActions: 1,
    events: [{ ...row, id: "1", status: "verified", to: endpoint("dialog") },
      { ...row, elementId: "b", id: "2", status: "blocked", cause: "safety" }] };
  const result = await report(t, run);
  assert.equal(result.partial, true);
  assert.equal(result.relationships.total, 1);
  assert.equal(result.primary.total, 2);
  assert.deepEqual([result.events.done, result.events.total, result.activity.safetyBlocked], [1, 1, 1]);
  assert.equal(summarizeRun(run, ".").partial, true);
});

test("a preview-only run does not claim app captures or leave app targets pending", async t => {
  const run = fixture();
  const frame = run.screens[0].instances[0].states[0];
  run.screens = [];
  run.transitions = [];
  run.discovery.targets = [{ ...target("part", "component"), status: "unattempted", endpoint: undefined }];
  frame.visual = { status: "ready", requested: 1, succeeded: 1, visible: 1, loaded: 1, synthetic: 0,
    elapsedMs: 50, resources: [], retry: false };
  run.discovery.previewOnly = true;
  run.discovery.previews = [{ status: "rendered", attempts: [], frame, targetId: "part" }];
  const result = await report(t, run);
  assert.deepEqual(result.primary, { label: "Previews", done: 1, total: 1 });
  assert.equal(result.frames.total, 0);
  assert.equal(result.visual.loaded, 1);
  assert.equal(result.partial, false);
});

test("raw capture counts only ready screens, with image completeness independent of interaction readiness", async t => {
  const run = fixture();
  delete run.discovery;
  const state = run.screens[0].instances[0].states[0];
  state.visual = { status: "partial", requested: 1, succeeded: 0, visible: 1, loaded: 0, synthetic: 0,
    elapsedMs: 400, resources: [], retry: true };
  const result = await report(t, run);
  assert.deepEqual(result.primary, { label: "Screens", done: 1, total: 1 });
  assert.equal(result.visual.partial, 1);
  assert.equal(result.partial, false);
});

test("intentional exclusions and unverified data are distinct from ready screens", async t => {
  const run = fixture();
  delete run.discovery;
  const row = { from: endpoint("home"), root: url, name: "Open", elementId: "a" };
  run.exploration = { maxNodes: 10, usedNodes: 2, remainingNodes: 8, skippedScreens: 0, skippedActions: 1,
    events: [{ ...row, id: "1", status: "blocked", cause: "unsupported" }] };
  const initial = await report(t, run);
  assert.equal(initial.events.total, 0);
  assert.equal(initial.events.excluded, 1);
  assert.equal(initial.partial, false);
  run.screens[0].instances[0].states[0].dataVariant = "empty";
  const empty = await report(t, run);
  assert.equal(empty.data.emptyOnly, 1);
  assert.equal(empty.partial, true);
  assert.equal(empty.primary.done, 1);
  run.screens[0].instances[0].states[1].dataVariant = "populated";
  assert.equal((await report(t, run)).partial, false);
});

test("a successful last pass does not imply there is unfinished work", async t => {
  const run = fixture();
  run.discovery.feedback = { passes: [], stop: "budget" };
  assert.equal((await report(t, run)).partial, false);
});

test("direct route progress advances before the last screen and agrees with the saved result", async t => {
  const paths = ["/index.html", "/info.html"];
  const app = await startProject(t, { "index.html": "<h1>Home</h1>", "info.html": "<h1>Information</h1>" });
  const flags = { project: app.project };
  const settings = await resolveProjectSettings(flags, app.project);
  const options = resolveCaptureOptions(flags, app.project, settings, app.url);
  const discovery = fixture().discovery;
  discovery.targets = paths.map(path => ({ ...target(path, "route"), path, status: "unattempted", endpoint: undefined }));
  const directTargets = new Map(discovery.targets.map(t => [t.id, { address: new URL(t.path, app.url), expect: t.expect }]));
  const progress = [];
  const saved = await captureStoryboard({ ...options, startUrls: [new URL(paths[0], app.url)], discovery, directTargets,
    onProgress: row => progress.push(row.rendered) });
  assert.ok(progress.includes(1), JSON.stringify(progress));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "report", "--result", saved.directory]);
  assert.equal(JSON.parse(stdout).primary.done, 2);
  assert.equal(progress.at(-1), 2);
});

test("reports ratios and unfinished event causes without exposing labels or details", async t => {
  const run = fixture();
  run.discovery.targets.push({ ...target("todo", "state"), endpoint: undefined, status: "blocked" });
  const row = { from: endpoint("home"), root: url, name: "test-label", elementId: "a", reason: "test-detail" };
  run.exploration = { maxNodes: 10, usedNodes: 2, remainingNodes: 8, skippedScreens: 0, skippedActions: 1,
    events: [{ ...row, id: "1", status: "blocked", cause: "analysis" },
      { ...row, id: "2", status: "failed", cause: "selector" },
      { ...row, id: "3", status: "blocked", cause: "safety" }] };
  const result = await report(t, run);
  assert.equal(result.percent, 66.7);
  assert.deepEqual(result.events.pendingByCause, { analysis: 1, selector: 1 });
  assert.doesNotMatch(JSON.stringify(result), /test-label|test-detail/);
});

test("file totals in a tab run exclude source outside the selected scope", async () => {
  const { reviewInventory } = await import("../packages/cli/dist/inventory.js");
  const files = [{ path: "home.ts", status: "analyzed" }, { path: "map.ts", status: "unanalyzed" },
    { path: "map.css", status: "analyzed" }, { path: ".env", status: "excluded" }];
  assert.deepEqual(reviewInventory({ files, scopedFiles: ["home.ts"] }), { analyzed: 1, unanalyzed: 0, excluded: 3 });
  assert.deepEqual(reviewInventory({ files }), { analyzed: 2, unanalyzed: 1, excluded: 1 });
});

test("a shared bottom tab needs a verified click on every recorded origin before its group is complete", async () => {
  const { coverageReport, interactionSources } = await import("@app-storyboard/core/exploration-stats");
  const run = fixture();
  const links = ["A", "B"].map((name, index) => ({ name, navigation:"primary", id:"link"+index,
    href:url+name, source:{file:"Tab.tsx",line:4,column:8} }));
  for (const state of run.screens[0].instances[0].states) state.elements = links;
  run.exploration = {events: ["home","dialog"].flatMap(state => links.map(link => ({
    id:state+link.id,from:endpoint(state), elementId:link.id, expectedUrl:link.href, name:link.name,
    status:state==="home" && link.name==="A" ? "verified" : "discovered",
    to:state==="home" && link.name==="A" ? endpoint("dialog") : undefined })))};
  run.transitions[0].elementId = "link0";
  const {controls,events}=coverageReport(run);
  assert.deepEqual([events.done,events.total],[1,4]);
  assert.deepEqual(controls,{done:0,partial:1,total:2});
  const sources = interactionSources(run);
  assert.deepEqual([sources.done, sources.partial, sources.total], [0, 1, 2]);
  assert.deepEqual(sources.groups.map(group => [group.exposures.total, group.exposures.verified, group.exposures.discovered]),
    [[2, 1, 1], [2, 0, 2]]);
  for (const event of run.exploration.events) event.name = "Tab";
  assert.equal(interactionSources(run).total, 2);
  run.transitions[0].trigger="direct-url";
  assert.equal(coverageReport(run).controls.partial,0);
  assert.equal(interactionSources(run).exposures.verified, 0);
});

test("repeated dates retain individual results and distinguish props, branches and destinations within a source", async () => {
  const { coverageReport, interactionSources } = await import("@app-storyboard/core/exploration-stats");
  const run = fixture();
  const [home] = run.screens[0].instances[0].states;
  const source = { file: "Calendar.tsx", line: 96, column: 18 };
  const handler = { ...source, line: 99 };
  const statuses = ["verified", "blocked", "discovered", "deferred", "unchanged", "failed", "verified", "blocked"];
  home.elements = statuses.map((_, i) => ({ id: "day" + i, name: i < 5 ? "Day 1" : "Day 2", source, handler }));
  home.renderedComponents = { nodes: home.elements.map(({ id }, i) => ({
    name: "Day", controls: [id], props: [{ name: "value", kind: i === 1 ? "number" : "string" }],
  })) };
  run.transitions[0].elementId = "day0";
  run.exploration = { events: statuses.map((status, i) => ({
    id: String(i), from: endpoint("home"), name: home.elements[i].name, elementId: home.elements[i].id, status,
    to: status === "verified" ? endpoint("dialog") : undefined,
    cause: i === 7 ? "safety" : undefined, traversal: { action: { branch: i === 2 ? "selected" : "default" } },
  })) };
  const before = coverageReport(run);
  const summary = interactionSources(run);
  assert.deepEqual([summary.done, summary.partial, summary.total], [0, 1, 1]);
  assert.deepEqual(summary.exposures, { total: 7, verified: 1, unconfirmed: 1, blocked: 1, discovered: 1, deferred: 1, unchanged: 1, failed: 1 });
  assert.deepEqual(summary.groups[0].exposures, summary.exposures);
  assert.deepEqual([summary.groups[0].labels, summary.groups[0].variants, summary.groups[0].destinations], [2, 4, 1]);
  assert.deepEqual([before.events.done, before.events.total, before.events.excluded], [1, 7, 1]);
  assert.deepEqual(coverageReport(run), before);
  run.screens[0].instances[0].states.push({ ...home, id: "week" });
  run.exploration.events[6].to = endpoint("week");
  run.transitions.push({ ...run.transitions[0], elementId: "day6", to: endpoint("week") });
  assert.equal(interactionSources(run).groups[0].destinations, 2);
  home.elements[1].handler = { ...handler, line: 105 };
  run.exploration.events[2].expectedTarget = "week";
  run.exploration.events[3].expectedTarget = "month";
  home.elements[4].source = undefined;
  const split = interactionSources(run);
  assert.deepEqual([split.total, split.withoutSource, split.exposures.total], [4, 1, 7]);
});

test("one representative cannot verify another list row, even if both are marked duplicate", async () => {
  const { coverageReport, interactionSources } = await import("@app-storyboard/core/exploration-stats");
  const run = fixture();
  const home = run.screens[0].instances[0].states[0];
  home.elements = ["a", "b"].map(id => ({ id, name: "Day", source: { file: "Day.tsx", line: 1, column: 2 } }));
  run.transitions[0].elementId = "a";
  const row = { from: endpoint("home"), name: "Day", status: "blocked", cause: "duplicate" };
  run.exploration = { events: [
    { ...row, id: "1", elementId: "a" },
    { ...row, id: "2", elementId: "b" },
    { ...row, id: "3", elementId: "a", status: "verified", to: endpoint("dialog") },
    { ...row, id: "4", elementId: "b" },
  ] };
  for (const events of [run.exploration.events, [...run.exploration.events].reverse()]) {
    run.exploration.events = events;
    const sources = interactionSources(run);
    assert.deepEqual([sources.done, sources.partial, sources.total], [0, 1, 1]);
    assert.deepEqual([sources.exposures.total, sources.exposures.verified, sources.exposures.blocked], [2, 1, 1]);
    assert.deepEqual(coverageReport(run).quality.interactions, { done: 1, total: 1 });
  }
});

test("a verified flag without a matching ready transition stays in the review list and out of the headline", async () => {
  const { coverageReport, interactionRows, interactionSources, eligibleEvent } = await import("@app-storyboard/core/exploration-stats");
  for (const mismatch of ["missing", "wrong element", "wrong destination", "direct visit", "not ready"]) {
    const run = fixture();
    const transition = run.transitions[0];
    const row = { id: "1", from: endpoint("home"), elementId: "day", status: "verified", cause: "duplicate", to: endpoint("dialog") };
    run.exploration = { events: [row] };
    transition.elementId = "day";
    if (mismatch === "missing") run.transitions = [];
    if (mismatch === "wrong element") transition.elementId = "another";
    if (mismatch === "wrong destination") row.to = endpoint("other");
    if (mismatch === "direct visit") transition.trigger = "direct-url";
    if (mismatch === "not ready") run.screens[0].instances[0].states[1].access = "role-required";
    const report = coverageReport(run);
    assert.deepEqual(report.quality.interactions, { done: 0, total: 1 }, mismatch);
    assert.equal(report.partial, true);
    assert.equal(report.events.pendingByCause.selector, 1);
    assert.equal(interactionSources(run).exposures.unconfirmed, 1);
    const [pending] = interactionRows(run).filter(eligibleEvent);
    assert.equal(pending.status, "discovered");
    assert.equal(pending.to, undefined);
    assert.equal(row.status, "verified");
  }
});
