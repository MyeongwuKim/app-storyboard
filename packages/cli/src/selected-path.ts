import type { captureStoryboard } from "@app-storyboard/core/capture";
import { interactionEvidence } from "@app-storyboard/core/exploration-stats";
import type { AnalysisRun } from "@app-storyboard/core/result";

type Point = AnalysisRun["transitions"][number]["from"];
type Selection = NonNullable<Parameters<typeof captureStoryboard>[0]["selection"]>;
export const pointKey = (p: Point) => JSON.stringify([p.screenId,p.instanceId,p.stateId]);

/** 클릭 근거가 있는 경로만 따라간다. 과거 실행에서 가져온 스크립트나 선택자는 사용하지 않는다. */
export function selectedPath(run: AnalysisRun, key: string) {
  const {states, clicks, rows} = interactionEvidence(run);
  const branch = key.startsWith("branch:");
  const row = !branch && rows.find(e=>key === "action:"+e.id || key === "record:"+e.id);
  if (!branch && (!row || row.cause === "safety" || row.cause === "unsupported")) return;
  const destination = row ? pointKey(row.from) : key.slice(7);
  const paths = new Map<string,{start:string;steps:Selection["steps"]}>();
  const anchors = run.startUrls ?? [run.startUrl];
  const seed = (point: Point, start:string) => {
    if (!paths.has(pointKey(point))) paths.set(pointKey(point),{start,steps:[]});
  };
  for (const e of rows) {
    const task = e.traversal ?? e.recheck;
    if (task && !task.actions.length && anchors.includes(task.initialUrl)) seed(e.from,task.initialUrl);
  }
  for (const screen of run.screens) for (const instance of screen.instances) {
    if (anchors.includes(instance.url)) seed({screenId:screen.id,instanceId:instance.id,stateId:instance.initialStateId},instance.url);
  }
  function step(from:string, id?:string) {
    const state = states.get(from);
    const el = state?.elements?.find(item=>item.id===id);
    if (el && state?.fingerprint) return {url:state.url,identity:state.fingerprint,id:el.id,name:el.name};
  }
  // 순회 중 새로 추가되는 정점은 선행 경로가 짧은 순서로 한 번씩 방문한다.
  for (const [from,path] of paths) {
    if (from===destination) break;
    for (const click of clicks) {
      const to = pointKey(click.to);
      if (pointKey(click.from)!==from || paths.has(to)) continue;
      const next = step(from,click.elementId);
      if (next) paths.set(to,{...path,steps:[...path.steps,next]});
    }
  }
  const path = paths.get(destination);
  const state = states.get(destination);
  if (!path || !state?.fingerprint) return;
  const selection:Selection = {steps:[...path.steps]};
  if (row) {
    const action = step(destination,row.elementId);
    if (!action) return;
    selection.steps.push(action);
  } else selection.branch = {url:state.url,identity:state.fingerprint};
  return {start:path.start,selection};
}
