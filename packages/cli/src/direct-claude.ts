import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, readFileSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { countAnalysis, recordUsage, reserveAiCall } from "./progress.js";

const executable = () => process.env.APP_STORYBOARD_CLAUDE || "claude";
const serverFile = fileURLToPath(new URL("./direct-claude.js", import.meta.url));
const limit = 1024 * 1024;
const idPattern = /^[a-z][a-z0-9_-]{0,99}$/;
const tools = [
  {
    name: "source",
    description: "Inspect approved project source. args: list [path-fragment], search literal [path-fragment], read file[:start-end] ...",
    inputSchema: { type: "object", additionalProperties: false, required: ["op", "args"], properties: {
      op: { type: "string", enum: ["list", "search", "read", "read-new"] },
      args: { type: "array", items: { type: "string" }, maxItems: 32 }
    } }
  },
  {
    name: "units",
    description: "Manage draft units. list, check current citations, read by id, repair to read a quarantined draft by id, write a complete unit object, or remove an obsolete id.",
    inputSchema: { type: "object", additionalProperties: false, required: ["op"], properties: {
      op: { type: "string", enum: ["list", "read", "repair", "write", "remove", "check", "map"] },
      id: { type: "string", pattern: idPattern.source }, unit: { type: "object" }
    } }
  }
];

// 인증 정보와 계정 식별자는 전달하지 않는다. 응답을 해석하지 못하면 로그인 여부는 미확인이다.
export async function claudeStatus(): Promise<{ installed: boolean; authenticated: boolean | null }> {
  return new Promise(resolve => {
    execFile(executable(), ["auth", "status"], { cwd: dirname(serverFile), timeout: 5000, maxBuffer: 65536 },
      (error, stdout) => {
        let authenticated = null;
        try {
          const status = JSON.parse(stdout);
          if (typeof status.loggedIn === "boolean" && (error?.code ?? 0) === (status.loggedIn ? 0 : 1))
            authenticated = status.loggedIn;
        } catch { /* 구버전의 일반 텍스트 출력은 신뢰하지 않는다. */ }
        resolve({ installed: error?.code !== "ENOENT", authenticated });
      });
  });
}

// stdio로만 제공한다. 작업 경로와 실행 파일은 부모가 정하고 모델은 아래 두 도구의 인자만 선택한다.
async function serve(work: string, runner: string, deadline: number) {
  const dir = join(work, "units");
  if (realpathSync(work) !== work || !lstatSync(dir).isDirectory() || !Number.isSafeInteger(deadline))
    throw Error("Invalid analysis workspace");
  const reader = join(runner, "files.mjs");
  const { writeArtifact } = await import(pathToFileURL(reader).href);
  const { checkDraft } = await import(pathToFileURL(join(runner,"session.mjs")).href);
  const { prepareUnit } = await import(pathToFileURL(join(runner, "check.mjs")).href);
  function call(name: string, input: Record<string, unknown>) {
    if (Date.now() >= deadline) throw Error();
    const { op, args, unit } = input;
    if (name === "source" && (op === "list" || op === "read" || op === "read-new" || op === "search") &&
        Array.isArray(args) && args.length <= 32 && args.every(a => typeof a === "string" && a.length <= 2048) &&
        (op === "list" ? args.length <= 1 : op === "search" ? !!args[0] && args.length <= 2 : args.length > 0)) {
      return execFileSync(process.execPath, [reader, work, op, ...args], {
        encoding: "utf8", maxBuffer: limit, timeout: Math.max(1, Math.min(30000, deadline - Date.now())),
        stdio: ["ignore", "pipe", "ignore"], env: {}
      });
    }
    if (name !== "units") throw Error();
    if (op === "map" && unit && typeof unit === "object" && JSON.stringify(unit).length <= limit) {
      writeArtifact(join(work,"map.json"),JSON.stringify(unit));
      return "ok";
    }
    if (op === "check") {
      try { return JSON.stringify(checkDraft(work)); }
      catch (error) {
        if (error instanceof Error && error.message.startsWith("Unread citation ")) return error.message;
        throw error;
      }
    }
    if (op === "list") return readdirSync(dir).filter(f => f.endsWith(".json")).join("\n");
    const id = op === "write" ? (unit as { id?: unknown })?.id : input.id;
    if (typeof id !== "string" || !idPattern.test(id)) throw Error();
    const folder = op === "repair" ? join(work,"repair") : dir;
    if (op === "repair" && !lstatSync(folder).isDirectory()) throw Error();
    const file = join(folder, id + ".json");
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1 || info.size > limit)) throw Error();
    if (op === "read" || op === "repair") return readFileSync(file, "utf8");
    if (op === "remove") unlinkSync(file);
    else if (op === "write") {
      prepareUnit(unit);
      writeArtifact(file, JSON.stringify(unit));
    } else throw Error();
    return "ok";
  }
  const input = createInterface({ input: process.stdin });
  const timer = setTimeout(() => process.exit(1), Math.max(1, deadline - Date.now())).unref();
  for await (const line of input) {
    if (Buffer.byteLength(line) > limit || Date.now() >= deadline) throw Error("Analysis limit");
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    const send = (result: unknown) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    if (method === "initialize") send({ protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "storyboard", version: "1.0.0" } });
    else if (method === "ping") send({});
    else if (method === "tools/list") send({ tools });
    else if (method === "tools/call") {
      try {
        send({ content: [{ type: "text", text: call(params.name, params.arguments) }] });
      } catch {
        send({ isError: true, content: [{ type: "text", text: "Denied or invalid input. Check paths, range, unit schema and size." }] });
      }
    } else console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } }));
  }
  clearTimeout(timer);
}

if (process.argv[1] && resolve(process.argv[1]) === serverFile && process.argv[2] === "--stdio")
  void serve(process.argv[3], process.argv[4], Number(process.argv[5]));

/** Claude Code에는 소스 조회와 임시 JSON 작성만 허용한다. 조립과 검증은 호출자가 별도로 수행한다. */
export async function runClaude(store: string, sandbox: string, prompt: string, deadline: number, runner: string): Promise<void> {
  const started = Date.now();
  if (deadline - started < 1000) throw Error("Direct analysis time budget exhausted.");
  const contracts = ["ANALYSIS", "VISUALIZATION", "OUTPUT", "VALIDATION"].map(name =>
    readFileSync(join(dirname(runner), "prompts", name + ".md"), "utf8"));
  const request = [prompt, "Use units(op=map,unit=...) to save map.json.", ...contracts,
    "WORK is already initialized. The four documents above are provided in full. Use only storyboard MCP.",
    "Replace all node/files.mjs commands by source(op,args) and all WORK/units operations by units.",
    "Do not run validation, inspect QA answers, or certify completion. Finish with a brief draft status."
  ].join("\n");
  const config = { mcpServers: { storyboard: { type: "stdio", command: process.execPath,
    args: [serverFile, "--stdio", realpathSync(sandbox), runner, String(deadline)] } } };
  const args = ["-p", "--output-format", "json", "--no-session-persistence", "--restricted", "--tools", "",
    "--disable-slash-commands", "--no-chrome", "--permission-mode", "dontAsk", "--strict-mcp-config",
    "--mcp-config", JSON.stringify(config), "--allowedTools", ...tools.map(t => "mcp__storyboard__" + t.name),
    "--disallowedTools", "mcp__claude-artifacts__*", "--settings", '{"disableAllHooks":true}',
    ...(process.env.STORYBOARD_CLAUDE_MODEL ? ["--model", process.env.STORYBOARD_CLAUDE_MODEL] : [])];
  const timeout = deadline - Date.now();
  if (timeout <= 0) throw Error("Direct analysis time budget exhausted.");
  reserveAiCall();
  countAnalysis("call", [], Buffer.byteLength(request), "source");
  let usage = null;
  let success = false;
  try {
    const response = await new Promise<string>((resolve, reject) => {
      let inputFailed = false;
      const child = execFile(executable(), args, { cwd: sandbox, timeout,
        killSignal: "SIGKILL", maxBuffer: limit }, (error, stdout) => {
        if (error?.code === "ENOENT") return reject(Error("Claude Code unavailable. Install Claude Code and run claude auth login."));
        if (error?.killed && Date.now() >= deadline) countAnalysis("timeout", [], 0, "source");
        if (error || inputFailed) return reject(Error("Claude analysis failed or timed out. Check Claude Code >=2.1.248 and authentication."));
        resolve(stdout);
      });
      child.stdin?.on("error", () => { inputFailed = true; }).end(request);
    });
    let result;
    try { result = JSON.parse(response); } catch { throw Error("Invalid Claude analysis response."); }
    if (result?.type !== "result" || result.subtype !== "success" || result.is_error !== false)
      throw Error("Claude analysis did not succeed.");
    const u = result.usage;
    if (u && [u.input_tokens, u.output_tokens, u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0]
      .every(n => Number.isSafeInteger(n) && n >= 0)) {
      const cached = u.cache_read_input_tokens ?? 0;
      usage = { input_tokens: u.input_tokens + cached + (u.cache_creation_input_tokens ?? 0),
        cached_input_tokens: cached, output_tokens: u.output_tokens };
      recordUsage("source", { inputTokens: usage.input_tokens, cachedInputTokens: cached, outputTokens: u.output_tokens });
    }
    success = true;
  } finally {
    appendFileSync(join(store, "usage.ndjson"), JSON.stringify({ role: "analysis", provider: "claude",
      started: new Date(started), elapsedMs: Date.now() - started, usage, success }) + "\n", { mode: 0o600 });
  }
}
