import { realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { indexSourceRelations } from "@app-storyboard/core/source-relations";

/** 저장된 화면 근거를 분석 파일과 다시 연결한다. 원본 디렉터리가 없으면 저장된 관계를 그대로 사용한다. */
export async function supplementScreenFlow(run: AnalysisRun) {
  const discovery = run.discovery;
  const structure = discovery?.structure;
  if (!discovery || !structure?.files) return run;
  try {
    const root = await realpath(run.projectPath);
    const candidates = Object.keys(structure.files).filter((file) => /\.[cm]?[jt]sx?$/i.test(file) &&
      file.split("/").every((segment) => segment && !segment.startsWith(".") && segment !== "node_modules"));
    const files = (await Promise.all(candidates.map(async (file) => {
      const source = await realpath(resolve(root, file)).catch(() => undefined);
      return source && relative(root, source).split(sep).join("/") === file ? file : undefined;
    }))).filter((file): file is string => file !== undefined);
    if (!files.length) return run;
    const index = indexSourceRelations(root, files, { codeFlow: true });
    const screens = { ...structure.screens };
    for (const target of discovery.targets) {
      const screen = screens[target.id];
      if (!screen || screen.duplicateOf) continue;
      const { relationIds } = index.trace(target);
      if (relationIds.length) screens[target.id] = { ...screen, relationIds: [...new Set([...relationIds, ...screen.relationIds])] };
    }
    const nodes = new Map([...structure.nodes.map((node) => [node.id, node] as const), ...index.nodes]);
    const relations = new Map([...structure.relations.map((relation) => [relation.id, relation] as const), ...index.relations]);
    return { ...run, discovery: { ...discovery, structure: { ...structure, screens, nodes: [...nodes.values()], relations: [...relations.values()] } } };
  } catch {
    return run;
  }
}
