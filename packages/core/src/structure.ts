import { z } from "zod";

const source = z.object({ file: z.string(), line: z.number().int().positive(), column: z.number().int().positive(), snippet: z.string() });
// props에는 원본 문자열이 들어 있는 코드 조각을 복제하지 않고 위치만 보관한다.
const position = source.omit({ snippet: true });
const componentInput = z.object({
  name: z.string(), local: z.string().optional(), type: z.string().optional(), optional: z.boolean().optional(),
  defaultValue: z.string().optional(), source: position.optional(),
  uses: z.array(z.object({ kind: z.enum(["read", "call", "forward"]), source: position, target: z.string().optional() })),
});
const jsxCall = z.object({
  name: z.string(), source: position, childId: z.string().optional(), guards: z.array(z.string()),
  screenIds: z.array(z.string()).optional(),
  props: z.array(z.object({
    name: z.string(), expression: z.string(), source: position, fromProp: z.string().optional(),
    kind: z.enum(["attribute", "spread", "children"]), status: z.enum(["supplied", "overridden", "unknown"]),
  })),
});
/** JSX 선언은 한 번만 저장하고 동일한 자식을 부르는 여러 위치는 별도의 전달 기록으로 남긴다. */
export const componentGraphSchema = z.object({
  roots: z.record(z.string(), z.array(z.string())),
  sourceTokens: z.record(z.string(), z.array(z.string().max(8192).regex(/^[\w-]+$/))).optional(),
  components: z.array(z.object({
    id: z.string(), name: z.string(), source: position,
    calls: z.array(jsxCall), inputs: z.array(componentInput),
  })),
  truncated: z.boolean(),
}).refine(({ roots, components }) => {
  const ids = new Set(components.map(item => item.id));
  return ids.size === components.length && Object.values(roots).every(list => list.every(id => ids.has(id))) &&
    components.every(item => item.calls.every(call => call.childId === undefined || ids.has(call.childId)));
}, { message: "Component references must resolve to known declarations." });
export type ComponentGraph = z.infer<typeof componentGraphSchema>;
export const evidenceSchema = z.strictObject({ file: z.string(), line: z.number().int(), quote: z.string() });
export const conditions = { visible: z.array(z.string()), hidden: z.array(z.string()), text: z.array(z.string()) };
export const localPath = z.string().regex(/^\/(?:[^/\\\s#][^\\\s#]*)?$/);
/** 로컬 주소는 관찰된 원래 포트를 유지하며 사용자 정보와 요청 매개변수를 포함하지 않는다. */
export function loopbackReadUrl(value: string) {
  const url = URL.parse(value);
  return url && ["http:", "https:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    !url.username && !url.password && !url.search && !url.hash ? url : undefined;
}
export const fixtureEndpoint = z.union([localPath, z.string().refine((value) => Boolean(loopbackReadUrl(value)))]);
const scenarioStepSchema = z.strictObject({
  targetId: z.string(), selector: z.string(), label: z.string(),
  expect: z.strictObject({ url: localPath.nullable(), ...conditions }),
});
export const plannedScenarioSchema = z.strictObject({
  id: z.string(), startUrl: localPath, requiresAuth: z.boolean(), steps: z.array(scenarioStepSchema),
});
export const dataFlowStepSchema = z.strictObject({
  name: z.string(), kind: z.enum(["api", "hook", "function", "store", "state", "component", "event", "condition", "prop", "route"]),
  evidence: evidenceSchema,
});
const replaySchema = plannedScenarioSchema.extend({
  steps: z.array(scenarioStepSchema.extend({ transitionId: z.string().optional() })),
  dataTargetId: z.string().optional(),
});
const surfaceSchema = z.enum(["screen", "state"]);
const navigationKindSchema = z.enum(["entry", "return", "tab-switch"]);
const eventSchema = z.strictObject({
  component: z.string().nullable(), event: z.string().nullable(), handler: z.string().nullable(), arguments: z.array(z.string()),
});
export const transitionDraftSchema = z.strictObject({
  from: z.string(), to: z.string(), label: z.string(), surface: surfaceSchema,
  navigationKind: navigationKindSchema.nullable().optional(),
  event: eventSchema, operations: z.array(z.string()), flow: z.array(dataFlowStepSchema), evidence: z.array(evidenceSchema),
  scenario: plannedScenarioSchema.nullable(), reason: z.string().nullable(),
});
const transitionSchema = z.object({
  id: z.string(), from: z.string(), to: z.string(), label: z.string(),
  role: z.enum(["primary", "supporting", "hierarchy"]), source: source.optional(),
  provenance: z.enum(["source", "inferred"]).optional(),
  surface: surfaceSchema.optional(), navigationKind: navigationKindSchema.optional(),
  event: eventSchema.optional(), flow: z.array(dataFlowStepSchema).optional(),
  operations: z.array(z.string()).optional(), evidence: z.array(evidenceSchema).optional(),
  condition: z.object(conditions).optional(), replay: z.array(replaySchema).optional(),
  execution: z.object({ status: z.enum(["unplanned", "planned", "blocked", "failed", "verified"]), reason: z.string().optional() }).optional(),
});
export const codeNodeSchema = z.object({ id: z.string(), name: z.string(),
  kind: z.enum(["screen", "route", "component", "hook", "store", "state", "condition", "event", "function", "api", "bridge"]),
  source: source.optional() });
export const codeRelationSchema = z.object({ id: z.string(), from: z.string(), to: z.string(),
  kind: z.enum(["renders", "enters", "uses", "passes", "reads", "writes", "guards", "handles", "calls", "request", "transition"]),
  provenance: z.enum(["source", "inferred", "observed"]), label: z.string(), source: source.optional() });
export const journeySchema = z.strictObject({ name: z.string(), goal: z.string(), steps: z.array(z.strictObject({
  from: z.string(), to: z.string(), label: z.string(), role: z.enum(["primary", "supporting"]),
  evidence: z.strictObject({ file: z.string(), line: z.number().int(), quote: z.string() }),
})) });
// 이전 분석에서는 기능 태그의 대상 목록에 주요 상태 화면도 함께 저장했다.
export const overviewSchema = z.strictObject({
  features: z.array(z.strictObject({ name: z.string(), targets: z.array(z.string()) })),
  milestones: z.array(z.string()).optional(),
});

/** 화면과 진입 흐름을 코드 기호에 연결한다. 실행 결과는 같은 화면 ID를 참조한다. */
export const applicationStructureSchema = z.object({
  files: z.record(z.string(), z.array(z.string())).optional(),
  navigation: z.array(z.object({ path: localPath, label: z.string(), evidence: evidenceSchema })).optional(),
  overview: overviewSchema.optional(),
  nodes: z.array(codeNodeSchema), relations: z.array(codeRelationSchema),
  screens: z.record(z.string(), z.object({ entryId: z.string(), relationIds: z.array(z.string()), duplicateOf: z.string().optional(), preview: z.boolean().optional() })),
  features: z.array(z.object({ id: z.string(), name: z.string(), goal: z.string().optional(), targets: z.array(z.string()) })),
  transitions: z.array(transitionSchema),
  transitionGraph: z.literal(1).optional(),
  relationshipAnalysis: z.object({
    status: z.enum(["pending", "partial", "complete"]), reviewed: z.array(z.string()), pending: z.array(z.string()),
    evidence: z.record(z.string(), evidenceSchema).optional(),
  }).optional(),
}).refine(({ nodes, relations, screens, features, transitions, overview, transitionGraph }) => {
  const nodeIds = new Set(nodes.map(({ id }) => id));
  const relationIds = new Set(relations.map(({ id }) => id));
  const screenIds = new Set(Object.keys(screens));
  const transitionIds = new Set(transitions.map(({ id }) => id));
  return nodeIds.size === nodes.length && relationIds.size === relations.length &&
    relations.every(({ from, to }) => nodeIds.has(from) && nodeIds.has(to)) &&
    Object.values(screens).every(({ entryId, relationIds: ids, duplicateOf }) => nodeIds.has(entryId) &&
      ids.every((id) => relationIds.has(id)) && (!duplicateOf || screenIds.has(duplicateOf))) &&
    features.every(({ targets }) => targets.every((id) => screenIds.has(id))) &&
    (overview?.features.every(({ targets }) => targets.every((id) => screenIds.has(id))) ?? true) &&
    (overview?.milestones?.every((id) => screenIds.has(id)) ?? true) &&
    transitions.every(({ from, to, replay }) => screenIds.has(from) && screenIds.has(to) &&
      (!transitionGraph || (replay ?? []).every(({ dataTargetId, steps }) =>
        (!dataTargetId || screenIds.has(dataTargetId)) && steps.every(({ targetId, transitionId }) =>
          screenIds.has(targetId) && (!transitionId || transitionIds.has(transitionId))))));
}, { message: "Application structure references must resolve to known nodes, relationships and screens." });

export type CodeNode = z.infer<typeof codeNodeSchema>;
export type CodeRelation = z.infer<typeof codeRelationSchema>;
export type ApplicationStructure = z.infer<typeof applicationStructureSchema>;
export type Journey = z.infer<typeof journeySchema>;
export type GraphTransition = z.infer<typeof transitionSchema>;
export type TransitionDraft = z.infer<typeof transitionDraftSchema>;
