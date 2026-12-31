import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// 읽을 보드는 사용자가 시작 시 지정한다. 요청 데이터로 파일을 선택할 수 없다.
export function runtimeFile(name: string) {
  const packaged = fileURLToPath(new URL("./direct/", import.meta.url));
  const base = existsSync(packaged) ? packaged : fileURLToPath(new URL("../../../experiments/ai-source-analysis/", import.meta.url));
  return pathToFileURL(join(base, name)).href;
}

export async function readBoard(cwd: string, name?: string) {
  if (!name?.endsWith(".json")) throw Error("Specify a saved storyboard .json file.");
  const file = resolve(cwd, name);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 128 * 1024 * 1024 || dirname(realpathSync(file)) !== realpathSync(dirname(file)))
    throw Error("Expected a regular board file up to 128 MiB.");
  const { validate } = await import(runtimeFile("runner/check.mjs"));
  return validate(JSON.parse(readFileSync(file, "utf8")));
}
