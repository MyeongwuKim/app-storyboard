import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { stdin } from "node:process";
import { text } from "node:stream/consumers";
import type { BrowserContext, BrowserContextOptions } from "playwright";

export type CaptureStorage = Exclude<BrowserContextOptions["storageState"], string | undefined> & {
  sessionStorage?: Record<string, Record<string, string>>;
};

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
      sessionStorage: sessionForOrigin(input.sessionStorage, origin),
    };
  } catch {
    throw new Error("Could not read valid Playwright test storage state.");
  }
  if (!state.cookies.length && !state.origins.length && !state.sessionStorage) {
    throw new Error("The Playwright storage-state file has no state for the target server. Use the origin where you signed in.");
  }
  return state;
}

export function sessionForOrigin(value: unknown, origin: URL): CaptureStorage["sessionStorage"] {
  if (!value || typeof value !== "object" || !Object.hasOwn(value, origin.origin)) return;
  const entries = (value as Record<string, unknown>)[origin.origin];
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) return;
  const items = Object.entries(entries);
  if (items.length && items.length <= 256 && items.every(([, item]) => typeof item === "string")) {
    return { [origin.origin]: Object.fromEntries(items) };
  }
}

/** 진입 컨텍스트의 첫 로컬 문서에만 세션 값을 복원한다. 이후 앱의 저장소 변경은 유지한다. */
export async function restoreSessionStorage(context: BrowserContext, state?: CaptureStorage) {
  if (!state?.sessionStorage) return;
  await context.addInitScript(({ origins, marker }) => {
    const values = Object.hasOwn(origins, location.origin) && origins[location.origin];
    if (!values || window.top !== window || sessionStorage.getItem(marker)) return;
    for (const [key, value] of Object.entries(values)) if (sessionStorage.getItem(key) === null) sessionStorage.setItem(key, value);
    sessionStorage.setItem(marker, "1");
  }, { origins: state.sessionStorage, marker: "_storyboard_session_" + randomUUID() });
}
