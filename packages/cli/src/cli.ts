import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { captureStoryboard } from "@app-storyboard/core/capture";
import { serveStoryboard } from "@app-storyboard/viewer/server";
import { resolveCaptureOptions } from "./config.js";

const help = [
  "App Storyboard Explorer",
  "",
  "app-storyboard analyze --server-url <url> [--project <directory>] [--start-url <path> ...] [--output <directory>] [--config <file>]",
  "app-storyboard view --result <directory>",
  "",
  "analyze prints the saved run directory. view serves that directory on a local URL.",
  "Use repeated --start-url flags or a startUrls array in app-storyboard.config.json.",
].join("\n");

/** 분석과 저장 결과 열기를 독립 명령으로 실행한다. */
async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || args.includes("--help")) {
    console.log(help);
    return;
  }

  const cwd = process.cwd();
  if (command === "analyze") {
    const { values } = parseArgs({
      args,
      options: {
        config: { type: "string" },
        project: { type: "string" },
        "server-url": { type: "string" },
        "start-url": { type: "string", multiple: true },
        output: { type: "string" },
      },
    });
    const options = await resolveCaptureOptions(values, cwd);
    const result = await captureStoryboard(options);
    for (const failure of result.failures) console.error(failure.message);
    console.log(result.directory);
    return;
  }

  if (command !== "view") throw new Error(`Unknown command: ${command}. Run app-storyboard --help.`);
  const { values } = parseArgs({ args, options: { result: { type: "string" } } });
  if (!values.result) throw new Error("Set --result to the directory printed by analyze.");
  const viewer = await serveStoryboard(resolve(cwd, values.result));
  console.log(viewer.url);
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
