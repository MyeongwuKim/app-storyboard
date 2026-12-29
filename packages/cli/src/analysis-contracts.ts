import { indexDataContracts } from "@app-storyboard/core/data-contracts";
import type { InventorySource } from "./inventory.js";
import { fingerprint } from "./inventory.js";
import { analysisEngineIdentity } from "./analysis-cache.js";
import { countDataReuse } from "./progress.js";
import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { planSchema } from "@app-storyboard/core/plan";
import { z } from "zod";

const indexedContract = planSchema.shape.dataProfiles.unwrap().element.shape.contracts.element.extend({ typeText: z.string() });
const indexedContracts = z.array(indexedContract);

/** 분석 실행의 동일한 소스 스냅샷과 확인된 인라인 문서 집합에 대해 API 계약 인덱스를 재사용한다. */
export function createContractIndex(projectPath: string, sources: InventorySource[], disk?: { directory: string; full: boolean }) {
  const input = sources.map(({ file, content }) => ({ path: file.path, content }));
  const indexes = new Map<string, ReturnType<typeof indexDataContracts>>();
  return (documents: ReadonlySet<string> = new Set()) => {
    const key = JSON.stringify([...documents].sort());
    const saved = indexes.get(key);
    if (saved) { countDataReuse("apiContracts", saved.size); return saved; }
    const file = disk && join(disk.directory, fingerprint(key) + ".json");
    if (file && disk && !disk.full) {
      try {
        const loaded = indexedContracts.parse(JSON.parse(readFileSync(file, "utf8")));
        const restored = new Map(loaded.map((contract) => [contract.operation, contract]));
        indexes.set(key, restored);
        countDataReuse("apiContracts", restored.size);
        return restored;
      } catch { /* 입력 지문이나 스키마가 달라지면 인덱스를 다시 작성한다. */ }
    }
    const contracts = indexDataContracts(input, projectPath, documents);
    indexes.set(key, contracts);
    if (file && disk) {
      const temporary = file + "." + randomUUID() + ".tmp";
      try {
        mkdirSync(disk.directory, { recursive: true });
        writeFileSync(temporary, JSON.stringify([...contracts.values()]), { mode: 0o600 });
        renameSync(temporary, file);
      } catch { /* 디스크 캐시 실패는 분석 실행을 중단하지 않는다. */ }
      finally { rmSync(temporary, { force: true }); }
    }
    return contracts;
  };
}

export type ContractIndex = ReturnType<typeof createContractIndex>;

/** 소스·타입 지문과 인라인 문서 집합으로 인덱스를 보관해 브라우저 실행 옵션과 분리한다. */
export async function openContractIndex(projectPath: string, sources: InventorySource[], output: string, full = false) {
  const key = fingerprint(JSON.stringify([projectPath, await analysisEngineIdentity("fixtures"),
    sources.map(({ file, content }) => [file.path, file.hash ?? fingerprint(content)]).sort()]));
  return createContractIndex(projectPath, sources, { directory: join(output, "analysis-cache", "contracts-" + key), full });
}
