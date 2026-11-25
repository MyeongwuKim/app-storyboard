import { createHash } from "node:crypto";

/** Vite 변환 이전 원본의 위치를 가리키는 DOM 속성 계약이다. */
export const sourceAttribute = "data-app-storyboard-source";

export function sourceFingerprint(text: string) {
  return createHash("sha256").update(text).digest("base64url").slice(0, 22);
}

export function encodeSourceId(file: string, offset: number, fingerprint: string) {
  return Buffer.from(JSON.stringify([file, offset, fingerprint])).toString("base64url");
}

export function decodeSourceId(id: string): [string, number, string] | undefined {
  if (id.length > 8192 || !/^[\w-]+$/.test(id)) return;
  try {
    const data: unknown = JSON.parse(Buffer.from(id, "base64url").toString());
    if (Array.isArray(data) && data.length === 3 && typeof data[0] === "string" &&
        Number.isSafeInteger(data[1]) && data[1] >= 0 && typeof data[2] === "string") {
      return [data[0], data[1], data[2]];
    }
  } catch { /* DOM에서 수집한 유효하지 않은 값은 미확인으로 표시한다. */ }
}
