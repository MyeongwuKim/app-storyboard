import { z } from "zod";

const viewportSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

const captureSchema = viewportSchema.extend({
  kind: z.literal("viewport"),
  file: z.string().regex(/^captures\/[a-z0-9-]+\.png$/),
  capturedAt: z.iso.datetime(),
});

const stateSchema = z.object({
  id: z.string(),
  url: z.url(),
  capture: captureSchema,
});

const instanceSchema = z.object({
  id: z.string(),
  url: z.url(),
  initialStateId: z.string(),
  states: z.array(stateSchema).nonempty(),
}).refine((instance) => instance.states.some((state) => state.id === instance.initialStateId));

const screenSchema = z.object({
  id: z.string(),
  title: z.string(),
  pathname: z.string(),
  instances: z.array(instanceSchema).nonempty(),
});

/** 검증된 캡처 파일과 화면 계층을 분석기와 오프라인 뷰어가 공유한다. */
export const analysisRunSchema = z.object({
  schemaVersion: z.literal(1),
  projectPath: z.string(),
  viewport: viewportSchema,
  startUrl: z.url(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  screens: z.array(screenSchema).nonempty(),
});

export type AnalysisRun = z.infer<typeof analysisRunSchema>;
export type Screen = z.infer<typeof screenSchema>;
export type Capture = z.infer<typeof captureSchema>;
