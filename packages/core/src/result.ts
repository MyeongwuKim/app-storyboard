import { goalGraphSchema } from "./goal-model.js";
import { z } from "zod";
import { applicationStructureSchema, componentGraphSchema, dataFlowStepSchema } from "./structure.js";
import { targetSchema } from "./plan.js";

const viewportSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

export const viewportSettingsSchema = z.union([z.enum(["web", "desktop", "mobile", "tablet"]), viewportSchema]).default("web")
  .transform((value) => value === "web" || value === "desktop" ? { width: 1440, height: 900 } :
    value === "mobile" ? { width: 390, height: 844 } : value === "tablet" ? { width: 768, height: 1024 } : value);

const captureSchema = viewportSchema.extend({
  kind: z.enum(["viewport", "full-page"]),
  scrollRegions: z.number().int().positive().optional(),
  file: z.string().regex(/^captures\/[a-z0-9-]+\.png$/),
  capturedAt: z.iso.datetime(),
});
export const captureMetricsSchema = z.object({
  wallMs: z.number().nonnegative(),
  stages: z.record(z.string(), z.object({ count: z.number().int().nonnegative(), elapsedMs: z.number().nonnegative(),
    failures: z.number().int().nonnegative(), timeouts: z.number().int().nonnegative() })),
});
export type CaptureMetrics = z.infer<typeof captureMetricsSchema>;

export const sourceLocationSchema = z.object({
  file: z.string(),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  snippet: z.string(),
});

const rectangleSchema = z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() });

const callNodeSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["function", "boundary", "hook", "store-action", "state-update", "router", "api", "bridge"]),
  source: sourceLocationSchema.optional(),
  reason: z.string().optional(),
});

const callGraphSchema = z.object({
  entryId: z.string(),
  nodes: z.array(callNodeSchema),
  edges: z.array(z.object({ from: z.string(), to: z.string(), location: sourceLocationSchema,
    relation: z.enum(["returns-handler", "prop-callback"]).optional() })),
});

const screenElementSchema = z.object({
  id: z.string(),
  name: z.string(),
  // 이전 실행과 추가 실행을 병합할 때도 원래의 클릭 보류 근거를 보존한다.
  unverified: z.enum(["analysis", "safety", "unsupported"]).optional(),
  sourceSelector: z.string().optional(),
  source: sourceLocationSchema.optional(),
  handler: sourceLocationSchema.optional(),
  reason: z.string().optional(),
  href: z.url().optional(),
  navigation: z.literal("primary").optional(),
  directBlocked: z.boolean().optional(),
  bounds: rectangleSchema.optional(),
  // 원본 DOM 좌표와 달리 목록 안에서 실제 보인 범위만 담는다. null은 완전히 가려진 요소다.
  viewportClip: rectangleSchema.nullable().optional(),
  fullBounds: rectangleSchema.optional(),
  fullPositionReason: z.string().optional(),
  callGraph: callGraphSchema.optional(),
  skip: z.string().optional(),
});

const wireframeEventSchema = z.object({
  id: z.string(), name: z.string(), source: sourceLocationSchema,
  handler: sourceLocationSchema.optional(), callGraph: callGraphSchema.optional(),
  path: z.string().optional(), navigation: z.boolean().optional(), writes: z.array(z.object({ name: z.string(), file: z.string() })).optional(),
  transitions: z.array(z.string()),
});

/** JSX의 사용 위치를 기준으로 배치, 반복, 조건과 이벤트를 연결한다. */
const wireframeElementSchema = z.object({
  id: z.string(), tag: z.string(), source: sourceLocationSchema,
  kind: z.enum(["section", "heading", "text", "button", "link", "input", "select", "image", "card", "list", "nav", "tab", "overlay", "divider", "component"]),
  label: z.string().optional(), binding: z.string().optional(),
  region: z.enum(["header", "main", "footer"]).optional(),
  layout: z.enum(["row", "column", "grid"]).optional(), columns: z.number().int().min(1).max(12).optional(),
  grow: z.boolean().optional(), floating: z.boolean().optional(), pill: z.boolean().optional(), emphasis: z.boolean().optional(),
  condition: z.string().optional(), repeat: z.string().optional(), events: z.array(wireframeEventSchema),
  get children(): z.ZodArray<typeof wireframeElementSchema> { return z.array(wireframeElementSchema); },
});

const wireframeSchema = z.object({
  targetId: z.string(), presentation: z.enum(["page", "dialog", "sheet", "popup", "state"]),
  elements: z.array(wireframeElementSchema), unresolved: z.array(z.object({ source: sourceLocationSchema, reason: z.string() })),
});

export type Wireframe = z.infer<typeof wireframeSchema>;
export type WireframeElement = z.infer<typeof wireframeElementSchema>;
export type WireframeEvent = z.infer<typeof wireframeEventSchema>;

const readRuleSchema = z.object({ url: z.string().min(1), method: z.literal("GET").default("GET") });
const graphqlRuleSchema = z.object({ url: z.string().min(1), operationName: z.string().min(1), document: z.string().min(1) });
const mockBody = { json: z.json(), status: z.number().int().min(200).max(599).default(200) };
export const networkSettingsSchema = z.object({
  mocks: z.array(readRuleSchema.extend({ ...mockBody, generated: z.boolean().optional(), hold: z.boolean().optional(),
    operation: z.string().optional() })).default([]),
  allowReads: z.array(readRuleSchema).default([]),
  requiredReads: z.array(readRuleSchema).default([]),
  allowGraphqlReads: z.array(graphqlRuleSchema).default([]),
  imageOrigins: z.array(z.string().url()).default([]),
  graphqlMocks: z.array(graphqlRuleSchema.extend({ ...mockBody, variables: z.record(z.string(), z.json()).optional(),
    generated: z.boolean().optional(), hold: z.boolean().optional() })).default([]),
  // 캡처 전용 브라우저 응답이다. 서버 전송 및 필수 조회 성공 판정에는 사용하지 않는다.
  simulatedMutations: z.array(graphqlRuleSchema.extend({
    url: z.string().regex(/^\/(?![\\/])[^\\\s#]*$/), variables: z.record(z.string(), z.json()), json: z.json(),
  })).optional(),
});

const requestInfo = { method: z.string(), url: z.url(), operation: z.string().optional(), read: z.enum(["http", "graphql"]).optional(),
  documentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(), queryKeys: z.array(z.string()).optional(), approvedRead: z.literal(true).optional() };
export const visualResourceSchema = z.object({
  origin: z.string(), key: z.string(), type: z.enum(["image", "background", "font", "svg"]),
  source: z.enum(["test-api", "generated-mock", "document"]),
  status: z.enum(["loaded", "pending", "blocked", "server-error", "invalid-image", "timeout", "missing", "placeholder"]),
  reason: z.string().optional(), httpStatus: z.number().int().optional(), visible: z.boolean().optional(),
  width: z.number().nonnegative().optional(), height: z.number().nonnegative().optional(),
});
export const visualReadinessSchema = z.object({
  status: z.enum(["ready", "partial"]), requested: z.number().int().nonnegative(), succeeded: z.number().int().nonnegative(),
  visible: z.number().int().nonnegative(), loaded: z.number().int().nonnegative(), synthetic: z.number().int().nonnegative(),
  elapsedMs: z.number().nonnegative(), resources: z.array(visualResourceSchema), retry: z.boolean(),
  fixtureRevision: z.string().optional(),
});
export type VisualResource = z.infer<typeof visualResourceSchema>;
export type VisualReadiness = z.infer<typeof visualReadinessSchema>;
const screenNetworkSchema = z.object({
  simulatedMutations: z.array(z.string()).optional(),
  blocked: z.array(z.object({ ...requestInfo, reason: z.string(), resourceType: z.string().optional() })),
  responses: z.array(z.object({
    ...requestInfo,
    source: z.enum(["mock", "generated-mock", "test-api"]),
    status: z.number().int(),
    outcome: z.enum(["ok", "http-error", "graphql-error", "auth-error"]),
    collection: z.enum(["empty", "populated"]).optional(),
  })).optional(),
  missingRequired: z.array(z.url()),
  renderFailures: z.array(z.string()).optional(),
});

const contentConditionsSchema = z.object({
  visible: z.array(z.string()).optional(),
  hidden: z.array(z.string()).optional(),
  text: z.array(z.string()).optional(),
});

export const privacySettingsSchema = z.object({
  mask: z.array(z.string().trim().min(1)).default([]),
});

export const navigationSettingsSchema = z.object({
  selector: z.string().trim().min(1).optional(),
  externalEntries: z.array(z.string().regex(/^\/(?![\\/])[^\\]*$/)).default([]),
  /** 시작 화면에 실제로 표시된 등록 탭을 해당 화면에서도 눌러 확인한다. */
  verifyFromEntries: z.boolean().optional(),
  verifyTabs: z.array(z.object({
    startUrl: z.string().regex(/^\/(?![\\/])[^\\\s]*$/),
    href: z.string().regex(/^\/(?![\\/])[^\\\s"<>]*$/),
  })).min(2).max(12).optional(),
});

const rootSchema = z.object({ url: z.url(), label: z.string() });

export const readinessSettingsSchema = z.object({
  stableForMs: z.number().int().min(0).default(75),
  maxWaitMs: z.number().int().positive().default(1500),
  screens: z.array(contentConditionsSchema.extend({
    path: z.string().regex(/^(?:\/|#\/(?![\/\\]))/),
    maxWaitMs: z.number().int().positive().optional(),
    content: z.string().trim().min(1).optional(),
    failOnBlockedData: z.boolean().optional(),
    useConfiguredEntry: z.boolean().optional(),
    // 조회 실패 시에도 남는 업무 진행률처럼, 로딩과 무관한 진행 표시기의 CSS 선택자다.
    progressMetric: z.string().trim().min(1).optional(),
    authGate: z.string().trim().min(1).optional(),
    // 로그인은 성공했지만 현재 역할로는 본문을 열 수 없을 때 표시되는 요소다.
    roleGate: z.string().trim().min(1).optional(),
    requiredGraphql: z.array(z.string().regex(/^[_A-Za-z][_0-9A-Za-z]*$/)).optional(),
  })).default([]),
});

const localPath = z.string().regex(/^\/(?![\\/])[^\\]*$/);
// 입력 응답은 설정에만 두고 결과에는 읽기와 화면 검증의 성공 여부만 저장한다.
const collectionExample = z.object({ json: z.json().optional(), visible: z.array(z.string().trim().min(1)).nonempty() });
export const collectionVariantsSchema = z.array(z.object({
  path: localPath, operationName: z.string().trim().min(1),
  // GraphQL data 아래에서 두 응답의 목록 크기가 함께 바뀌는 경우에만 비교할 필드를 직접 지정한다.
  collectionPath: z.array(z.string().regex(/^[_A-Za-z][_0-9A-Za-z]*$/)).nonempty().optional(),
  // 기존 등록 응답, 예시 항목 또는 직접 제공한 GraphQL 스키마에서 목록 항목을 만든다.
  populated: collectionExample.extend({
    item: z.json().optional(),
    generate: z.object({ schema: z.string().trim().min(1), count: z.number().int().min(1).max(10).default(1) }).optional(),
  }),
  empty: collectionExample,
  loading: collectionExample.pick({ visible: true }).optional(),
  error: collectionExample.pick({ visible: true }).optional(),
  // 상세 조회는 목록에 존재하는 ID와 명시된 조회 변수로만 연결한다.
  detail: z.object({
    operationName: z.string().trim().min(1),
    variable: z.string().regex(/^[_A-Za-z][_0-9A-Za-z]*$/).default("id"),
    idField: z.string().regex(/^[_A-Za-z][_0-9A-Za-z]*$/).default("id"),
  }).optional(),
})).default([]);

export const scenariosSchema = z.array(z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1),
  startUrl: localPath,
  steps: z.array(z.object({
    selector: z.string().trim().min(1),
    label: z.string().trim().min(1),
    targetId: z.string().optional(),
    transitionId: z.string().optional(),
    requiredOperations: z.array(z.string()).optional(),
    expect: contentConditionsSchema.extend({ url: localPath.optional(),
      primaryTab: z.boolean().optional(),
      passiveRouterLink: z.boolean().optional(),
      // 실제 요청에 일치한 모의 조회 변수를 도착 주소와 대조한다. 요청 값 자체는 저장하지 않는다.
      mockQuery: z.array(z.object({
        operation: z.string().regex(/^[_A-Za-z][_0-9A-Za-z]*$/),
        variable: z.string().regex(/^[_A-Za-z][_0-9A-Za-z]*$/),
        param: z.string().trim().min(1),
      })).optional(),
    }).refine(
      (value) => Boolean(value.url || value.visible?.length || value.hidden?.length || value.text?.length),
      "A scenario step must assert the resulting screen.",
    ),
  })).min(1).max(12),
})).default([]);

const captureReadinessSchema = z.object({
  status: z.enum(["ready", "condition-unmet", "timeout", "render-failed"]),
  reasons: z.array(z.string()),
  timedOut: z.boolean(),
});
export const dataVariantSchema = z.enum(["populated", "empty", "loading", "error", "permission"]);

/** 한 캡처 안에서 부모 인덱스와 직접 소유한 조작 요소를 연결한다. 실행 값은 저장하지 않는다. */
const renderedComponentsSchema = z.object({
  nodes: z.array(z.object({
    queryMatches: z.literal(true).optional(),
    site: sourceLocationSchema.omit({snippet:true}).optional(),
    name: z.string(), parent: z.number().int().nonnegative().optional(), controls: z.array(z.string()),
    props: z.array(z.object({ name: z.string(),
      kind: z.enum(["string", "number", "boolean", "bigint", "symbol", "undefined", "object", "function", "array", "null"]),
      sharedWith: z.string().optional() })),
  })),
  truncated: z.boolean(),
}).refine(({ nodes }) => nodes.every(({ parent }, i) => parent === undefined || parent < i));
export type RenderedComponents = z.infer<typeof renderedComponentsSchema>;

const stateSchema = z.object({
  id: z.string(),
  renderedComponents: renderedComponentsSchema.optional(),
  simulations: z.array(z.enum(["map", "gps"])).optional(),
  label: z.string().optional(),
  heading: z.string().optional(),
  overlay: z.string().optional(),
  access: z.enum(["login-required", "role-required"]).optional(),
  fingerprint: z.string().optional(),
  url: z.url(),
  capture: captureSchema,
  fullCapture: captureSchema.optional(),
  scrollCaptureIssue: z.enum(["limit", "unstable", "unsupported"]).optional(),
  elements: z.array(screenElementSchema).optional(),
  network: screenNetworkSchema.optional(),
  readiness: captureReadinessSchema.optional(),
  visual: visualReadinessSchema.optional(),
  dataVariant: dataVariantSchema.optional(),
});

const instanceSchema = z.object({
  id: z.string(),
  url: z.url(),
  params: z.record(z.string(), z.string()).optional(),
  observedUrls: z.array(z.url()).optional(),
  initialStateId: z.string(),
  states: z.array(stateSchema).nonempty(),
}).refine((instance) => instance.states.some((state) => state.id === instance.initialStateId));

const screenSchema = z.object({
  id: z.string(),
  title: z.string(),
  pathname: z.string(),
  query: z.record(z.string(), z.array(z.string())).optional(),
  routing: z.discriminatedUnion("status", [
    z.object({ status: z.literal("matched") }),
    z.object({ status: z.literal("unknown"), reason: z.string() }),
  ]).optional(),
  instances: z.array(instanceSchema).nonempty(),
});

const transitionEndpointSchema = z.object({
  screenId: z.string(),
  instanceId: z.string(),
  stateId: z.string(),
});

const observedTransitionSchema = z.object({
  from: transitionEndpointSchema,
  to: transitionEndpointSchema,
  trigger: z.enum(["direct-url", "element-click", "scenario-click"]),
  elementId: z.string().optional(),
  href: z.url().optional(),
  label: z.string().optional(),
  scenario: z.string().optional(),
  transitionId: z.string().optional(),
  relationship: z.literal("primary-navigation").optional(),
  dataEvent: z.enum(["route", "detail", "state"]).optional(),
});

const browserActionSchema = z.object({ id: z.string(), token: z.string(), expectedUrl: z.url().optional(), before: z.string().optional(), beforeUrl: z.url().optional(),
  menuItem: z.enum(["current", "other"]).optional(), probe: z.enum(["link", "widget"]).optional(), dataAction: z.enum(["route", "state"]).optional(), branch: z.string().optional(), inputAction: z.enum(["image", "search"]).optional() });
const replayStepSchema = scenariosSchema.unwrap().element.shape.steps.element.extend({
  sourceFrame: z.object({ url: z.url(), fingerprint: z.string() }).optional(), recoveredEntry: z.boolean().optional(),
});
const traversalPathSchema = z.object({ initialUrl: z.url(), actions: z.array(z.union([browserActionSchema, replayStepSchema])),
  depth: z.number().int().nonnegative(), stateDepth: z.number().int().nonnegative(), data: z.boolean(), dataDepth: z.number().int().nonnegative(),
  detailOperations: z.array(z.string()).optional(), detailStep: z.number().optional() });
const traversalSchema = traversalPathSchema.extend({ fingerprint: z.string(), action: browserActionSchema });
const explorationEventSchema = z.object({
  // 저장 한도로 이미지가 없는 도착 상태는 캡처 정점과 분리해 출발 이벤트에 보관한다.
  outcome: z.object({
    url: z.url(), heading: z.string().optional(), overlay: z.string().optional(),
    fingerprint: z.string(), readiness: captureReadinessSchema,
    network: screenNetworkSchema.pick({ missingRequired: true, renderFailures: true }),
    elements: z.array(screenElementSchema.pick({ id: true, name: true, bounds: true, source: true })),
  }).optional(),
  // owner는 출발 프레임의 렌더 트리 인덱스다. 다른 세션의 동일 인스턴스로 간주하지 않는다.
  runtime: z.object({
    siteMatched: z.boolean().optional(),
    owner:z.number().int().nonnegative().optional(), entered:z.boolean().optional(),
    callee:z.object({file:z.string(),line:z.number().int().positive(),column:z.number().int().positive()}).optional(),
    hinted:z.boolean().optional(), candidates:z.number().int().nonnegative().optional(),
    inferredGoal:z.string().optional(),
  }).optional(),
  id: z.string(), root: z.url(), from: transitionEndpointSchema, elementId: z.string(), name: z.string(),
  status: z.enum(["discovered", "deferred", "verified", "unchanged", "blocked", "failed"]), reason: z.string().optional(),
  expectedUrl: z.url().optional(), expectedTarget: z.string().optional(), to: transitionEndpointSchema.optional(),
  queueRank: z.number().nonnegative().optional(),
  requirements: z.array(z.string()).optional(), traversal: traversalSchema.optional(),
  failureStage: z.enum(["loading","data","timeout","interaction","access","selector","safety","budget","source"]).optional(),
  cause: z.enum(["analysis", "data", "selector", "readiness", "timeout", "safety", "duplicate", "scope", "budget", "unsupported"]).optional(),
  recheck: traversalPathSchema.extend({ signature: z.string() }).optional(),
});

const candidateSchema = rootSchema.extend({
  reason: z.string(),
  screenId: z.string().optional(),
  links: z.array(z.object({ from: transitionEndpointSchema, label: z.string(), relationship: z.literal("primary-navigation").optional() })),
});

export const explorationLimitsSchema = z.object({
  maxStateDepth: z.number().int().min(0).default(2),
  maxDataDepth: z.number().int().min(0).default(3),
  maxDataActionsPerFrame: z.number().int().min(0).default(6),
  maxStatesPerScreen: z.number().int().min(0).default(50),
  maxNodes: z.number().int().positive().default(250),
  maxDurationMs: z.number().int().positive().default(120_000),
});

const diagnosticSchema = z.object({
  url: z.string(), message: z.string(), destination: z.url().optional(), code: z.string().optional(),
  network: screenNetworkSchema.optional(),
});

export const previewReportSchema = z.object({
  targetId: z.string(),
  status: z.enum(["rendered", "failed", "blocked"]),
  attempts: z.array(z.object({ reason: z.string(), evidence: z.array(z.string()) })),
  component: z.object({ file: z.string(), exportName: z.string() }).optional(),
  frame: stateSchema.optional(),
});

const discoverySchema = z.object({
  structure: applicationStructureSchema.optional(),
  inventory: z.object({ analyzed: z.number().int(), unanalyzed: z.number().int(), excluded: z.number().int() }),
  targets: z.array(targetSchema.extend({
    status: z.enum(["captured", "incomplete", "blocked", "unattempted"]),
    endpoint: transitionEndpointSchema.optional(),
    reason: z.string().optional(),
  })),
  diagnostics: z.array(z.string()),
  wireframes: z.array(wireframeSchema).optional(),
  previews: z.array(previewReportSchema).optional(),
  previewOnly: z.boolean().optional(),
  feedback: z.object({
    passes: z.array(z.object({ capture: z.string(), targets: z.number(), verified: z.number(),
      captureMetrics: captureMetricsSchema.optional(),
      reviewed: z.array(z.string()), fixtures: z.array(z.string()) })),
    stop: z.enum(["stable", "budget", "analysis-failed"]),
  }).optional(),
  dataProfiles: z.array(z.object({
    targetId: z.string(), variant: dataVariantSchema, reason: z.string(),
    evidence: z.array(z.object({ file: z.string(), line: z.number().int(), quote: z.string() })),
    flow: z.array(dataFlowStepSchema).optional(),
    operations: z.array(z.string()), status: z.enum(["verified", "incomplete", "unattempted"]),
    failure: z.string().optional(), endpoint: transitionEndpointSchema.optional(),
  })).optional(),
});

/** 검증된 캡처 파일과 화면 계층을 분석기와 오프라인 뷰어가 공유한다. */
/** 테스트 세션을 구별하는 표시 이름이다. 실제 접근 권한은 앱이 검사한다. */
export const sessionRoleSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,47}$/);

export const analysisRunSchema = z.object({
  schemaVersion: z.literal(1),
  isolatedExploration: z.literal(true).optional(),
  projectPath: z.string(),
  viewport: viewportSchema,
  startUrl: z.url(),
  startUrls: z.array(z.url()).nonempty().optional(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  session: z.enum(["guest", "storage-state"]).optional(),
  componentGraph: componentGraphSchema.optional(),
  goalGraph: goalGraphSchema.optional(),
  sessionRole: sessionRoleSchema.optional(),
  navigation: z.object({ roots: z.array(rootSchema), externalEntries: z.array(z.url()) }).optional(),
  candidates: z.array(candidateSchema).optional(),
  // 직접 수집 시 진입점에서 확인한 화면 경로다. 이전 실행의 결과에는 없을 수 있다.
  routeInventory: z.object({ paths: z.array(z.string()), hash: z.boolean(),
    roleHints: z.array(z.object({ path: z.string(), role: sessionRoleSchema, file: z.string(), line: z.number().int().positive() })).optional(),
  }).optional(),
  screens: z.array(screenSchema),
  discovery: discoverySchema.optional(),
  scenarioChecks: z.object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).optional(),
  collectionChecks: z.array(z.object({
    path: z.string(), operationName: z.string(), variant: dataVariantSchema,
    status: z.enum(["verified", "incomplete", "unattempted"]), endpoint: transitionEndpointSchema.optional(),
    failure: z.string().optional(),
  })).optional(),
  // 기존 단일 화면 실행에는 전이 필드가 없다.
  transitions: z.array(observedTransitionSchema).default([]),
  limits: explorationLimitsSchema.optional(),
  captureMetrics: captureMetricsSchema.optional(),
  visualRefresh: z.object({selected:z.number(),refreshed:z.number(),retained:z.number(),failed:z.number(),fixtureImages:z.number(),
    elapsedMs:z.number(),visualWaitMs:z.number(),requested:z.number(),succeeded:z.number(),visible:z.number(),loaded:z.number(),synthetic:z.number(),comparisonFrames:z.number().optional()}).optional(),
  exploration: z.object({
    maxNodes: z.number().int().positive(),
    usedNodes: z.number().int().nonnegative(),
    remainingNodes: z.number().int().nonnegative(),
    skippedScreens: z.number().int().nonnegative(),
    skippedActions: z.number().int().nonnegative(),
    events: z.array(explorationEventSchema).optional(),
    mode: z.enum(["fast", "full"]).optional(),
    pendingActions: z.number().int().nonnegative().optional(),
    stopReason: z.enum(["exhausted", "time", "nodes", "interrupted", "limits"]).optional(),
    rotation: z.object({
      funded: z.array(z.url()),
      turns: z.array(z.tuple([z.url(), z.number().int().nonnegative()])),
    }).optional(),
    completion: z.enum(["complete", "partial"]).optional(),
  }).optional(),
  diagnostics: z.array(diagnosticSchema).optional(),
}).refine((run) => run.screens.length > 0 || Boolean(run.discovery), { path: ["screens"], message: "No capture or discovery report." }).refine((run) => {
  const screens = new Map(run.screens.map((screen) => [screen.id, screen]));
  const graph = new Set(run.discovery?.structure?.transitions.map(({ id }) => id));
  const targets = new Set(run.discovery?.targets.map(({ id }) => id));
  const previews = run.discovery?.previews ?? [];
  const wireframes = run.discovery?.wireframes ?? [];
  const hasState = ({ screenId, instanceId, stateId }: z.infer<typeof transitionEndpointSchema>) =>
    screens.get(screenId)?.instances.find(({ id }) => id === instanceId)?.states.some(({ id }) => id === stateId);
  return run.transitions.every(({ from, to, transitionId }) => hasState(from) && hasState(to) && (!transitionId || graph.has(transitionId))) &&
    (run.collectionChecks?.every(({ endpoint, status }) => endpoint ? hasState(endpoint) : status !== "verified") ?? true) &&
    (run.discovery?.targets.every(({ endpoint }) => !endpoint || hasState(endpoint)) ?? true) &&
    (run.discovery?.dataProfiles?.every(({ endpoint }) => !endpoint || hasState(endpoint)) ?? true) &&
    new Set(previews.map(({ targetId }) => targetId)).size === previews.length &&
    previews.every(({ targetId, status, frame }) => targets.has(targetId) && (status === "rendered") === Boolean(frame)) &&
    new Set(wireframes.map(({ targetId }) => targetId)).size === wireframes.length && wireframes.every(({ targetId, elements }) => {
      const ids = new Set<string>();
      const pending = [...elements];
      for (const element of pending) {
        if (ids.has(element.id)) return false;
        ids.add(element.id);
        for (const event of element.events) {
          if (ids.has(event.id) || event.transitions.some((id) => !graph.has(id))) return false;
          ids.add(event.id);
        }
        pending.push(...element.children);
      }
      return targets.has(targetId);
    });
}, { message: "Capture, preview and wireframe references must resolve to the saved source graph and screens." });

export type AnalysisRun = z.infer<typeof analysisRunSchema>;
export type PreviewReport = NonNullable<NonNullable<AnalysisRun["discovery"]>["previews"]>[number];
export type Screen = z.infer<typeof screenSchema>;
export type Capture = z.infer<typeof captureSchema>;
export type ObservedTransition = z.infer<typeof observedTransitionSchema>;
export type SourceLocation = z.infer<typeof sourceLocationSchema>;
export type ScreenElement = z.infer<typeof screenElementSchema>;
export type CallNode = z.infer<typeof callNodeSchema>;
export type CallGraph = z.infer<typeof callGraphSchema>;
export type ExplorationLimits = z.infer<typeof explorationLimitsSchema>;
export type NetworkSettings = z.infer<typeof networkSettingsSchema>;
export type PrivacySettings = z.infer<typeof privacySettingsSchema>;
export type NavigationSettings = z.infer<typeof navigationSettingsSchema>;
export type ScreenNetwork = z.infer<typeof screenNetworkSchema>;
export type Viewport = z.infer<typeof viewportSchema>;
export type CaptureReadiness = z.infer<typeof captureReadinessSchema>;
export type ReadinessSettings = z.infer<typeof readinessSettingsSchema>;
export type CaptureScenario = z.infer<typeof scenariosSchema>[number];
