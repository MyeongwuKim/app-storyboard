import { boardDraftSchema } from "./board-model.js";
import { suggestionSchema } from "./goal-model.js";
import { z } from "zod";
import { applicationStructureSchema, conditions, dataFlowStepSchema, evidenceSchema, fixtureEndpoint, journeySchema, localPath,
  overviewSchema, plannedScenarioSchema, transitionDraftSchema } from "./structure.js";

export const targetSchema = z.strictObject({
  id: z.string(), title: z.string(), kind: z.enum(["route", "overlay", "state", "component"]), group: z.string().nullable(),
  parentId: z.string().nullable(), path: localPath.nullable(), requiresAuth: z.boolean(),
  preconditions: z.array(z.string()), expect: z.strictObject(conditions), evidence: z.array(evidenceSchema),
});
const appSchema = z.strictObject({ summary: z.string(), stack: z.array(z.string()), devScript: z.string().nullable() });
const fileReviewSchema = z.strictObject({ path: z.string(), summary: z.string(), evidence: evidenceSchema });
const fixtureSchema = z.strictObject({ targetId: z.string(), reason: z.string(), source: evidenceSchema,
  localGet: localPath.nullable(), syntheticJson: z.string().nullable() });
const dataFixtureSchema = z.strictObject({
  operation: z.string(), json: z.string(), variables: z.string().nullable(), status: z.number().int(),
});
const dataLinkSchema = z.strictObject({
  fromOperation: z.string(), fromPointer: z.string(),
  toOperation: z.string(), toPointer: z.string(), valueIn: z.enum(["response", "variables"]),
});
const dataVariant = z.enum(["populated", "empty", "loading", "error", "permission"]);
export const dataDraftSchema = z.strictObject({ profiles: z.array(z.strictObject({
  targetId: z.string(), variant: dataVariant, reason: z.string(), evidence: z.array(evidenceSchema),
  expect: z.strictObject(conditions), fixtures: z.array(dataFixtureSchema), links: z.array(dataLinkSchema),
  flow: z.array(dataFlowStepSchema),
  scenario: plannedScenarioSchema.nullable(),
})), diagnostics: z.array(z.string()) });
const dataProfileSchema = dataDraftSchema.shape.profiles.element.partial({ flow: true }).extend({
  endpoint: fixtureEndpoint,
  deferredOperations: z.array(z.string()).optional(),
  contracts: z.array(z.strictObject({ operation: z.string(), document: z.string(), source: evidenceSchema,
    responseFile: z.string(), responseType: z.string(),
    responseAnchor: z.object({ line: z.number().int().positive(), column: z.number().int().positive() }).optional(),
    documentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    get: localPath.optional(), endpoint: fixtureEndpoint.optional() })),
});
export const discoveryDraftSchema = z.strictObject({
  app: appSchema, files: z.array(fileReviewSchema), targets: z.array(targetSchema), scenarios: z.array(plannedScenarioSchema),
  fixtures: z.array(fixtureSchema),
});
export const repairDraftSchema = z.strictObject({ scenarios: z.array(plannedScenarioSchema) });
export const journeyDraftSchema = z.strictObject({ journeys: z.array(journeySchema), targets: z.array(targetSchema) });
export const integrationDraftSchema = z.strictObject({ reviewed: z.array(z.string()), targets: z.array(targetSchema),
  transitions: z.array(transitionDraftSchema) });
export const sourceIntegrationDraftSchema = z.strictObject({
  reviewed: z.array(z.strictObject({ id: z.string(), evidence: evidenceSchema })),
  targets: z.array(targetSchema.omit({ expect: true })),
  transitions: z.array(transitionDraftSchema.omit({ scenario: true })),
});

const previewImport = z.strictObject({ file: z.string(), exportName: z.string() });
const previewExpectation = z.strictObject(conditions);
const previewInput = z.strictObject({ kind: z.enum(["fill", "select"]), value: z.string() });
const previewStep = z.strictObject({ selector: z.string(), label: z.string(), expect: previewExpectation, input: previewInput.nullable().optional() });
export const previewPlanSchema = z.strictObject({
  targetId: z.string(),
  component: previewImport,
  propsJson: z.string(),
  callbacks: z.array(z.string()),
  providers: z.array(z.strictObject({ ...previewImport.shape, kind: z.enum(["provider", "context"]), propsJson: z.string() })),
  stores: z.array(z.strictObject({ ...previewImport.shape, stateJson: z.string() })),
  queryClient: z.strictObject({ seeds: z.array(z.strictObject({ keyJson: z.string(), dataJson: z.string() })) }).nullable(),
  router: z.strictObject({ entry: localPath, pattern: localPath, mode: z.enum(["memory", "data", "tree"]), loaderDataJson: z.string().nullable() }).nullable(),
  styles: z.array(z.string()),
  document: z.strictObject({ lang: z.string().nullable(), htmlClass: z.string().nullable(), bodyClass: z.string().nullable() }),
  fixtures: z.array(dataFixtureSchema.extend({ endpoint: localPath.nullable() })),
  steps: z.array(previewStep),
  expect: previewExpectation,
  evidence: z.array(evidenceSchema),
});
export const previewDraftSchema = z.strictObject({ previews: z.array(previewPlanSchema.extend({
    steps: z.array(previewStep.extend({ input: previewInput.nullable() })),
  })),
  unavailable: z.array(z.strictObject({ targetId: z.string(), reason: z.string(), neededFiles: z.array(z.string()) })) });

const inventoryFileSchema = z.object({
  path: z.string(), bytes: z.number().int(), hash: z.string().optional(),
  status: z.enum(["analyzed", "unanalyzed", "excluded"]), reason: z.string().optional(),
  summary: z.string().optional(), evidence: evidenceSchema.optional(),
  reviewedParts: z.array(z.object({ id: z.string(), summary: z.string(), evidence: evidenceSchema })).optional(),
});
export const planSchema = z.strictObject({
  schemaVersion: z.literal(1), projectPath: z.string(), app: appSchema,
  inventory: z.object({ skillHash: z.string(), reviewSkillHash: z.string().optional(), fingerprint: z.string(), files: z.array(inventoryFileSchema),
    engine: z.string().optional(), relationshipEngine: z.string().optional(), integrationTargets: z.array(z.string()).optional(),
    rootReviewFiles: z.record(z.string(), z.array(z.string())).optional(), scopedFiles: z.array(z.string()).optional(),
    analysisMode: z.enum(["runtime", "source"]).optional() }),
  targets: z.array(targetSchema), scenarios: z.array(plannedScenarioSchema), fixtures: z.array(fixtureSchema).default([]), diagnostics: z.array(z.string()),
  structure: applicationStructureSchema.optional(), journeys: z.array(journeySchema).optional(),
  dataProfiles: z.array(dataProfileSchema).optional(),
  previews: z.array(previewPlanSchema).optional(),
});

/** Codex의 JSON Schema와 저장 계획의 검증은 동일한 선언을 사용한다. */
export function agentOutputSchema(mode: "board" | "goals" | "discover" | "repair" | "journey" | "overview" | "data" | "integrate" | "source-integrate" | "preview") {
  const transition = transitionDraftSchema.required();
  const { $schema, ...schema } = z.toJSONSchema({ board: boardDraftSchema, goals: suggestionSchema, discover: discoveryDraftSchema, repair: repairDraftSchema, journey: journeyDraftSchema,
    overview: overviewSchema.required(), data: dataDraftSchema,
    integrate: integrationDraftSchema.extend({ transitions: z.array(transition) }),
    "source-integrate": sourceIntegrationDraftSchema.extend({ transitions: z.array(transition.omit({ scenario: true })) }),
    preview: previewDraftSchema }[mode]);
  return schema;
}

export type ProjectPlan = z.infer<typeof planSchema>;
export type PlannedTarget = z.infer<typeof targetSchema>;
export type PlannedScenario = z.infer<typeof plannedScenarioSchema>;
export type DiscoveryDraft = z.infer<typeof discoveryDraftSchema>;
export type IntegrationDraft = z.infer<typeof integrationDraftSchema>;
export type FileInventory = ProjectPlan["inventory"]["files"][number];
export type DataProfile = z.infer<typeof dataProfileSchema>;
export type PreviewPlan = z.infer<typeof previewPlanSchema>;
