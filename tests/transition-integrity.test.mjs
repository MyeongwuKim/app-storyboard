import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { coverageReport, interactionRows } from "@app-storyboard/core/exploration-stats";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../packages/viewer/src/flow-graph.ts", import.meta.url))],
  bundle: true, format: "esm", platform: "node", write: false,
});
const { buildBoard, isIncomplete } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].text).toString("base64"));
const origin = "http://localhost:5173";
const endpoint = id => ({ screenId: id, instanceId: id, stateId: "initial" });

function fixture(path = "/detail") {
  const from = endpoint("home"), to = endpoint("detail");
  const screens = ["home", "detail"].map(id => {
    const url = origin + (id === "home" ? "/home" : path);
    const state = { id: "initial", url, capture: { width: 390, height: 844 },
      elements: id === "home" ? [{ id: "open", name: "Open", href: url }] : [] };
    return { id, pathname: new URL(url).pathname, title: id, instances: [{ id, url, initialStateId: state.id, states: [state] }] };
  });
  const click = { from, to, elementId: "open", trigger: "element-click" };
  const row = { id: "event", from, to, elementId: "open", name: "Open", status: "verified" };
  return { startUrl: origin + "/home", screens, transitions: [click], exploration: { events: [row] } };
}

test("blocked endpoints and self-loops cannot be verified journeys or observed board edges", () => {
  for (const reason of ["login-required", "role-required", "timeout", "self"]) {
    const run = fixture();
    const state = run.screens[reason === "login-required" ? 0 : 1].instances[0].states[0];
    if (reason === "self") run.transitions[0].to = run.exploration.events[0].to = endpoint("home");
    else if (reason === "timeout") state.readiness = { status: "timeout" };
    else state.access = reason;
    const { activity } = coverageReport(run);
    assert.equal(activity.verifiedTransitions, 0, reason);
    assert.equal(activity.uniqueJourneys, 0, reason);
    assert.equal(interactionRows(run)[0].status, "discovered", reason);
    assert.equal(buildBoard(run).transitions.some(edge => edge.observed), false, reason);
    if (reason !== "self") assert.equal(isIncomplete(state), true, reason);
  }
});

test("a stale control ID cannot prove a click when the captured element list is available", () => {
  const run = fixture();
  const state = run.screens[0].instances[0].states[0];
  for (const elements of [[], [{ id: "another", name: "Open" }]]) {
    state.elements = elements;
    const report = coverageReport(run);
    assert.deepEqual(report.quality.interactions, { done: 0, total: 1 });
    assert.equal(report.activity.verifiedTransitions, 0);
    assert.equal(buildBoard(run).transitions.some(edge => edge.observed), false);
  }
  delete state.elements;
  assert.equal(coverageReport(run).quality.interactions.done, 1);
  delete run.transitions[0].elementId;
  run.transitions[0].trigger = "scenario-click";
  assert.equal(coverageReport(run).quality.interactions.done, 0);
  assert.equal(buildBoard(run).transitions.some(edge => edge.observed), true);
});

test("inferred links require the intended document, including hash route and parameters", () => {
  for (const prefix of ["/detail", "/#/detail"]) {
    const run = fixture(prefix + "?item=2");
    run.transitions = [];
    const event = run.exploration.events[0];
    event.status = "blocked";
    event.cause = "safety";
    delete event.to;
    const element = run.screens[0].instances[0].states[0].elements[0];
    element.href = event.expectedUrl = origin + prefix + "?item=1";
    assert.equal(buildBoard(run).transitions.length, 0, prefix);

    const instance = run.screens[1].instances[0];
    instance.url = instance.states[0].url = origin + prefix + "?item=1&sort=day";
    element.href = event.expectedUrl = origin + prefix + "?sort=day&item=1";
    const [edge] = buildBoard(run).transitions;
    assert.equal(edge.inferred, true);
    assert.equal(edge.observed, false);
    event.status = "verified";
    delete event.cause;
    event.to = endpoint("detail");
    assert.equal(buildBoard(run).transitions[0]?.inferred, true);
    instance.states[0].url = "http://localhost:5174" + prefix + "?sort=day&item=1";
    assert.equal(buildBoard(run).transitions.length, 0);
  }
});

test("a different port cannot supply the destination of a verified click", () => {
  const run = fixture();
  const detail = run.screens[1].instances[0];
  detail.url = detail.states[0].url = "http://localhost:5174/detail";
  assert.equal(coverageReport(run).activity.verifiedTransitions, 0);
  assert.equal(interactionRows(run)[0].status, "discovered");
  assert.equal(buildBoard(run).transitions.some(edge => edge.observed), false);
});

test("legacy scenario edges without a control ID or href retain their own label", () => {
  const run = fixture();
  const click = run.transitions[0];
  delete click.elementId;
  click.trigger = "scenario-click";
  click.label = "Open detail";
  run.screens[0].instances[0].states[0].elements = [
    { id: "close", name: "닫기", navigation: "primary" },
    { id: "save", name: "저장" },
  ];
  const [edge] = buildBoard(run).transitions;
  assert.equal(edge.observed, true);
  assert.equal(edge.label, "Open detail");
  assert.equal(edge.primary, false);
});
