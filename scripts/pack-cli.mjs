import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { sourceEngineModules } from "../packages/cli/dist/analysis-cache.js";

const workspace = fileURLToPath(new URL("../", import.meta.url));
const destination = resolve(process.argv[2] ?? ".app-storyboard/package");
const stage = await mkdtemp(join(tmpdir(), "app-storyboard-pack-"));
async function manifest(directory) {
  return JSON.parse(await readFile(join(workspace, directory, "package.json"), "utf8"));
}

// 실험별 입력과 분석 결과를 제외하고 직접 분석과 보드 검수에 쓰는 파일만 배포한다.
async function copyDirectRuntime() {
  const source = join(workspace, "experiments/ai-source-analysis");
  const target = join(stage, "dist/direct");
  const files = [
    "runner/orchestrate.mjs", "runner/files.mjs", "runner/impact.mjs", "runner/safe.mjs", "runner/session.mjs", "runner/quality.mjs", "runner/check.mjs",
    "runner/visual.mjs", "runner/devices.mjs", "runner/design-sources.mjs", "runner/vectors.mjs", "runner/sheets.mjs",
    "renderer/data-flow.js", "renderer/data-flow.css", "renderer/simulator.js", "renderer/simulator.css", "renderer/compare.mjs", "renderer/delta.mjs", "renderer/compare.css", "renderer/compare.js", "renderer/frame.js",
    "renderer/questions.js", "renderer/assistant.js", "renderer/assistant.css", "renderer/workbench.js", "renderer/workbench.css", "renderer/interaction.js", "renderer/viewer.js", "renderer/render.mjs", "renderer/board.css",
    "renderer/explorer.js", "renderer/explorer.css", "renderer/layers.js", "renderer/layers.css",
    "renderer/graph.js", "renderer/labels.js", "renderer/camera.js",
    "schemas/storyboard.schema.json",
    "prompts/ANALYSIS.md", "prompts/VISUALIZATION.md", "prompts/OUTPUT.md", "prompts/VALIDATION.md",
  ];
  await Promise.all(files.map(file => cp(join(source, file), join(target, file))));
  await cp(join(source, "acceptance/qa/inspect.mjs"), join(target, "inspect.mjs"));
}

// 내부 워크스페이스 모듈과 뷰어 번들을 하나의 설치 가능한 패키지로 묶는다.
try {
  const [root, cli, core, plugin] = await Promise.all(["", "packages/cli", "packages/core", "packages/vite-plugin"].map(manifest));
  const alias = Object.fromEntries(Object.entries(core.exports).map(([name, file]) =>
    [`@app-storyboard/core/${name.slice(2)}`, join(workspace, "packages/core", file)]));
  alias["@app-storyboard/viewer/server"] = join(workspace, "packages/viewer/dist/server/serve.js");
  alias["@app-storyboard/vite-plugin"] = join(workspace, "packages/vite-plugin/dist/index.js");
  await build({ entryPoints: [join(workspace, "packages/cli/dist/cli.js")], outfile: join(stage, "dist/cli.js"),
    alias, bundle: true, packages: "external", platform: "node", format: "esm", target: "node22" });
  await Promise.all([
    copyDirectRuntime(),
    build({entryPoints:[join(workspace,"packages/cli/dist/direct-claude.js")],outfile:join(stage,"dist/direct-claude.js"),
      alias,bundle:true,packages:"external",platform:"node",format:"esm",target:"node22"}),
    writeFile(join(stage, "dist/source-engine.json"), JSON.stringify(await sourceEngineModules())),
    writeFile(join(stage, "dist/relationships-engine.json"), JSON.stringify(await sourceEngineModules("relationships"))),
    writeFile(join(stage, "dist/fixtures-engine.json"), JSON.stringify(await sourceEngineModules("fixtures"))),
    cp(join(workspace, "packages/cli/bin"), join(stage, "bin"), { recursive: true }),
    cp(join(workspace, "packages/viewer/dist/web"), join(stage, "web"), { recursive: true }),
    cp(join(workspace, "packages/cli/skills"), join(stage, "skills"), { recursive: true }),
    mkdir(destination, { recursive: true }),
  ]);
  const { "@app-storyboard/core": internalCore, ...pluginDependencies } = plugin.dependencies;
  const { ajv, ink, react } = cli.dependencies;
  await writeFile(join(stage, "package.json"), JSON.stringify({ name: cli.name, version: cli.version, type: cli.type,
    bin: cli.bin, engines: root.engines, files: ["bin", "dist", "web", "skills"],
    dependencies: { ...core.dependencies, ...pluginDependencies, postcss: cli.dependencies.postcss, "@dagrejs/dagre": cli.dependencies["@dagrejs/dagre"], ajv, ink, react, vite: cli.dependencies.vite, tailwindcss: cli.dependencies.tailwindcss } }, null, 2) + "\n");
  const npm = process.env.npm_execpath;
  const args = ["pack", stage, "--ignore-scripts", "--pack-destination", destination];
  execFileSync(npm ? process.execPath : "npm", npm ? [npm, ...args] : args, { stdio: "inherit" });
} finally {
  await rm(stage, { recursive: true, force: true });
}
