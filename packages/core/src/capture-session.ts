import { readFile, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { stdin } from "node:process";
import { text } from "node:stream/consumers";
import type { BrowserContext, BrowserContextOptions } from "playwright";
import { localAuthUrl } from "./auth-connection.js";
import type { NetworkSettings, PrivacySettings, ReadinessSettings, Viewport } from "./result.js";

export type CaptureStorage = Exclude<BrowserContextOptions["storageState"], string | undefined> & {
  sessionStorage?: Record<string, Record<string, string>>;
};

let stdinState: Promise<string> | undefined;

/** 같은 저장소를 사용하더라도 역할이나 캡처 조건이 바뀌면 다시 수집한다. 이미지 승인 변경은 제외한다. */
export function captureScope(options: {
  projectPath: string; appDirectory: string; server: URL; viewport: Viewport;
  isolatedExploration?: boolean; network: NetworkSettings; privacy?: PrivacySettings; readiness: ReadinessSettings; sessionRole?: string;
}, storage?: CaptureStorage) {
  const { projectPath, appDirectory, server, viewport, privacy, readiness, network, sessionRole } = options;
  return createHash("sha256").update(JSON.stringify([projectPath, appDirectory, server.origin, viewport, storage,
    privacy, readiness, ...(options.isolatedExploration ? ["isolated-v1"] : []), { ...network, imageOrigins: undefined }, ...(storage && sessionRole ? [sessionRole] : [])])).digest("hex");
}

/** 세션 원문과 읽기 규칙을 결과 JSON에 포함하지 않고 로컬 재사용 확인용 지문만 남긴다. */
export function saveCaptureScope(directory: string, scope: string) {
  return writeFile(join(directory, ".capture-scope"), scope, { mode: 0o600, flag: "wx" });
}

/** 이전 형식의 결과는 뷰어로 열 수 있지만 세션과 데이터가 일치하는지 확인할 수 없으면 병합하지 않는다. */
export async function matchesCaptureScope(directory: string, scope: string) {
  return await readFile(join(directory, ".capture-scope"), "utf8").catch(() => undefined) === scope;
}

/** 프런트엔드와 승인된 로컬 인증 API의 쿠키 도메인을 구한다. */
export function sessionCookieHosts(origin: URL, apiOrigins: readonly string[] = []) {
  return new Set([origin.hostname, ...apiOrigins.flatMap((item) => localAuthUrl(item)?.hostname ?? [])]
    .map((host) => host.replace(/^\[|\]$/g, "")));
}

/** 프런트엔드 저장소와 승인된 로컬 인증 API의 쿠키를 파일 또는 표준 입력에서 복원한다. */
export async function loadCaptureStorage(path: string, origin: URL, apiOrigins?: readonly string[]): Promise<CaptureStorage> {
  let state: CaptureStorage;
  try {
    const input = JSON.parse(await (path === "-" ? (stdinState ??= text(stdin)) : readFile(path, "utf8")));
    if (!input || !Array.isArray(input.cookies) || !Array.isArray(input.origins)) throw new Error();
    const hosts = sessionCookieHosts(origin, apiOrigins);
    state = {
      cookies: input.cookies.filter((cookie: CaptureStorage["cookies"][number]) => hosts.has(cookie.domain.replace(/^\./, ""))),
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
