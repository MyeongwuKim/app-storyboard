import { z } from "zod";

// 정적 근거에는 실행 중의 입력값, 쿠키, 원문 코드가 필요하지 않다.
const point = z.object({file:z.string(), line:z.number().int().positive(), column:z.number().int().positive()});
const goal = z.object({
  id:z.string(), source:point, handler:point.optional(), components:z.array(point), route:z.string().optional(), routes:z.array(z.string()).optional(),
  control:z.enum(["input","link","button","control"]), guards:z.array(point), reads:z.array(point),
  calls:z.array(z.object({kind:z.string(),source:point})),
  requires:z.array(z.enum(["session","permission","input","data","condition","query"])),
  effect:z.enum(["route","reveal","state","unknown"]), destination:z.string().optional(),
  reveals:z.array(z.string()), scenario:z.array(z.string()), alternatives:z.array(z.string()),
});
export const suggestionSchema = z.strictObject({ choices:z.array(z.strictObject({
  goal:z.string(), via:z.string().nullable(), intent:z.enum(["disclosure","selection","navigation","input","unknown"])
})) });
export const goalGraphSchema = z.object({
  hints:z.object({files:z.number(), actions:z.number(), recorded:z.number()}).optional(),
  files:z.number(), goals:z.array(goal), unexpanded:z.number(), truncated:z.boolean(),
  ai:z.enum(["off","unused","failed","reviewed","reused"]), suggestions:suggestionSchema.shape.choices,
  observations:z.array(z.object({event:z.string(),goal:z.string(),via:z.array(z.string()),
    outcome:z.enum(["confirmed","different","observed","unverified"])})),
  queries:z.array(z.object({first:z.string(),second:z.string(),outcome:z.enum(["different","same-observed-action","unverified"])})),
});
export type GoalGraph = z.infer<typeof goalGraphSchema>;
export type Goal = GoalGraph["goals"][number];
export type GoalHint = Pick<Goal,"id"|"control"|"effect"|"requires"|"alternatives"> & {
  depth:number; branches:number; calls:string[]; intentHints:string[];
};
