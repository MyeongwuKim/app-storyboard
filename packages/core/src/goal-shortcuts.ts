import { isDeepStrictEqual } from "node:util";
import type { AnalysisRun } from "./result.js";

type Event = NonNullable<NonNullable<AnalysisRun["exploration"]>["events"]>[number];
type Work = NonNullable<Event["traversal"]>;
type Prefix = Omit<Work,"action">;

// 호출부에서 동일 정점과 루트를 확인한다. 전체 경로를 다시 실행할 수 있는 순수 클릭 접두어만 교체한다.
export function shortenGoalPath(old: Prefix, direct: Prefix, work: Work): Work | undefined {
  if (old.initialUrl !== direct.initialUrl || old.initialUrl !== work.initialUrl ||
      old.fingerprint !== direct.fingerprint || old.data !== direct.data || old.stateDepth !== direct.stateDepth ||
      old.detailOperations || direct.detailOperations || work.detailOperations ||
      old.detailStep !== undefined || direct.detailStep !== undefined || work.detailStep !== undefined ||
      old.depth <= direct.depth || old.dataDepth <= direct.dataDepth || work.depth < old.depth ||
      work.dataDepth < old.dataDepth || old.depth !== old.actions.length || direct.depth !== direct.actions.length ||
      work.depth !== work.actions.length) return;
  const safe = (action: Work["actions"][number]) => "token" in action && !action.inputAction && action.before && action.beforeUrl;
  if (!work.actions.every(safe) || !direct.actions.every(safe) ||
      !isDeepStrictEqual(work.actions.slice(0,old.depth),old.actions)) return;
  const first = work.actions[old.depth];
  if ((first && "token" in first ? first.before : work.fingerprint) !== old.fingerprint) return;
  return { ...work, actions:[...direct.actions,...work.actions.slice(old.depth)],
    depth:work.depth-old.depth+direct.depth, dataDepth:work.dataDepth-old.dataDepth+direct.dataDepth };
}
