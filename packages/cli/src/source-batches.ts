import type { FileInventory, PlannedTarget } from "@app-storyboard/core/plan";
import type { InventorySource } from "./inventory.js";

type Evidence = PlannedTarget["evidence"][number];
type Review = NonNullable<FileInventory["reviewedParts"]>[number];
type SourceLine = { line: number; text: string };

export type SourcePart = { id: string; path: string; lines: SourceLine[]; bytes: number; review?: Review };
const partBytes = 55_000;
const batchBytes = 135_000;

/** 큰 소스도 입력 크기 안에서 나누고, 각 조각은 원본 파일과 줄 번호를 유지한다. */
export function splitSource({ file, content }: InventorySource): SourcePart[] {
  const parts: SourcePart[] = [];
  let lines: SourceLine[] = [];
  let bytes = 0;
  function save() {
    parts.push({ id: file.path, path: file.path, lines, bytes });
    lines = [];
    bytes = 0;
  }
  for (const [index, text] of content.split(/\r?\n/).entries()) {
    const chunks = text.length > 12_000 ? text.match(/[\s\S]{1,12000}/gu)! : [text];
    for (const chunk of chunks) {
      const size = Buffer.byteLength(chunk) + 10;
      if (lines.length && bytes + size > partBytes) save();
      lines.push({ line: index + 1, text: chunk });
      bytes += size;
    }
  }
  if (lines.length) save();
  if (parts.length > 1) parts.forEach((part, index) => { part.id = `${file.path}#part-${index + 1}`; });
  return parts;
}

/** 파일 수와 번호가 붙은 소스의 바이트 수를 함께 제한해 모델이 묶음 전체를 검토할 수 있게 한다. */
export function groupParts(parts: SourcePart[], maxFiles = 30): SourcePart[][] {
  const groups: SourcePart[][] = [];
  let group: SourcePart[] = [];
  let size = 0;
  for (const part of parts) {
    if (group.length && (group.length >= maxFiles || size + part.bytes > batchBytes)) {
      groups.push(group);
      group = [];
      size = 0;
    }
    group.push(part);
    size += part.bytes;
  }
  if (group.length) groups.push(group);
  return groups;
}

/** 인용문은 전달한 원문 안에서만 검사한다. 줄 번호를 잘못 보고했으면 유일한 위치로 보정한다. */
export function verifyEvidence(evidence: Evidence, lines: SourceLine[]) {
  if (evidence.line < 1 || !evidence.quote.trim() || evidence.quote.length > 500) return;
  const occurrences = new Set(lines.filter(({ text }) => text.includes(evidence.quote)).map(({ line }) => line));
  if (occurrences.has(evidence.line)) return evidence;
  if (occurrences.size === 1) return { ...evidence, line: [...occurrences][0] };
}
