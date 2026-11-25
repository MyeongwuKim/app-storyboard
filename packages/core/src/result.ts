import { z } from "zod";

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
    relation: z.literal("returns-handler").optional() })),
});

const screenElementSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: sourceLocationSchema.optional(),
  handler: sourceLocationSchema.optional(),
  reason: z.string().optional(),
  href: z.url().optional(),
  directBlocked: z.boolean().optional(),
  bounds: rectangleSchema.optional(),
  fullBounds: rectangleSchema.optional(),
  fullPositionReason: z.string().optional(),
  callGraph: callGraphSchema.optional(),
  skip: z.string().optional(),
});

const readRuleSchema = z.object({ url: z.string().min(1), method: z.literal("GET").default("GET") });
export const networkSettingsSchema = z.object({
  mocks: z.array(readRuleSchema.extend({ json: z.json(), status: z.number().int().min(200).max(599).default(200) })).default([]),
  allowReads: z.array(readRuleSchema).default([]),
  requiredReads: z.array(readRuleSchema).default([]),
  allowGraphqlReads: z.array(z.object({ url: z.string().min(1), operationName: z.string().min(1), document: z.string().min(1) })).default([]),
});

const screenNetworkSchema = z.object({
  blocked: z.array(z.object({ method: z.string(), url: z.url(), reason: z.string() })),
  missingRequired: z.array(z.url()),
});

export const readinessSettingsSchema = z.object({
  stableForMs: z.number().int().min(0).default(75),
  maxWaitMs: z.number().int().positive().default(1500),
  screens: z.array(z.object({
    path: z.string().startsWith("/"),
    maxWaitMs: z.number().int().positive().optional(),
    visible: z.array(z.string()).optional(),
    hidden: z.array(z.string()).optional(),
    text: z.array(z.string()).optional(),
  })).default([]),
});

const captureReadinessSchema = z.object({
  status: z.enum(["ready", "condition-unmet", "timeout", "render-failed"]),
  reasons: z.array(z.string()),
  timedOut: z.boolean(),
});

const stateSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  fingerprint: z.string().optional(),
  url: z.url(),
  capture: captureSchema,
  fullCapture: captureSchema.optional(),
  elements: z.array(screenElementSchema).optional(),
  network: screenNetworkSchema.optional(),
  readiness: captureReadinessSchema.optional(),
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
  trigger: z.enum(["direct-url", "element-click"]),
  elementId: z.string().optional(),
  href: z.url().optional(),
});

export const explorationLimitsSchema = z.object({
  maxStateDepth: z.number().int().min(0).default(2),
  maxStatesPerScreen: z.number().int().min(0).default(50),
  maxNodes: z.number().int().min(3).default(250),
  maxDurationMs: z.number().int().positive().default(120_000),
});

const diagnosticSchema = z.object({
  url: z.string(), message: z.string(), destination: z.url().optional(), code: z.string().optional(),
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
  screens: z.array(screenSchema).nonempty(),
  // 기존 단일 화면 실행에는 전이 필드가 없다.
  transitions: z.array(observedTransitionSchema).default([]),
  limits: explorationLimitsSchema.optional(),
  diagnostics: z.array(diagnosticSchema).optional(),
}).refine((run) => {
  const screens = new Map(run.screens.map((screen) => [screen.id, screen]));
  const hasState = ({ screenId, instanceId, stateId }: z.infer<typeof transitionEndpointSchema>) =>
    screens.get(screenId)?.instances.find(({ id }) => id === instanceId)?.states.some(({ id }) => id === stateId);
  return run.transitions.every(({ from, to }) => hasState(from) && hasState(to));
}, { path: ["transitions"], message: "Both endpoints must reference a saved screen, instance, and state." });

export type AnalysisRun = z.infer<typeof analysisRunSchema>;
export type Screen = z.infer<typeof screenSchema>;
export type Capture = z.infer<typeof captureSchema>;
export type ObservedTransition = z.infer<typeof observedTransitionSchema>;
export type SourceLocation = z.infer<typeof sourceLocationSchema>;
export type ScreenElement = z.infer<typeof screenElementSchema>;
export type CallNode = z.infer<typeof callNodeSchema>;
export type CallGraph = z.infer<typeof callGraphSchema>;
export type ExplorationLimits = z.infer<typeof explorationLimitsSchema>;
export type NetworkSettings = z.infer<typeof networkSettingsSchema>;
export type ScreenNetwork = z.infer<typeof screenNetworkSchema>;
export type Viewport = z.infer<typeof viewportSchema>;
export type CaptureReadiness = z.infer<typeof captureReadinessSchema>;
export type ReadinessSettings = z.infer<typeof readinessSettingsSchema>;
