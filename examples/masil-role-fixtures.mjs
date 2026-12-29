import assert from "node:assert/strict";
import { frameReady } from "@app-storyboard/core/exploration-stats";

export const moderationPath = "/me/photo-reports";
export const moderationReads = ["PendingPhotoReports", "PendingSharedRouteReports"];
const gate = 'text="운영자 계정에서만 볼 수 있는 화면이에요."';
const menu = 'main button:has-text("콘텐츠 관리")';
const heading = 'h1:text-is("콘텐츠 관리")';
const publicationTitle = "오대산 산책길";
const reportTitle = "동해안 바다 전망대";
const routeTitle = "대관령 → 경포 해변";
const article = title => 'article h2:text-is("' + title + '")';
const selected = title => 'main button[aria-pressed="true"]:text-is("' + title + '")';

/** 테스트 DB에서 마실 API가 공개 대기와 신고 요청을 서로 다른 목록으로 계산한다. */
export function moderationData(now) {
  const reporter = { id: "fixture-traveler", email: null, displayName: "솔바람" };
  const photos = [publicationTitle, reportTitle].map((title, index) => ({
    id: "review-" + index, title, userId: reporter.id, updatedAt: now, status: index ? "ACTIVE" : "PENDING",
    imageUrl: "/__app-storyboard-image/" + (index ? "b" : "a").repeat(32) + "-480x360.png",
  }));
  const report = { reportedUserId: reporter.id, status: "PENDING", createdAt: now, reason: "OTHER" };
  const pending = row => ({ findMany: async ({ where }) => where.status === "PENDING" ? [{ ...report, ...row }] : [] });
  return {
    photos,
    connect(prisma) {
      prisma.user.findMany = async ({ where }) => where.id.in.includes(reporter.id) ? [reporter] : [];
      prisma.placePhotoReport = pending({ photoId: photos[1].id, photoImageUrl: photos[1].imageUrl,
        details: "사진의 장소가 맞는지 확인해 주세요." });
      prisma.sharedRouteReport = pending({ routeId: "review-route", routePlaceTitles: ["대관령", "경포 해변"], routeTripDays: 2,
        details: "방문 순서를 확인해 주세요." });
    },
  };
}

/** 일반 사용자는 관리자 메뉴가 없고 직접 주소로 열어도 잠금 안내가 표시돼야 한다. */
export const restrictedPage = {
  path: moderationPath, roleGate: gate, requiredGraphql: ["Me"], useConfiguredEntry: true,
  visible: [heading, gate], hidden: ["main button[aria-pressed]"],
};

/** 일반 사용자와 운영자가 실제 인메모리 서버의 같은 인가 검사를 거치는지 확인한다. */
export async function verifiedModeration(api, documents, token, role) {
  const lookup = async operation => {
    const { query } = documents.find(document => document.name === operation);
    const response = await api.respond({ query }, { authorization: "Bearer " + token });
    assert.equal(response.status, 200, "Unexpected test API status for " + operation);
    return response.json;
  };
  const profile = await lookup("Me");
  assert.equal(profile.data?.me?.role, role, "Login did not return the expected test account role.");
  const photo = await lookup(moderationReads[0]);
  const route = await lookup(moderationReads[1]);
  if (role === "USER") {
    for (const response of [photo, route]) {
      assert.equal(response.data, null);
      assert.equal(response.errors?.[0]?.message, "운영자 권한이 필요합니다.");
    }
  } else {
    assert.equal(role, "OWNER");
    for (const response of [photo, route]) {
      const error = response.errors?.[0];
      if (error) throw new Error("The test resolver did not return " + error.path?.join("."));
    }
    assert.deepEqual(photo.data?.pendingPhotoReports?.map(item => item.reviewType).sort(), ["PUBLICATION", "REPORT"]);
    assert.equal(route.data?.pendingSharedRouteReports?.[0]?.routeId, "review-route");
  }
  return { profile, photo };
}

/** 운영자 시나리오는 테스트 서버가 허용한 데이터와 화면 확인에 필요한 읽기 동작으로 한정한다. */
export function ownerSettings(documents, photo, accountCard, loginGate) {
  const query = operationName => ({ operationName, url: "/graphql", document: documents.find(doc => doc.name === operationName).query });
  const action = (selector, label, visible, extra = {}) => ({ selector, label, expect: { visible }, ...extra });
  const open = title => action('article button[aria-label="' + title + ' 사진 전체 화면 보기"]', title + " 사진 열기",
    ['[role="dialog"] h2:text-is("' + title + '")', '[role="dialog"] img[alt="' + title + '"]']);
  const close = (title, tab) => action('[role="dialog"] button[aria-label="닫기"]', title + " 사진 닫기", [selected(tab), article(title)]);
  const tab = (name, title, operations) => action('main button[aria-pressed]:text-is("' + name + '")', name + " 탭 열기",
    [selected(name), article(title)], { requiredOperations: operations });
  const steps = [
    { selector: menu, label: "콘텐츠 관리 열기", expect: { url: moderationPath,
      visible: [heading, selected("공개 검토"), article(publicationTitle)] }, requiredOperations: ["PendingPhotoReports"] },
    open(publicationTitle), close(publicationTitle, "공개 검토"),
    tab("사진 신고", reportTitle), open(reportTitle), close(reportTitle, "사진 신고"),
    tab("루트 신고", routeTitle, ["PendingSharedRouteReports"]), tab("공개 검토", publicationTitle),
    { selector: 'header button[aria-label="마이로 돌아가기"]', label: "마이로 돌아가기", expect: { url: "/me", visible: [menu] } },
  ];
  return {
    startUrls: ["/me", moderationPath], explore: false,
    scenarios: [{ name: "운영자 검토 목록 확인", startUrl: "/me", steps }],
    // 실제 API가 인가한 사진 목록에 한해 응답을 재사용해 빈 목록과 로딩 상태도 수집한다.
    network: { allowGraphqlReads: [query("Me"), query("PendingSharedRouteReports")],
      graphqlMocks: [{ ...query("PendingPhotoReports"), generated: true, json: photo }] },
    collectionVariants: [{ path: moderationPath, operationName: "PendingPhotoReports",
      populated: { visible: [article(publicationTitle)] },
      empty: { visible: ['text="공개 검토를 기다리는 사진이 없어요."'] },
      loading: { visible: ["main .skeleton-shimmer.h-44"] },
    }],
    readiness: { maxWaitMs: 5000, screens: [
      { path: "/me", authGate: loginGate, visible: [accountCard, menu], requiredGraphql: ["Me"] },
      { path: moderationPath, authGate: loginGate, roleGate: gate, visible: [heading, 'main button[aria-pressed="true"]'],
        hidden: [gate], requiredGraphql: ["Me", "PendingPhotoReports"], useConfiguredEntry: true },
    ] },
  };
}

/** 관리자 화면의 접근 제한, 실제 버튼과 연결된 이동, 원본 이미지 디코딩과 탭별 조회를 서로 구별한다. */
export function verifyModerationCapture(manifest, settings) {
  const states = path => manifest.screens.filter(screen => screen.pathname === path)
    .flatMap(screen => screen.instances.flatMap(instance => instance.states));
  const queue = states(moderationPath);
  assert.ok(states("/me").some(frameReady), "The account menu must be ready for this role.");
  assert.ok(!queue.some(state => [...state.network.blocked, ...state.network.responses].some(
    ({ operation }) => operation === "ModerateSharedRoute" || operation === "ModeratePlacePhoto")),
  "A review scenario attempted to submit a decision.");
  assert.ok(manifest.routeInventory?.roleHints?.some(hint => hint.role === "OWNER" && hint.path === moderationPath),
    "Missing source role condition for the management menu.");
  if (manifest.sessionRole === "USER") {
    assert.ok(queue.some(state => state.access === "role-required" && !state.readiness.timedOut &&
      state.network.responses.some(({ operation, outcome }) => operation === "Me" && outcome === "ok")),
    "Missing role gate for an ordinary account.");
    assert.ok(queue.every(state => !frameReady(state)), "The role gate was incorrectly counted as an authorized capture.");
    assert.ok(!states("/me").some(state => state.elements?.some(element => element.name.includes("콘텐츠 관리"))));
    assert.ok(!queue.some(state => state.network?.responses?.some(({ operation }) => moderationReads.includes(operation))));
    return;
  }
  assert.equal(manifest.sessionRole, "OWNER");
  const expected = settings.scenarios[0].steps.map(step => step.label);
  assert.deepEqual(manifest.transitions.filter(item => item.trigger === "scenario-click" && item.elementId).map(item => item.label), expected);
  assert.equal(manifest.scenarioChecks?.done, expected.length);
  assert.ok(queue.every(frameReady));
  assert.ok(queue.some(state => state.network.responses.some(item => item.operation === "PendingSharedRouteReports" &&
    item.source === "test-api" && item.outcome === "ok")));
  assert.equal(queue.filter(state => state.overlay && state.visual?.synthetic && state.visual.status === "ready").length, 2);
  assert.deepEqual(manifest.collectionChecks.filter(check => check.status === "verified").map(check => check.variant).sort(),
    ["empty", "loading", "populated"]);
  // 각 목록과 대화상자에서 실제 부모·자식 관계를 확인하고 호출부, 자식 선언, 렌더된 props 이름을 대조한다.
  const components = manifest.componentGraph.components;
  const parent = components.find(component => component.name === "PhotoReportManagementPage");
  for (const [child, keys, count] of [
    ["PhotoReportCard", ["isProcessing", "item", "onAction", "onOpen"], 2],
    ["ModerationPhotoViewer", ["isProcessing", "item", "onAction", "onClose", "text"], 2],
    ["SharedRouteReportQueue", [], 1],
  ]) {
    const call = parent.calls.find(item => item.name === child);
    const declaration = components.find(component => component.id === call?.childId);
    assert.equal(declaration?.name, child);
    assert.deepEqual(call.props.filter(prop => prop.status === "supplied").map(prop => prop.name).sort(), keys);
    assert.deepEqual(declaration.inputs.map(input => input.name).sort(), keys);
    const rendered = queue.flatMap(state => state.renderedComponents.nodes.filter((node, _, nodes) =>
      node.name === child && nodes[node.parent]?.name === parent.name));
    assert.equal(rendered.length, count, "Unexpected number of visible instances of " + child);
    for (const node of rendered) assert.deepEqual(node.props.map(prop => prop.name).sort(), keys);
  }
}
