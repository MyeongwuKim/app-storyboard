import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { matchesCaptureScope } from "@app-storyboard/core/capture-session";
import { readRun, writeCache } from "./analysis-cache.js";
import type { SavedRun } from "./analysis-cache.js";

const pointer = (directory: string) => join(dirname(directory), "visual-latest-" + basename(directory) + ".json");

/** 같은 런타임 설정으로 선택된 원본에서만 이미지 보완 결과를 찾도록 두 실행 디렉터리를 연결한다. */
export async function rememberVisualResult(source: string, updated: string) {
  if (source === updated || resolve(dirname(source)) !== resolve(dirname(updated)) ||
      ![source, updated].every((directory) => /^run-[a-z0-9]+$/i.test(basename(directory)))) return;
  await writeCache(pointer(source), basename(updated));
}

/** 이미지 보완을 여러 번 실행한 경우에도 해당 원본의 후속 결과만 따라간다. 끊어진 연결은 마지막 정상 결과로 대체한다. */
export async function readVisualResult(saved: SavedRun | undefined) {
  if (!saved) return;
  const output = dirname(saved.directory);
  const seen = new Set<string>();
  const scope = await readFile(join(saved.directory, ".capture-scope"), "utf8").catch(() => undefined);
  if (!scope) return saved;
  let current = saved;
  while (!seen.has(current.directory)) {
    seen.add(current.directory);
    const name = await readFile(pointer(current.directory), "utf8").then((data) => JSON.parse(data) as unknown).catch(() => undefined);
    const next = await readRun(output, name);
    if (!next || !next.run.visualRefresh || next.plan.inventory.fingerprint !== saved.plan.inventory.fingerprint ||
        next.run.projectPath !== saved.run.projectPath || next.run.startUrl !== saved.run.startUrl ||
        next.run.session !== saved.run.session || JSON.stringify(next.run.viewport) !== JSON.stringify(saved.run.viewport) ||
        !await matchesCaptureScope(next.directory, scope)) break;
    current = next;
  }
  return current;
}
