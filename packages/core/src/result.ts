import { z } from "zod";
import { applicationStructureSchema, dataFlowStepSchema } from "./structure.js";
import { targetSchema } from "./plan.js";

const viewportSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

export const viewportSettingsSchema = z.union([z.enum(["web", "mobile"]), viewportSchema]).default("web")
  .transform((value) => value === "web" ? { width: 1440, height: 900 } :
    value === "mobile" ? { width: 390, height: 844 } : value);

const captureSchema = viewportSchema.extend({
  kind: z.enum(["viewport", "full-page"]),
  file: z.string().regex(/^captures\/[a-z0-9-]+\.png$/),
  capturedAt: z.iso.datetime(),
});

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
  sourceSelector: z.string().optional(),
  source: sourceLocationSchema.optional(),
  handler: sourceLocationSchema.optional(),
  reason: z.string().optional(),
  href: z.url().optional(),
  navigation: z.literal("primary").optional(),
  directBlocked: z.boolean().optional(),
  bounds: rectangleSchema.optional(),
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
  graphqlMocks: z.array(graphqlRuleSchema.extend({ ...mockBody, variables: z.record(z.string(), z.json()).optional(),
    generated: z.boolean().optional(), hold: z.boolean().optional() })).default([]),
});

const requestInfo = { method: z.string(), url: z.url(), operation: z.string().optional(), read: z.enum(["http", "graphql"]).optional(),
  documentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(), queryKeys: z.array(z.string()).optional() };
const screenNetworkSchema = z.object({
  blocked: z.array(z.object({ ...requestInfo, reason: z.string() })),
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
});

const rootSchema = z.object({ url: z.url(), label: z.string() });

export const readinessSettingsSchema = z.object({
  stableForMs: z.number().int().min(0).default(75),
  maxWaitMs: z.number().int().positive().default(1500),
  screens: z.array(contentConditionsSchema.extend({
    path: z.string().startsWith("/"),
    maxWaitMs: z.number().int().positive().optional(),
    content: z.string().trim().min(1).optional(),
    failOnBlockedData: z.boolean().optional(),
    useConfiguredEntry: z.boolean().optional(),
    authGate: z.string().trim().min(1).optional(),
    requiredGraphql: z.array(z.string().regex(/^[_A-Za-z][_0-9A-Za-z]*$/)).optional(),
  })).default([]),
});

const localPath = z.string().regex(/^\/(?![\\/])[^\\]*$/);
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
    expect: contentConditionsSchema.extend({ url: localPath.optional() }).refine(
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

const stateSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  heading: z.string().optional(),
  access: z.literal("login-required").optional(),
  fingerprint: z.string().optional(),
  url: z.url(),
  capture: captureSchema,
  fullCapture: captureSchema.optional(),
  elements: z.array(screenElementSchema).optional(),
  network: screenNetworkSchema.optional(),
  readiness: captureReadinessSchema.optional(),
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
  feedback: z.object({
    passes: z.array(z.object({ capture: z.string(), targets: z.number(), verified: z.number(),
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
export const analysisRunSchema = z.object({
  schemaVersion: z.literal(1),
  projectPath: z.string(),
  viewport: viewportSchema,
  startUrl: z.url(),
  startUrls: z.array(z.url()).nonempty().optional(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  session: z.enum(["guest", "storage-state"]).optional(),
  navigation: z.object({ roots: z.array(rootSchema), externalEntries: z.array(z.url()) }).optional(),
  candidates: z.array(candidateSchema).optional(),
  screens: z.array(screenSchema),
  discovery: discoverySchema.optional(),
  // 기존 단일 화면 실행에는 전이 필드가 없다.
  transitions: z.array(observedTransitionSchema).default([]),
  limits: explorationLimitsSchema.optional(),
  exploration: z.object({
    maxNodes: z.number().int().positive(),
    usedNodes: z.number().int().nonnegative(),
    remainingNodes: z.number().int().nonnegative(),
    skippedScreens: z.number().int().nonnegative(),
    skippedActions: z.number().int().nonnegative(),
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
