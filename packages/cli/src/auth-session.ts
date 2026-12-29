import { localEntryPath } from "@app-storyboard/core/router-location";
import { analysisLog, authenticationTerminal, withAnalysisPrompt } from "./progress.js";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import type { Key } from "node:readline";
import { Writable } from "node:stream";
import { acquireAuthentication, checkAuthConnection, localAuthUrl, probeAuthentication } from "@app-storyboard/core/auth-browser";
import type { AuthConnection, AuthEndpoint } from "@app-storyboard/core/auth-browser";
import type { ProjectPlan } from "@app-storyboard/core/plan";
import type { NetworkSettings } from "@app-storyboard/core/result";
import { fingerprint } from "./inventory.js";
import type { InventorySource } from "./inventory.js";
import type { resolveCaptureOptions } from "./config.js";
import { apiStartHints, authenticationEndpoints, sessionReadNetwork } from "./auth-environment.js";
import type { ApprovedAuthApi } from "./auth-environment.js";
import { approvalAnswer } from "./auth-interaction.js";
import type { AuthPrompt } from "./auth-interaction.js";

type Options = ReturnType<typeof resolveCaptureOptions>;
type Session = { origin: string; paths: string[]; revision: string; apis?: ApprovedAuthApi[] };
type AuthOptions = { loginPath?: string; protectedPaths?: string[]; apiUrls?: string[] };
type AuthEnvironment = { connection: AuthConnection; env: Record<string, unknown>; sources: () => Promise<InventorySource[]> };
type LoginOptions = Parameters<typeof acquireAuthentication>[1];
type RequestInfo = Parameters<LoginOptions["approve"]>[0];
type LoginMethod = "1" | "2" | "3";
type AuthenticationSelection = { path?: string; identity?: string; protectedPaths: string[]; network?: NetworkSettings; apiOrigins?: string[] };
const backToMenu = Symbol("Back to login methods");
const methods = [
  { value: "1", label: "Test ID and password", description: "Enter test credentials securely in the terminal." },
  { value: "2", label: "Open Chromium", description: "Use the app’s login screen or a multi-step sign-in." },
  { value: "3", label: "Use a Playwright session", description: "Verify an existing local storage-state file." },
  { value: "4", label: "Continue as guest", description: "Analyze screens that are available without signing in." },
  { value: "5", label: "Cancel analysis", description: "Keep the analysis checkpoint for the next run." },
];
const recovery = [
  { value: "1", label: "Retry", description: "Check the connection and try again." },
  { value: "2", label: "Change login method", description: "Return to the available sign-in methods." },
  { value: "3", label: "Continue as guest" },
  { value: "4", label: "Cancel analysis" },
];

/** 외부 세션 파일에 저장된 프런트엔드 출처를 포트와 대조해 관리 Vite 주소를 고른다. */
export async function storageFrontendOrigin(path: string, port: number) {
  if (path !== "-") {
    try {
      const state = JSON.parse(await readFile(path, "utf8"));
      const values = [state.origin, ...Array.isArray(state.origins) ? state.origins.map((item: { origin?: string }) => item?.origin) : [],
        ...Object.keys(state.sessionStorage ?? {})];
      const matching = [...new Set(values.flatMap((value) => {
        const url = typeof value === "string" ? localAuthUrl(value) : undefined;
        return url && Number(url.port || (url.protocol === "https:" ? 443 : 80)) === port ? [url.origin] : [];
      }))];
      if (matching.length === 1) return matching[0];
    } catch { /* 세션의 형식 오류는 복원할 때 기존 동작대로 알린다. */ }
  }
  return `http://127.0.0.1:${port}`;
}

/** 테스트 세션과 캡처 서명 키를 프로젝트와 앱의 ID별로 Git 작업 트리 밖에 저장한다. */
export function sessionProjectDirectory(project: string, app: string) {
  const home = resolve(process.env.APP_STORYBOARD_SESSION_DIR ?? join(homedir(), ".local", "state", "app-storyboard", "sessions"));
  const within = relative(project, home);
  if (!isAbsolute(within) && within !== ".." && !within.startsWith(".." + sep))
    throw new Error("Store managed sessions outside the project and analysis directory.");
  return join(home, fingerprint(JSON.stringify([project, app])));
}

export function sessionStore(project: string, app: string, name: string) {
  if (!/^[a-z\d][a-z\d_-]{0,47}$/i.test(name)) throw new Error("Use a local account alias without an email address for --session.");
  const projectDirectory = sessionProjectDirectory(project, app);
  const home = dirname(projectDirectory);
  const directory = join(projectDirectory, name);
  const path = join(directory, "session.json");
  return {
    path,
    async read(): Promise<Session | undefined> {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
      if (!file) return;
      try {
        const stats = await file.stat();
        if (!stats.isFile() || stats.mode & 0o077 || stats.size > 4_000_000) return;
        const { origin, paths, revision, apis } = JSON.parse(await file.readFile("utf8"));
        const url = typeof origin === "string" && URL.parse(origin);
        if (!url || !["http:", "https:"].includes(url.protocol) || url.origin !== origin ||
            !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || typeof revision !== "string" ||
            !Array.isArray(paths) || !paths.length || paths.some((path) => typeof path !== "string" || !isLocalPath(path))) return;
        const approved = Array.isArray(apis) ? apis.filter((item): item is ApprovedAuthApi => item && typeof item.url === "string" &&
          localAuthUrl(item.url)?.href === item.url && typeof item.graphql === "boolean").slice(0, 8) : undefined;
        return { origin, paths, revision, apis: approved };
      } catch { return; } finally { await file.close(); }
    },
    async save(origin: string, paths: string[], state: object, apis: ApprovedAuthApi[]) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      for (const folder of [directory, dirname(directory), home]) {
        if (!(await lstat(folder)).isDirectory()) throw new Error("The session directory must be a real directory.");
        await chmod(folder, 0o700);
      }
      const revision = randomUUID();
      const temporary = join(directory, "." + revision);
      try {
        await writeFile(temporary, JSON.stringify({ ...state, origin, paths, revision, apis }), { mode: 0o600, flag: "wx" });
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
  const { loginPath, protectedPaths, apiUrls } = value as AuthOptions;
  if (loginPath !== undefined && (typeof loginPath !== "string" || !isLocalPath(loginPath)) ||
      protectedPaths !== undefined && (!Array.isArray(protectedPaths) || !protectedPaths.every((path) => typeof path === "string" && isLocalPath(path)))) {
    throw new Error("auth.loginPath and auth.protectedPaths must name paths on the local test server.");
  }
  if (apiUrls !== undefined && (!Array.isArray(apiUrls) || apiUrls.length > 8 || !apiUrls.every((url) =>
    typeof url === "string" && (isLocalPath(url) || localAuthUrl(url))))) throw new Error("Config auth.apiUrls must name exact loopback HTTP(S) URLs or local paths.");
  return { loginPath, protectedPaths, apiUrls };
}

export function authenticationPaths(plan: ProjectPlan, options: Options, config: AuthOptions, known: string[] = []) {
  const eligible = plan.targets.filter(({ kind, path, id }) => kind === "route" && path && !/[:*]/.test(path.split("?", 1)[0]) &&
    !plan.structure?.screens[id]?.preview);
  const named = (path: string) => /(?:^|\/)(?:log[ -]?in|sign[ -]?in|authenticate)(?:\/|$)/i.test(path);
  return [...new Set([...known, ...config.protectedPaths ?? [], ...eligible.filter(({ requiresAuth }) => requiresAuth).map(({ path }) => path!),
    ...options.startUrls.map(url => localEntryPath(url, false)), ...eligible.filter(({ path }) => named(path!)).map(({ path }) => path!),
    ...eligible.filter(({ path }) => !named(path!)).map(({ path }) => path!)])].slice(0, 12);
}

export const interactiveAuth = () => Boolean(process.stdin.isTTY && process.stderr.isTTY && !process.env.CI);

/** 인증 대기 중 터미널 입력이 끝난 이유와 CLI 종료 코드를 전달한다. */
export class AuthenticationPromptError extends Error {
  constructor(message: string, readonly exitCode = 1) { super(message); }
}

function cancelAuthentication(stop: AbortController) {
  stop.abort(new AuthenticationPromptError("Authentication cancelled.", 130));
}

/** Ctrl+C는 인증을 종료하고, back이 주어진 질문에서 Esc나 Back은 현재 로그인 방법만 닫는다. */
async function question(prompt: string, stop: AbortController, { secret = false, back, view, until }: {
  secret?: boolean; back?: AbortController; view?: AuthPrompt; until?: AbortSignal;
} = {}): Promise<string> {
  const signal = AbortSignal.any([stop.signal, ...back ? [back.signal] : [], ...until ? [until] : []]);
  function accept(answer: string | null) {
    const command = (secret ? answer : answer?.trim())?.toLowerCase();
    if (back && (answer === null || command === "back" || !secret && command === "cancel")) back.abort(backToMenu);
    else if (!back && command === "cancel") cancelAuthentication(stop);
    signal.throwIfAborted();
    return secret && answer && /^\\+back$/i.test(answer) ? answer.slice(1) : answer ?? "";
  }
  const terminal = authenticationTerminal();
  if (terminal && view) return accept(await terminal.ask(view, signal));
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const input = process.stdin;
  const onKey = (_value: string | undefined, key?: Key) => {
    if (key?.name === "escape" && key.sequence === "\x1b") back?.abort(backToMenu);
  };
  while (true) {
    signal.throwIfAborted();
    if (!input.readable) {
      stop.abort(new AuthenticationPromptError("Terminal input closed during authentication."));
      signal.throwIfAborted();
    }
    const io = createInterface({ input, output: secret ? muted : process.stderr, terminal: true, historySize: 0, signal });
    if (back) input.on("keypress", onKey);
    try {
      const answer = await new Promise<string | undefined>((resolve) => {
        io.once("close", () => resolve(undefined));
        io.on("SIGINT", () => cancelAuthentication(stop));
        if (secret) process.stderr.write(prompt + " (hidden) ");
        io.question(secret ? "" : prompt, resolve);
      });
      signal.throwIfAborted();
      if (answer !== undefined) return accept(answer);
    } finally {
      if (back) input.removeListener("keypress", onKey);
      io.close();
      if (secret) process.stderr.write("\n");
    }
  }
}

function requestLabel({ method, address, operation }: Pick<RequestInfo, "method" | "address" | "operation">) {
  const tidy = (value: string) => value.replace(/[\x00-\x1f\x7f]/g, "");
  return [method, tidy(address), operation && tidy(operation)].filter(Boolean).join(" ");
}

function approvalPrompt(request: RequestInfo) {
  return `Allow this authentication request? ${requestLabel(request)} [y/N] `;
}

function approvalView({ method, address, operation }: RequestInfo, browser = false): AuthPrompt {
  return { kind: "approval", method, address, operation, browser };
}

async function confirmRequest(request: RequestInfo, stop: AbortController, back: AbortController) {
  const prompt = approvalPrompt(request);
  while (true) {
    const approved = approvalAnswer(await question(prompt, stop, { back, view: approvalView(request) }));
    if (approved !== undefined) return approved;
  }
}

/** 직접 로그인 동안 동일한 터미널에서 인증 요청 승인과 완료 확인을 순서대로 받는다. */
function manualControls(stop: AbortController, back: AbortController) {
  const terminal = authenticationTerminal();
  const browserView = { kind: "browser" } as const;
  let active = false;
  let pending: { prompt: string; view: AuthPrompt; resolve: (allow: boolean) => void } | undefined;
  return {
    onBrowserClose() {
      if (stop.signal.aborted || back.signal.aborted) return;
      if (terminal) terminal.notice("Login browser closed. Returning to login methods.", "info");
      else console.error("Login browser closed. Returning to login methods.");
      back.abort(backToMenu);
    },
    approve(request: RequestInfo) {
      if (!active || pending) return Promise.resolve(false);
      const prompt = approvalPrompt(request);
      const view = approvalView(request, true);
      if (terminal) terminal.replace(view);
      else process.stderr.write("\n" + prompt);
      return new Promise<boolean>((resolve) => { pending = { prompt, view, resolve }; });
    },
    async finish(until?: AbortSignal) {
      active = true;
      if (terminal) terminal.step("user");
      else console.error("Sign in in Chromium using a test account. Enter done to verify, retry for login options, or back to change methods.");
      try {
        while (true) {
          const answer = (await question("", stop, { back, until, view: pending?.view ?? browserView })).trim().toLowerCase();
          if (answer === "retry") return false;
          if (pending) {
            const approved = approvalAnswer(answer);
            if (approved !== undefined) { pending.resolve(approved); pending = undefined; }
            else if (!terminal) process.stderr.write("\n" + pending.prompt);
          } else if (answer === "done") return true;
        }
      } finally { active = false; pending?.resolve(false); }
    },
  };
}

/** 같은 시도에서 반복된 네트워크 실패를 한 번만 출력한다. */
function loginNetworkReporter(notice: (text: string) => void): NonNullable<LoginOptions["onNetworkIssue"]> {
  const terminal = authenticationTerminal();
  const seen = new Set<string>();
  return (issue) => {
    const label = requestLabel(issue);
    const key = `${issue.reason} ${label}`;
    if (seen.has(key)) return;
    seen.add(key);
    switch (issue.reason) {
      case "origin-blocked":
        notice(`Login request blocked by the CLI origin policy. ${label} ${issue.details ?? ""}`);
        break;
      case "cors":
        notice(`Login request blocked by CORS. ${label} ${issue.details ?? ""}`);
        break;
      case "connection-failed":
      case "timeout":
        notice(`${issue.reason === "timeout" ? "The test API request timed out." : "Cannot connect to the test API."} ${label}`);
        if (!terminal) console.error("Check the local test API server. Once it is ready, submit again in Chromium or select Retry.");
        break;
      case "request-failed":
        notice(`The login request could not be sent. ${label}`);
        break;
    }
  };
}

/** 소스 보호 경로와 게스트 브라우저에서 확인한 게이트로 로그인 대상을 고른다. */
export async function prepareAuthentication(options: Options, plan: ProjectPlan, config: AuthOptions,
  store: ReturnType<typeof sessionStore>, environment: AuthEnvironment, saved?: Session,
  extraPaths: string[] = []): Promise<AuthenticationSelection | undefined> {
  const { connection } = environment;
  const apiOrigins = (apis: ApprovedAuthApi[]) => [...new Set(apis.map(({ url }) => new URL(url).origin))];
  if (saved?.origin === options.server.origin) {
    const apis = saved.apis ?? [];
    const network = apis.length ? sessionReadNetwork(options, apis, await environment.sources(), connection) : options.network;
    const origins = apiOrigins(apis);
    const checks = await probeAuthentication({ ...options, network, apiOrigins: origins }, saved.paths, store.path).catch(() => []);
    if (checks.some(({ ready }) => ready) && !checks.some(({ authError, gated }) => authError || gated)) {
      analysisLog("Reused verified test session.");
      return { path: store.path, identity: saved.revision, protectedPaths: saved.paths, network, apiOrigins: origins };
    }
    analysisLog("The saved test session could not be verified. Sign in again or continue as guest.", true);
  }
  if (!interactiveAuth()) return;
  const paths = authenticationPaths(plan, options, config, extraPaths);
  const checks = await probeAuthentication(options, paths);
  const declared = new Set([...config.protectedPaths ?? [], ...plan.targets.flatMap(({ requiresAuth, kind, path }) =>
    requiresAuth && kind === "route" && path ? [path] : []), ...saved?.paths ?? [], ...extraPaths]);
  const blocked = checks.filter(({ path, gated, ready }) => gated || declared.has(path) && !ready);
  const protectedPaths = [...new Set(blocked.map(({ path }) => localEntryPath(new URL(path, options.server), false)))].slice(0, 6);
  if (!protectedPaths.length) return;
  const entry = config.loginPath ?? blocked.find(({ login }) => login)?.login ?? checks.find(({ path, login }) => path === login)?.login ?? protectedPaths[0];
  return withAnalysisPrompt(async () => {
    const terminal = authenticationTerminal();
    const stop = new AbortController();
    const interrupt = () => cancelAuthentication(stop);
    let endpoints: AuthEndpoint[] = [];
    const runInspection = async () => authenticationEndpoints(options, entry, connection, await environment.sources(), environment.env, config.apiUrls ?? []);
    const tell = (text: string, tone: "info" | "error" | "success" = "info") => {
      if (terminal) terminal.notice(text, tone);
      else console.error(text);
    };

    async function waitForApi() {
      terminal?.step("connection");
      endpoints = await runInspection();
      stop.signal.throwIfAborted();
      while (endpoints.length) {
        const results = await Promise.all(endpoints.map((endpoint) => checkAuthConnection(options.server, endpoint, connection, stop.signal)));
        stop.signal.throwIfAborted();
        for (const { url, target, origin, state, details } of terminal ? results.filter(({ state }) => state !== "ready").slice(0, 1) : results) {
          const address = target === url ? url : `${url} via ${target}`;
          if (state === "ready") tell(`Test API reachable at ${address} from ${origin}. Login requests require approval.`);
          else {
            let hint = "";
            if (terminal && state === "unreachable") {
              const [command] = apiStartHints(await environment.sources());
              hint = `\n${command ?? "Start the local test API."} Then select Retry.`;
            } else if (terminal && state === "cors") {
              hint = "\nUse the project’s dev origin or proxy, or allow the reported preflight on the test API.";
            }
            tell(`${state === "cors" ? "CORS check failed" : state === "blocked" ? "Blocked by the CLI policy" : "Test API unavailable"} for ${address} from ${origin}. ${details ?? ""}${hint}`, "error");
          }
        }
        if (results.every(({ state }) => state === "ready")) return;
        if (!terminal && results.some(({ state }) => state === "unreachable")) {
          console.error("Start the local test API, then retry this connection check.");
          for (const hint of apiStartHints(await environment.sources())) console.error(hint);
        }
        if (!terminal && results.some(({ state }) => state === "cors")) {
          console.error(`Use the project's development frontend origin or local proxy. Configure the test API to allow ${options.server.origin} and the reported preflight method and headers.`);
        }
        const action = (await question("API connection [r to retry, Enter for login methods] ", stop,
          { view: { kind: "menu", title: "API connection failed", choices: recovery, escape: "2" } })).trim().toLowerCase();
        if (terminal && action === "3") return "guest";
        if (terminal && action === "4") interrupt();
        if (terminal && action === "2") return "method";
        if (terminal && action === "1") continue;
        if (action !== "r" && action !== "retry") return;
      }
    }

    async function signIn(method: LoginMethod, back: AbortController) {
      terminal?.step("user");
      terminal?.notice("", "info");
      if (method === "3") {
        const filename = (await question("Playwright session file ", stop,
          { back, view: { kind: "input", title: "Playwright session file" } })).trim();
        if (!filename) return;
        const path = resolve(filename);
        terminal?.step("verify");
        const verified = await probeAuthentication(options, protectedPaths, path).catch(() => []);
        stop.signal.throwIfAborted();
        if (verified.some(({ ready }) => ready)) {
          terminal?.step("resume");
          return { path, identity: undefined, protectedPaths };
        }
        tell("The session did not open a protected screen on this origin.", "error");
        return;
      }
      const apis: ApprovedAuthApi[] = [];
      const sources = await environment.sources();
      let network: NetworkSettings | undefined;
      let networkFailure = false;
      const onNetworkIssue = loginNetworkReporter((message) => { networkFailure = true; tell(message, "error"); });
      const verificationNetwork = () => network ??= sessionReadNetwork(options, apis, sources, connection);
      const login = { entry, protectedPaths, connection, endpoints, verificationNetwork, verificationOrigins: () => apiOrigins(apis),
        onNetworkIssue, onProgress: terminal?.step };
      const approve = (ask: LoginOptions["approve"]): LoginOptions["approve"] => async (request) => {
        const address = localAuthUrl(request.address);
        const split = address && (address.origin !== options.server.origin || connection.proxy?.(address) !== undefined);
        if (split && request.operation) tell("After login, source-verified queries may use this API for read-only capture.");
        const allowed = await ask(request);
        if (allowed && split && !apis.some(({ url }) => url === address.href)) {
          apis.push({ url: address.href, graphql: Boolean(request.operation) });
          network = undefined;
        }
        return allowed;
      };
      let state;
      if (method === "2") {
        const list = await question("Optional approved external HTTPS login origins, separated by spaces (Enter for local only) ", stop,
          { back, view: { kind: "input", title: "Approved external HTTPS origins", hint: "Separate origins with spaces. Enter for local only." } });
        const urls = list.trim().split(/\s+/).filter(Boolean).map((value) => URL.parse(value));
        if (!urls.every((url) => url?.protocol === "https:" && !url.username && !url.password && url.href === url.origin + "/")) {
          tell("Enter exact HTTPS origins without paths or credentials.", "error");
          return;
        }
        const controls = manualControls(stop, back);
        terminal?.step("opening");
        state = await acquireAuthentication(options, { ...login, externalOrigins: urls.map((url) => url!.origin), ...controls,
          autoConfirm: Boolean(terminal), approve: approve(controls.approve) });
      } else {
        if (!terminal) console.error("Press Esc or enter Back to return to login methods. Enter \\back for a literal Back credential.");
        const hint = "Enter \\back for a literal Back credential.";
        const identifier = await question("Test ID or email", stop, { secret: true, back, view: { kind: "input", title: "Test ID or email", secret: true, hint } });
        const password = identifier && await question("Password", stop, { secret: true, back, view: { kind: "input", title: "Password", secret: true, hint } });
        if (!identifier || !password) { terminal?.notice("Enter both the test ID and password.", "error"); return; }
        terminal?.step("prepare");
        state = await acquireAuthentication(options, { ...login, credentials: { identifier, password },
          approve: approve((request) => confirmRequest(request, stop, back)) });
      }
      // 로그인 브라우저가 결과 없이 끝나도 메뉴 복귀와 분석 종료 신호는 호출자에게 전달한다.
      stop.signal.throwIfAborted();
      back.signal.throwIfAborted();
      if (!state) {
        if (!networkFailure) terminal?.notice("A protected screen could not be verified with this sign-in.", "error");
        return;
      }
      terminal?.step("save");
      const identity = await store.save(options.server.origin, state.paths, state.state, apis).catch(() => undefined);
      stop.signal.throwIfAborted();
      if (!identity) {
        tell("The verified login could not be saved to the local session directory.", "error");
        return;
      }
      if (terminal) terminal.step("resume");
      else console.error("Login verified. Saved local test session. Resuming analysis.");
      return { path: store.path, identity, protectedPaths, network: verificationNetwork(), apiOrigins: apiOrigins(apis) };
    }

    process.on("SIGINT", interrupt);
    try {
      tell("Protected screens found. Use a test account and a local test backend. The browser cannot protect a backend connected to production data.");
      if (await waitForApi() === "guest") return { protectedPaths };
      let method: LoginMethod | undefined;
      while (true) {
        if (!method) {
          const choice = (await question("1 Test ID/password  2 Open browser  3 Existing Playwright session  4 Continue as guest  5 End analysis\nLogin method [1-5] ", stop,
            { view: { kind: "menu", title: "Login method", choices: methods } })).trim();
          if (choice === "4") return { protectedPaths };
          if (choice === "5") interrupt();
          stop.signal.throwIfAborted();
          if (choice !== "1" && choice !== "2" && choice !== "3") continue;
          method = choice;
        }
        try {
          const session = await signIn(method, new AbortController());
          if (session) return session;
        } catch (error) {
          if (error !== backToMenu) throw error;
          method = undefined;
          continue;
        }
        let choice;
        do {
          choice = (await question("1 Retry  2 Choose another login method  3 Continue as guest  4 End analysis\nLogin failed [1-4] ", stop,
            { view: { kind: "menu", title: "Login failed", choices: recovery, escape: "2" } })).trim();
        } while (!/^[1-4]$/.test(choice));
        if (choice === "2") method = undefined;
        if (choice === "3") return { protectedPaths };
        if (choice === "4") interrupt();
        stop.signal.throwIfAborted();
        if (choice === "1" && method !== "3") {
          const next = await waitForApi();
          if (next === "guest") return { protectedPaths };
          if (next === "method") method = undefined;
        }
      }
    } finally {
      process.removeListener("SIGINT", interrupt);
    }
  });
}
