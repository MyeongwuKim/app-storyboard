import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { analysisRunSchema, viewportSettingsSchema } from "@app-storyboard/core/result";
import type { ProjectPlan } from "@app-storyboard/core/plan";
import { compileWireframes } from "@app-storyboard/core/wireframes";
import type { WireframeExpansion } from "@app-storyboard/core/wireframes";
import { indexSourceRelations } from "@app-storyboard/core/source-relations";
import { compileStructure } from "./application-structure.js";
import { writePlan } from "./plan-execution.js";
import { writeCache } from "./analysis-cache.js";
import type { SavedRun } from "./analysis-cache.js";
import { affectedTargets, sourceImpact } from "./source-impact.js";

/** 원본 JSX와 구조화된 분석 결과를 로컬 뷰어가 읽는 실행 manifest로 저장한다. */
export async function writeWireframeRun(plan: ProjectPlan, output: string, viewport: unknown, prior?: SavedRun, cache = false) {
  const startedAt = new Date().toISOString();
  const sourceIndex = indexSourceRelations(plan.projectPath,
    plan.inventory.files.filter(({ status, hash }) => status !== "excluded" || hash).map(({ path }) => path));
  const previous = prior?.run.discovery;
  const impact = prior && sourceImpact(prior.plan.inventory.files, plan.inventory.files,
    prior.plan.structure?.files, Object.fromEntries(sourceIndex.dependencies));
  const dirty = impact && previous ? affectedTargets(previous.targets, previous.structure, impact, sourceIndex.routeSources) : new Set<string>();
  let reuse = new Map<string, WireframeExpansion>();
  if (prior) {
    try {
      const entries = JSON.parse(await readFile(join(prior.directory, "wireframe-cache.json"), "utf8")) as [string, WireframeExpansion][];
      reuse = new Map(entries.filter(([id, value]) => !dirty.has(id) && value?.guards && Array.isArray(value.elements) &&
        Array.isArray(value.unresolved) && Array.isArray(value.overlays) && Array.isArray(value.paths)));
    } catch { /* 중간 산출물이 없으면 해당 JSX를 다시 읽는다. */ }
  }
  let result: ReturnType<typeof compileWireframes>;
  try { result = compileWireframes(plan, reuse); }
  catch (error) {
    if (!reuse.size) throw error;
    result = compileWireframes(plan);
  }
  const { targets, wireframes, aliases, transitions, unresolvedTargets, roots, declaredRoutes } = result;
  const oldTargets = new Map(previous?.targets.map(({ status: _status, reason: _reason, endpoint: _endpoint, ...target }) => [target.id, target]));
  for (const target of targets) if (JSON.stringify(oldTargets.get(target.id)) !== JSON.stringify(target)) dirty.add(target.id);
  const structure = compileStructure({ ...plan, targets }, sourceIndex, previous?.structure, dirty);
  structure.relationshipAnalysis = plan.structure?.relationshipAnalysis;
  for (const [alias, destination] of aliases) structure.screens[alias].duplicateOf = destination;
  structure.transitions = [...structure.transitions.filter(({ role }) => role === "hierarchy"), ...transitions];
  structure.overview = plan.structure?.overview;
  const inventory = { analyzed: 0, unanalyzed: 0, excluded: 0 };
  for (const { status } of plan.inventory.files) inventory[status]++;
  const diagnostics = [...plan.diagnostics];
  if (!wireframes.length) diagnostics.push("A supported React Router declaration with JSX could not be resolved.");
  for (const target of unresolvedTargets) diagnostics.push(`${target.title} (${target.id}): no matching JSX screen boundary was resolved.`);
  const linked = new Set(wireframes.map(({ targetId }) => targetId));
  const ready = wireframes.filter(({ elements }) => elements.length).length;
  console.error(`Source wireframes: ${ready}/${wireframes.length} with JSX · ${declaredRoutes} declared routes · ${roots.size} tabs · ${transitions.length} source transitions.`);
  if (result.reused) console.error(`Reused JSX and event code for ${result.reused} routes.`);
  const run = analysisRunSchema.parse({ schemaVersion: 1, projectPath: plan.projectPath, viewport: viewportSettingsSchema.parse(viewport),
    startUrl: pathToFileURL(plan.projectPath + "/").href, startedAt, finishedAt: new Date().toISOString(), screens: [], transitions: [],
    discovery: { structure, inventory, diagnostics, wireframes, targets: targets.map((target) => ({ ...target, status: "unattempted",
      reason: linked.has(target.id) ? undefined : "A corresponding JSX screen boundary could not be resolved." })) } });
  await mkdir(output, { recursive: true });
  const directory = await mkdtemp(join(output, "run-"));
  await writePlan(join(directory, "plan.json"), plan);
  if (cache) await writeCache(join(directory, "wireframe-cache.json"), [...result.expansions]);
  await writeFile(join(directory, "result.json"), JSON.stringify(run) + "\n");
  return directory;
}
