import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { analysisRunSchema, viewportSettingsSchema } from "@app-storyboard/core/result";
import type { ProjectPlan } from "@app-storyboard/core/plan";
import { compileWireframes } from "@app-storyboard/core/wireframes";
import { compileStructure } from "./application-structure.js";
import { writePlan } from "./plan-execution.js";

/** 원본 JSX와 구조화된 분석 결과를 로컬 뷰어가 읽는 실행 manifest로 저장한다. */
export async function writeWireframeRun(plan: ProjectPlan, output: string, viewport: unknown) {
  const startedAt = new Date().toISOString();
  const result = compileWireframes(plan);
  const { targets, wireframes, aliases, transitions, unresolvedTargets, roots, declaredRoutes } = result;
  const structure = compileStructure({ ...plan, targets });
  structure.relationshipAnalysis = plan.structure?.relationshipAnalysis;
  for (const [alias, destination] of aliases) structure.screens[alias].duplicateOf = destination;
  structure.transitions = [...structure.transitions.filter(({ role }) => role === "hierarchy"), ...transitions];
  if (roots.size) structure.overview = { features: [...roots].map(([id, name]) => ({ name, targets: [id] })) };
  const inventory = { analyzed: 0, unanalyzed: 0, excluded: 0 };
  for (const { status } of plan.inventory.files) inventory[status]++;
  const diagnostics = [...plan.diagnostics];
  if (!wireframes.length) diagnostics.push("A supported React Router declaration with JSX could not be resolved.");
  for (const target of unresolvedTargets) diagnostics.push(`${target.title} (${target.id}): no matching JSX screen boundary was resolved.`);
  const linked = new Set(wireframes.map(({ targetId }) => targetId));
  const ready = wireframes.filter(({ elements }) => elements.length).length;
  console.error(`Source wireframes: ${ready}/${wireframes.length} with JSX · ${declaredRoutes} declared routes · ${roots.size} tabs · ${transitions.length} source transitions.`);
  const run = analysisRunSchema.parse({ schemaVersion: 1, projectPath: plan.projectPath, viewport: viewportSettingsSchema.parse(viewport),
    startUrl: pathToFileURL(plan.projectPath + "/").href, startedAt, finishedAt: new Date().toISOString(), screens: [], transitions: [],
    discovery: { structure, inventory, diagnostics, wireframes, targets: targets.map((target) => ({ ...target, status: "unattempted",
      reason: linked.has(target.id) ? undefined : "A corresponding JSX screen boundary could not be resolved." })) } });
  await mkdir(output, { recursive: true });
  const directory = await mkdtemp(join(output, "run-"));
  await writePlan(join(directory, "plan.json"), plan);
  await writeFile(join(directory, "result.json"), JSON.stringify(run) + "\n");
  return directory;
}
