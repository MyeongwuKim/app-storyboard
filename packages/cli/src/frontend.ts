import { glob, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { ProjectPlan } from "@app-storyboard/core/plan";

type Manifest = { name?: string; workspaces?: string[] | { packages?: string[] }; scripts?: Record<string, string>;
  dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
const frontendPackages = ["next", "react-scripts", "astro", "nuxt", "@sveltejs/kit", "@angular/core", "vite"];
const entries = ["index.html", "src/index.html", "app/page.tsx", "src/app/page.tsx", "pages/index.tsx", "src/pages/index.tsx"];

async function manifest(path: string): Promise<Manifest> {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return {}; }
}

async function workspacePatterns(root: string, workspace: Manifest["workspaces"]) {
  const pnpm = await readFile(join(root, "pnpm-workspace.yaml"), "utf8").catch(() => "");
  const section = pnpm.match(/^packages:[ 	]*([^\n]*)(?:\n((?:[ \t]+[^\n]*\n?)*))/m);
  const yaml = section?.[1].trim().startsWith("[") ? section[1].trim().slice(1, -1).split(",") :
    [...(section?.[2] ?? "").matchAll(/^\s*-\s*(.+)$/gm)].map(([, pattern]) => pattern);
  return [...(Array.isArray(workspace) ? workspace : workspace?.packages ?? []),
    ...yaml.map((pattern) => pattern.trim().replace(/\s+#.*$/, "").replace(/^['"]|['"]$/g, ""))];
}

/** 워크스페이스 선언에 포함된 패키지에서 웹 진입점과 프레임워크 실행 구성을 찾는다. */
export async function resolveFrontend(root: string, choice?: string) {
  const rootPackage = await manifest(join(root, "package.json"));
  const patterns = [...new Set(await workspacePatterns(root, rootPackage.workspaces))].filter((value) =>
    typeof value === "string" && value && !value.startsWith("/") && !value.split("/").includes(".."));
  const files = new Set(["package.json"]);
  const excludes = patterns.filter((value) => value.startsWith("!")).map((value) => value.slice(1) + "/package.json");
  for await (const file of glob(patterns.filter((value) => !value.startsWith("!")).map((value) => value + "/package.json"),
    { cwd: root, exclude: ["**/node_modules/**", "**/.git/**", ...excludes] })) files.add(file);
  // 백엔드와 웹이 워크스페이스 선언 없이 공존하는 저장소도 실제 React 진입점만 후보로 삼는다.
  if (!patterns.length && !rootPackage.dependencies?.react && !rootPackage.devDependencies?.react) {
    for await (const file of glob(["*/package.json", "*/*/package.json", "*/*/*/package.json"], {
      cwd: root, exclude: ["**/node_modules/**", "**/dist/**", "**/build/**", "**/vendor/**", "**/fixtures/**"],
    })) {
      const nested = await manifest(join(root, file));
      if (nested.dependencies?.react || nested.devDependencies?.react) files.add(file);
    }
  }
  const candidates = [];
  for (const file of files) {
    const folder = await realpath(resolve(root, dirname(file))).catch(() => undefined);
    if (!folder) continue;
    const path = relative(root, folder);
    if (path === ".." || path.startsWith("../")) continue;
    const pkg = file === "package.json" ? rootPackage : await manifest(join(root, file));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const scripts = Object.entries(pkg.scripts ?? {}).filter(([name]) => /^(?:dev|start|serve)(?:$|:)/.test(name));
    const framework = frontendPackages.find((name) => deps[name]);
    const entry = (await Promise.all(entries.map(async (name) => (await stat(join(folder, name)).catch(() => undefined))?.isFile() ? name : undefined))).find(Boolean);
    const directRunner = /^(?:(?:pnpm|npm|yarn)\s+exec\s+|npx\s+)?(vite|next|astro|nuxt|svelte-kit|ng|react-scripts)(?:$|\s)/;
    const script = scripts.find(([, value]) => directRunner.test(value.trim()));
    const runner = script?.[1].trim().match(directRunner)?.[1];
    if (entry || runner && (framework || deps.react || deps.vue || deps.svelte)) {
      candidates.push({ directory: folder, path: path || ".", name: pkg.name,
        framework: runner ?? framework, script: script?.[0] });
    }
  }
  if (choice) {
    const selected = candidates.find((item) => item.name === choice || item.directory === resolve(root, choice));
    if (!selected) throw new Error(`Unknown frontend ${choice}. Available: ${candidates.map(({ path, name }) => name ?? path).join(", ") || "none"}.`);
    return selected;
  }
  const direct = candidates.find(({ directory }) => directory === root);
  if (direct) return direct;
  if (candidates.length > 1) {
    const list = candidates.map(({ path, name, framework }) => `  ${name ?? path} (${path}${framework ? ", " + framework : ""})`).join("\n");
    throw new Error(`Multiple frontend apps were found. Choose one with --app <name|path> or --project <directory>.\n${list}`);
  }
  return candidates[0] ?? { directory: root, path: ".", name: rootPackage.name, framework: undefined, script: undefined };
}

/** 워크스페이스의 파일 근거는 유지하면서 선택한 앱에서 진입할 수 있는 화면과 재생만 남긴다. */
export function scopeFrontend(plan: ProjectPlan, appDirectory: string): ProjectPlan {
  const prefix = relative(plan.projectPath, appDirectory).replaceAll("\\", "/");
  if (!prefix) return plan;
  const members = new Set(plan.targets.filter(({ evidence }) => evidence.some(({ file }) => file.startsWith(prefix + "/"))).map(({ id }) => id));
  for (let added = true; added;) {
    added = false;
    for (const { id, parentId } of plan.targets) if (parentId && members.has(parentId) && !members.has(id)) {
      members.add(id);
      added = true;
    }
  }
  const targets = plan.targets.filter(({ id }) => members.has(id)).map((target) =>
    target.parentId && !members.has(target.parentId) ? { ...target, parentId: null } : target);
  const paths = new Set(targets.filter(({ kind, path }) => kind === "route" && path).map(({ path }) => path));
  const scenarioAllowed = (scenario: ProjectPlan["scenarios"][number]) => paths.has(scenario.startUrl) &&
    scenario.steps.every(({ targetId }) => members.has(targetId));
  const structure = plan.structure;
  const edges = structure?.transitions.filter(({ from, to }) => members.has(from) && members.has(to));
  const edgeIds = new Set(edges?.map(({ id }) => id));
  return { ...plan, targets, scenarios: plan.scenarios.filter(scenarioAllowed),
    fixtures: plan.fixtures.filter(({ targetId }) => members.has(targetId)),
    dataProfiles: plan.dataProfiles?.filter(({ targetId }) => members.has(targetId)).map((item) =>
      item.scenario && !scenarioAllowed(item.scenario) ? { ...item, scenario: null } : item),
    previews: plan.previews?.filter(({ targetId }) => members.has(targetId)),
    journeys: plan.journeys?.map((journey) => ({ ...journey, steps: journey.steps.filter(({ from, to }) => members.has(from) && members.has(to)) }))
      .filter(({ steps }) => steps.length),
    structure: structure && { ...structure,
      navigation: structure.navigation?.filter(({ evidence }) => evidence.file.startsWith(prefix + "/")),
      screens: Object.fromEntries(Object.entries(structure.screens).filter(([id]) => members.has(id)).map(([id, screen]) =>
        [id, screen.duplicateOf && !members.has(screen.duplicateOf) ? { ...screen, duplicateOf: undefined } : screen])),
      transitions: edges!.map((edge) => ({ ...edge, replay: edge.replay?.filter((replay) => scenarioAllowed(replay) &&
        (!replay.dataTargetId || members.has(replay.dataTargetId)) && replay.steps.every(({ transitionId }) => !transitionId || edgeIds.has(transitionId))) })),
      features: structure.features.map((feature) => ({ ...feature, targets: feature.targets.filter((id) => members.has(id)) })).filter(({ targets }) => targets.length),
      overview: structure.overview && { features: structure.overview.features.map((feature) => ({ ...feature,
        targets: feature.targets.filter((id) => members.has(id)) })).filter(({ targets }) => targets.length),
      milestones: structure.overview.milestones?.filter((id) => members.has(id)) },
      relationshipAnalysis: structure.relationshipAnalysis && { ...structure.relationshipAnalysis,
        reviewed: structure.relationshipAnalysis.reviewed.filter((id) => members.has(id)),
        pending: structure.relationshipAnalysis.pending.filter((id) => members.has(id)) },
    } };
}
