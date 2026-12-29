import assert from "node:assert/strict";
import { frameReady } from "@app-storyboard/core/exploration-stats";

/** 반복 목록에서 클릭한 요소를 실제 소유한 자식과 JSX 호출부, 선언, 관찰한 props를 대조한다. */
function verifyChildActions(run, parent, child, types, labels) {
  const components = run.componentGraph.components;
  const calls = components.filter(component => component.name === parent)
    .flatMap(component => component.calls.filter(call => call.name === child));
  assert.equal(calls.length, 1, "Ambiguous JSX binding for " + parent + " → " + child);
  const [call] = calls;
  const declaration = components.find(component => component.id === call.childId);
  const keys = Object.keys(types).sort();
  assert.equal(declaration?.name, child);
  assert.deepEqual(declaration.inputs.map(input => input.name).sort(), keys);
  assert.deepEqual(call.props.filter(p => p.status === "supplied").map(p => p.name).sort(), keys);

  const used = new Set();
  for (const label of labels) {
    const clicks = run.transitions.filter(t => t.trigger === "scenario-click" && t.label === label);
    assert.equal(clicks.length, 1, "Expected one click for " + label);
    const [{ from, elementId }] = clicks;
    const frame = run.screens.find(s => s.id === from.screenId)?.instances.find(i => i.id === from.instanceId)
      ?.states.find(state => state.id === from.stateId);
    assert.ok(frame && frameReady(frame) && frame.elements.some(item => item.id === elementId), label);
    const nodes = frame.renderedComponents.nodes;
    const owners = nodes.filter(node => node.controls.includes(elementId));
    assert.equal(owners.length, 1, label);
    const [owner] = owners;
    assert.equal(owner.name, child, label);
    assert.equal(nodes[owner.parent]?.name, parent, label);
    assert.deepEqual(Object.fromEntries(owner.props.map(p => [p.name, p.kind])), types, label);
    used.add(JSON.stringify([from.screenId, from.instanceId, from.stateId, elementId]));
  }
  assert.equal(used.size, labels.length, "A repeated row received another row's click.");
}

/** 좋아요 카드마다 다른 여행의 제목 버튼을 눌렀는지 확인한다. */
export function verifyLikedCards(run) {
  verifyChildActions(run, "SharedRoutePage", "SharedRouteCard", {
    route: "object", isLiked: "boolean", isLikePending: "boolean",
    onToggleLike: "function", onOpen: "function", onRequestFilter: "function",
  }, ["강릉 여행 상세 열기", "속초 여행 상세 열기"]);
}

/** 장소 상세의 분류 캐시는 합성 응답으로만 끝나야 하며 조회 성공이나 차단된 요청으로 남지 않아야 한다. */
export function verifyCategoryCache(run) {
  const operation = "CacheTourCategoryLocalizations";
  const frames = run.screens.flatMap(screen => screen.instances.flatMap(i => i.states));
  for (const path of ["/liked-routes", "/shared-route"]) {
    assert.ok(frames.some(f => new URL(f.url).pathname === path && frameReady(f) &&
      f.network?.simulatedMutations?.includes(operation)), "No local category cache response for " + path);
  }
  for (const { network } of [...frames, ...run.diagnostics ?? []]) {
    assert.ok(!network?.blocked.some(r => r.operation === operation), "The simulated category input did not match.");
    assert.ok(!network?.responses?.some(r => r.operation === operation), "A cache write was recorded as a read.");
  }
}

/** 월 목록과 각 날짜의 상세에서 선택과 복귀를 처리하는 자식은 서로 다르다. */
export function verifyActivityRows(run, dates) {
  verifyChildActions(run, "DayloActivityPage", "ActivityMonth", {
    date: "string", today: "string", initialTop: "number", select: "function",
  }, dates.map(key => "활동 상세 " + key));
  verifyChildActions(run, "DayloActivityPage", "ActivityDay", {
    dateKey: "string", openMonth: "function",
  }, dates.map(key => "활동 목록으로 " + key));
}
