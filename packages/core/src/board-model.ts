import { z } from "zod";
import { componentGraphSchema } from "./structure.js";

const point = z.object({ file: z.string(), line: z.number().int().positive(), column: z.number().int().positive() });
const ids = z.array(z.string());
const page = z.object({
  id: z.string(), path: z.string(), name: z.string(), source: point,
  roots: ids, layouts: ids, reason: z.string().optional(), redirect: z.string().optional(),
});
const action = z.object({
  id: z.string(), pages: ids, component: z.string().optional(), label: z.string(),
  kind: z.enum(["navigate", "back", "open", "close", "state", "input", "data", "external", "none", "unknown"]),
  target: z.string().optional(), condition: z.string().optional(), source: point,
  handler: point.optional(), via: z.array(point).optional(), shared: z.boolean().optional(),
});
const fact = z.object({
  component: z.string(), kind: z.enum(["hook", "store", "state", "query", "api", "repeat", "condition", "context"]),
  name: z.string(), source: point, fields: ids.optional(), definition: point.optional(),
});
const image = z.object({
  status: z.enum(["original","example","partial","structure","prerequisite","external","failed","unattempted"]).optional(),
  page: z.string().optional(), component: z.string().optional(), kind: z.enum(["example", "preview", "capture"]),
  title: z.string(), file: z.string().regex(/^captures\/[a-zA-Z0-9_-]+\.png$/).optional(),
  reason: z.string().optional(), props: ids.optional(), variant: z.string().optional(),
});
const insight = z.object({
  page: z.string(), summary: z.string(), flows: z.array(z.object({
    label: z.string(), actions: ids, target: z.string().optional(), reason: z.string(),
  })),
});

/** 정적 호출과 AI 해석, 미리보기는 분리한다. 화면 이미지로 이벤트 실행을 증명하지 않는다. */
export const sourceBoardSchema = z.object({
  version: z.literal(1), name: z.string(), pages: z.array(page), graph: componentGraphSchema,
  actions: z.array(action), facts: z.array(fact), images: z.array(image), insights: z.array(insight), notes: ids,
  usage: z.object({ calls: z.number(), cached: z.number(), input: z.number().optional(), output: z.number().optional() }).optional(),
});
export type SourceBoard = z.infer<typeof sourceBoardSchema>;
export type BoardPage = z.infer<typeof page>;
export type BoardAction = z.infer<typeof action>;
export type BoardPoint = z.infer<typeof point>;
export type BoardFact = z.infer<typeof fact>;
export type BoardInsight = z.infer<typeof insight>;
export type BoardImage = z.infer<typeof image>;

/** 모델 출력은 알려진 페이지와 해당 페이지의 동작 키로 다시 대조한다. */
export const boardDraftSchema = z.strictObject({
  pages: z.array(z.strictObject({
    page: z.string(), summary: z.string(), flows: z.array(z.strictObject({
      label: z.string(), actions: ids, target: z.string().nullable(), reason: z.string(),
    })),
  })),
});
