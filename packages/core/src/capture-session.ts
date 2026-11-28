import { readFile } from "node:fs/promises";
import { stdin } from "node:process";
import { text } from "node:stream/consumers";
import type { BrowserContextOptions } from "playwright";

export type CaptureStorage = Exclude<BrowserContextOptions["storageState"], string | undefined>;

let stdinState: Promise<string> | undefined;

/** 파일 또는 표준 입력에서 테스트 세션을 읽어 대상 서버의 저장소만 복원한다. 상태 원문은 결과에 기록하지 않는다. */
export async function loadCaptureStorage(path: string, origin: URL): Promise<CaptureStorage> {
  let state: CaptureStorage;
  try {
    const input = JSON.parse(await (path === "-" ? (stdinState ??= text(stdin)) : readFile(path, "utf8")));
    if (!input || !Array.isArray(input.cookies) || !Array.isArray(input.origins)) throw new Error();
    state = {
      cookies: input.cookies.filter((cookie: CaptureStorage["cookies"][number]) =>
        cookie.domain.replace(/^\./, "") === origin.hostname.replace(/^\[|\]$/g, "")),
      origins: input.origins.filter((item: CaptureStorage["origins"][number]) => item.origin === origin.origin),
    };
  } catch {
    throw new Error("Could not read valid Playwright test storage state.");
  }
  if (!state.cookies.length && !state.origins.length) {
    throw new Error("The Playwright storage-state file has no state for the target server. Use the origin where you signed in.");
  }
  return state;
}
