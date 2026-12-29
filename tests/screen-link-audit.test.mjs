import test from "node:test";
import assert from "node:assert/strict";
import { clickSites, auditSites } from "../examples/audit-click-sites.mjs";
import { checkScreenLinks } from "../examples/check-screen-links.mjs";

const code = '<><button onClick={back}>뒤로</button><a href="/other"/><Card onClick={open}/></>';
const sites = clickSites("Page.tsx", code);
function capture(trigger = "scenario-click") {
  const endpoint = stateId => ({ screenId: "s", instanceId: "i", stateId });
  return {
    screens: [{ id: "s", instances: [{ id: "i", states: [
      { id: "a", url: "http://localhost/liked-routes?from=me", elements: [
        { id: "back", name: "마이로 돌아가기", source: {file:"Page.tsx"},
          sourceSelector: '[data-app-storyboard-source="' + sites[0].id + '"]:visible' }] },
      { id: "b", url: "http://localhost/me" },
    ] }] }],
    transitions: [{ trigger, elementId: "back", from: endpoint("a"), to: endpoint("b") }],
  };
}

test("unseen source buttons stay in the denominator and stale JSX cannot receive credit", () => {
  assert.deepEqual(auditSites(sites, [capture()]).counts, { clicked: 1, seen: 0, unmatched: 1 });
  const changed = clickSites("Page.tsx", code.replace("back", "other"));
  assert.equal(auditSites(changed, [capture()]).counts.unmatched, 2);
  assert.equal(auditSites(sites, [capture("direct-url")]).counts.seen, 1);
});

test("an older capture cannot fill a missing action or overwrite an access restriction", () => {
  const check = (...runs) => checkScreenLinks("routeone", null, runs).missingLinks.length;
  assert.equal(check(capture("element-click")), 1);
  assert.equal(check(capture("direct-url"), capture()), 2);
  const blocked = capture();
  blocked.screens[0].instances[0].states[1].access = "login-required";
  assert.equal(check(blocked), 2);
  assert.equal(auditSites(sites, [blocked]).counts.clicked, 0);
});

test("identical page paths with the wrong origin query do not match", () => {
  const run = capture();
  run.screens[0].instances[0].states[0].url = "http://localhost/liked-routes";
  assert.equal(checkScreenLinks("routeone", null, [run]).missingLinks.length, 2);
});

test("audit evidence points to an exact click and only considers a reverse click in that run", () => {
  const run = capture();
  const [forward] = run.transitions;
  const reverse = { ...forward, from: forward.to, to: forward.from, elementId: "return" };
  run.screens[0].instances[0].states[1].elements = [{ id: "return", source: { file: "Page.tsx" },
    sourceSelector: '[data-app-storyboard-source="' + sites[1].id + '"]:visible' }];
  const separate = auditSites(sites, [capture("direct-url"), run, { ...run, transitions: [reverse] }]);
  assert.deepEqual(separate.rows[0].evidence, { ...forward, run: 2, reverseCandidate: false });
  run.transitions.push(reverse);
  assert.equal(auditSites(sites, [run]).rows[0].evidence.reverseCandidate, true);
});
