import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { acquireAuthentication, probeAuthentication } from "@app-storyboard/core/auth-browser";
import type { ProjectPlan } from "@app-storyboard/core/plan";
import { fingerprint } from "./inventory.js";
import type { resolveCaptureOptions } from "./config.js";

type Options = ReturnType<typeof resolveCaptureOptions>;
type Session = { origin: string; paths: string[]; revision: string };
type AuthOptions = { loginPath?: string; protectedPaths?: string[] };
type LoginOptions = Parameters<typeof acquireAuthentication>[1];
type RequestInfo = Parameters<LoginOptions["approve"]>[0];

/** 테스트 세션은 프로젝트와 앱의 ID, 계정 별칭별로 Git 작업 트리 밖에 저장한다. */
export function sessionStore(project: string, app: string, name: string) {
  if (!/^[a-z\d][a-z\d_-]{0,47}$/i.test(name)) throw new Error("Use a local account alias without an email address for --session.");
  const home = resolve(process.env.APP_STORYBOARD_SESSION_DIR ?? join(homedir(), ".local", "state", "app-storyboard", "sessions"));
  const within = relative(project, home);
  if (!isAbsolute(within) && within !== ".." && !within.startsWith(".." + sep))
    throw new Error("Store managed sessions outside the project and analysis directory.");
  const directory = join(home, fingerprint(JSON.stringify([project, app])), name);
  const path = join(directory, "session.json");
  return {
    path,
    async read(): Promise<Session | undefined> {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
      if (!file) return;
      try {
        const stats = await file.stat();
        if (!stats.isFile() || stats.mode & 0o077 || stats.size > 4_000_000) return;
        const { origin, paths, revision } = JSON.parse(await file.readFile("utf8"));
        const url = typeof origin === "string" && URL.parse(origin);
        if (!url || !["http:", "https:"].includes(url.protocol) || url.origin !== origin ||
            !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || typeof revision !== "string" ||
            !Array.isArray(paths) || !paths.length || paths.some((path) => typeof path !== "string" || !isLocalPath(path))) return;
        return { origin, paths, revision };
      } catch { return; } finally { await file.close(); }
    },
    async save(origin: string, paths: string[], state: object) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      for (const folder of [directory, dirname(directory), home]) {
        if (!(await lstat(folder)).isDirectory()) throw new Error("The session directory must be a real directory.");
        await chmod(folder, 0o700);
      }
      const revision = randomUUID();
      const temporary = join(directory, "." + revision);
      try {
        await writeFile(temporary, JSON.stringify({ ...state, origin, paths, revision }), { mode: 0o600, flag: "wx" });
        await rename(temporary, path);
      } finally { await rm(temporary, { force: true }); }
      return revision;
    },
    forget: () => rm(path, { force: true }),
  };
}

function isLocalPath(path: string) {
  return /^\/(?![\\/])[^#\\\s]*$/.test(path);
}

export function authOptions(value: unknown): AuthOptions {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Config auth must be an object.");
  const { loginPath, protectedPaths } = value as AuthOptions;
  if (loginPath !== undefined && (typeof loginPath !== "string" || !isLocalPath(loginPath)) ||
      protectedPaths !== undefined && (!Array.isArray(protectedPaths) || !protectedPaths.every((path) => typeof path === "string" && isLocalPath(path)))) {
    throw new Error("auth.loginPath and auth.protectedPaths must name paths on the local test server.");
  }
  return { loginPath, protectedPaths };
}

export function authenticationPaths(plan: ProjectPlan, options: Options, config: AuthOptions, known: string[] = []) {
  const eligible = plan.targets.filter(({ kind, path, id }) => kind === "route" && path && !/[:*]/.test(path.split("?", 1)[0]) &&
    !plan.structure?.screens[id]?.preview);
  const named = (path: string) => /(?:^|\/)(?:log[ -]?in|sign[ -]?in|authenticate)(?:\/|$)/i.test(path);
  return [...new Set([...known, ...config.protectedPaths ?? [], ...eligible.filter(({ requiresAuth }) => requiresAuth).map(({ path }) => path!),
    ...options.startUrls.map(({ pathname }) => pathname), ...eligible.filter(({ path }) => named(path!)).map(({ path }) => path!),
    ...eligible.filter(({ path }) => !named(path!)).map(({ path }) => path!)])].slice(0, 12);
}

export const interactiveAuth = () => Boolean(process.stdin.isTTY && process.stderr.isTTY && !process.env.CI);

async function question(prompt: string, secret = false) {
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const io = createInterface({ input: process.stdin, output: secret ? muted : process.stderr, terminal: true, historySize: 0 });
  const stop = new AbortController();
  io.on("SIGINT", () => stop.abort());
  if (secret) process.stderr.write(prompt + " (hidden) ");
  try {
    return await io.question(secret ? "" : prompt, { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(180_000)]) });
  } catch { return; }
  finally {
    io.close();
    if (secret) process.stderr.write("\n");
  }
}

function requestLabel({ method, address, operation }: RequestInfo) {
  const tidy = (value: string) => value.replace(/[\x00-\x1f\x7f]/g, "");
  return [method, tidy(address), operation && tidy(operation)].filter(Boolean).join(" ");
}

/** 직접 로그인 동안 동일한 터미널에서 인증 요청 승인과 완료 확인을 순서대로 받는다. */
function manualControls() {
  let active = false;
  let pending: { resolve: (allow: boolean) => void } | undefined;
  return {
    approve(request: RequestInfo) {
      if (!active || pending) return Promise.resolve(false);
      process.stderr.write("\nAllow this authentication request? " + requestLabel(request) + " [allow/deny]\n");
      return new Promise<boolean>((resolve) => { pending = { resolve }; });
    },
    async finish() {
      active = true;
      console.error("Sign in in Chromium using a test account. Enter done after sign-in, or cancel.");
      const io = createInterface({ input: process.stdin, output: process.stderr, terminal: true, historySize: 0 });
      const stop = new AbortController();
      io.on("SIGINT", () => stop.abort());
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(300_000)]);
      try {
        while (!signal.aborted) {
          const answer = (await io.question("", { signal })).trim().toLowerCase();
          if (answer === "cancel") return false;
          if (pending && (answer === "allow" || answer === "deny")) {
            pending.resolve(answer === "allow");
            pending = undefined;
          } else if (!pending && answer === "done") return true;
        }
      } catch { /* 취소 또는 입력 대기 종료 */ }
      finally { active = false; pending?.resolve(false); io.close(); }
      return false;
    },
  };
}

/** 소스 보호 경로와 게스트 브라우저에서 확인한 게이트로 로그인 대상을 고른다. */
export async function prepareAuthentication(options: Options, plan: ProjectPlan, config: AuthOptions,
  store: ReturnType<typeof sessionStore>, saved?: Session, extraPaths: string[] = []) {
  if (saved?.origin === options.server.origin) {
    const checks = await probeAuthentication(options, saved.paths, store.path).catch(() => []);
    if (checks.some(({ ready }) => ready) && !checks.some(({ authError, gated }) => authError || gated)) {
      console.error("Reused verified test session.");
      return { path: store.path, identity: saved.revision, protectedPaths: saved.paths };
    }
    console.error("The saved test session could not be verified. Sign in again or continue as guest.");
  }
  if (!interactiveAuth()) return;
  const paths = authenticationPaths(plan, options, config, extraPaths);
  const checks = await probeAuthentication(options, paths);
  const declared = new Set([...config.protectedPaths ?? [], ...plan.targets.flatMap(({ requiresAuth, kind, path }) =>
    requiresAuth && kind === "route" && path ? [path] : []), ...saved?.paths ?? [], ...extraPaths]);
  const blocked = checks.filter(({ path, gated, ready }) => gated || declared.has(path) && !ready);
  const protectedPaths = [...new Set(blocked.map(({ path }) => new URL(path, options.server).pathname))].slice(0, 6);
  if (!protectedPaths.length) return;
  const entry = config.loginPath ?? blocked.find(({ login }) => login)?.login ?? checks.find(({ path, login }) => path === login)?.login ?? protectedPaths[0];
  console.error("Protected screens found. Use a test account and a local test backend. The browser cannot protect a backend connected to production data.");
  let manual = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const choice = await question("1 Test ID/password  2 Open browser  3 Existing Playwright session  4 Continue as guest\nLogin method [1-4] ");
    if (!choice || choice === "4") break;
    if (choice === "3") {
      const filename = await question("Playwright session file ");
      if (!filename?.trim()) continue;
      const path = resolve(filename.trim());
      const verified = await probeAuthentication(options, protectedPaths, path).catch(() => []);
      if (verified.some(({ ready }) => ready)) {
        return { path, identity: undefined, protectedPaths };
      }
      console.error("The session did not open a protected screen on this origin.");
      continue;
    }
    if (choice !== "1" && choice !== "2") continue;
    manual = choice === "2";
    let state;
    if (manual) {
      const list = await question("Optional approved external HTTPS login origins, separated by spaces (Enter for local only) ");
      if (list === undefined) continue;
      const urls = list.trim().split(/\s+/).filter(Boolean).map((value) => URL.parse(value));
      if (!urls.every((url) => url?.protocol === "https:" && !url.username && !url.password && url.href === url.origin + "/")) {
        console.error("Enter exact HTTPS origins without paths or credentials.");
        continue;
      }
      state = await acquireAuthentication(options, { entry, protectedPaths, externalOrigins: urls.map((url) => url!.origin), ...manualControls() });
    } else {
      const identifier = await question("Test ID or email", true);
      const password = identifier && await question("Password", true);
      if (!identifier || !password) continue;
      state = await acquireAuthentication(options, { entry, protectedPaths, credentials: { identifier, password },
        approve: async (request) => /^y(?:es)?$/i.test(await question("Approve this one test login request " + requestLabel(request) + " [y/N] ") ?? "") });
    }
    if (state) {
      const identity = await store.save(options.server.origin, state.paths, state.state);
      console.error("Login verified. Saved local test session. Resuming analysis.");
      return { path: store.path, identity, protectedPaths };
    }
    console.error(manual ? "Login was cancelled or the protected screen could not be verified." :
      "Automatic login could not be verified. Try signing in directly in Chromium.");
  }
  return { protectedPaths };
}
