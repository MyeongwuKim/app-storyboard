import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { countAnalysis, recordUsage, reserveAiCall } from "./progress.js";

// 실행 출력에는 소스가 섞일 수 있다. 작업 폴더에는 종료 상태, 시간, 사용량과 MCP 도구 이름만 남긴다.
export async function runCodex(work: string, sandbox: string, role: "analysis" | "qa", prompt: string, deadline: number, boardUrl?: string) {
  const started = Date.now();
  const timeout = deadline - started;
  if (timeout < 1000) throw Error("Direct analysis time budget exhausted.");
  const tools = new Set<string>();
  let navigation = false;
  const captures = new Set<string>();
  // 사용자 설정의 공유 CDP 브라우저를 물려받지 않는다. 검증마다 별도 MCP와 임시 프로필을 쓴다.
  const review: string[] = [];
  if (role === "qa") {
    if (!boardUrl || !/^http:\/\/127\.0\.0\.1:\d+\//.test(boardUrl)) throw Error("Local review URL required.");
    const installed = process.env.APP_STORYBOARD_PLAYWRIGHT_MCP;
    // MCP와 CLI의 Chromium 리비전이 달라도 CLI가 사용하는 실행 파일로 검증한다.
    const { chromium } = await import("playwright");
    const browser = [...(installed ? [] : ["--offline", "--yes", "@playwright/mcp@latest"]),
      "--headless", "--isolated", "--browser", "chromium", "--executable-path", chromium.executablePath(), "--output-dir", sandbox,
      "--allowed-origins", new URL(boardUrl).origin];
    review.push("-c", "mcp_servers.playwright.command=" + JSON.stringify(installed || "npx"),
      "-c", "mcp_servers.playwright.args=" + JSON.stringify(browser));
  }
  const args = ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--sandbox", "workspace-write",
    "--cd", sandbox, "--web-search", "disabled", "--no-read-memories",
    "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
    "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
    "-c", "sandbox_workspace_write.network_access=false",
    ...(process.env.STORYBOARD_MODEL ? ["--model", process.env.STORYBOARD_MODEL] : []),
    "--ignore-user-config", ...review, "-"];
  reserveAiCall();
  const stage = role === "analysis" ? "source" : "review";
  countAnalysis("call", [], Buffer.byteLength(prompt), stage);
  const child = spawn(process.env.APP_STORYBOARD_CODEX || "codex", args,
    { cwd: sandbox, stdio: ["pipe", "pipe", "ignore"] });
  let usage: Record<string, number> | null = null;
  let failed = false;
  let stdinFailed = false;
  let timedOut = false;
  let force: NodeJS.Timeout | undefined;
  // 외부 종료 신호와 CLI 자체의 예산 만료를 구분한다.
  const timer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    timedOut = true;
    countAnalysis("timeout", [], 0, stage);
    child.kill("SIGTERM");
    force = setTimeout(() => child.kill("SIGKILL"), 2000);
  }, Math.max(0, deadline - Date.now()));
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.type === "turn.failed") failed = true;
    if (event.type === "turn.completed" && event.usage) {
      usage = Object.fromEntries(["input_tokens","cached_input_tokens","output_tokens"]
        .filter(k => Number.isSafeInteger(event.usage[k])).map(k => [k, event.usage[k]]));
      if (usage.input_tokens !== undefined && usage.cached_input_tokens !== undefined && usage.input_tokens >= usage.cached_input_tokens)
        usage.uncached_input_tokens = usage.input_tokens - usage.cached_input_tokens;
      if (usage.input_tokens !== undefined && usage.output_tokens !== undefined)
        recordUsage(stage, { inputTokens: usage.input_tokens, cachedInputTokens: usage.cached_input_tokens ?? 0, outputTokens: usage.output_tokens });
    }
    const item = event.item;
    if (event.type === "item.completed" && item?.type === "mcp_tool_call" && item.status === "completed" &&
        !item.error && !item.result?.isError && item.server === "playwright" && /^browser_\w+$/.test(item.tool)) {
      tools.add(item.tool);
      const raw = JSON.stringify(item.arguments || {});
      const code = /^browser_run_code(_unsafe)?$/.test(item.tool);
      if (boardUrl && (item.tool === "browser_navigate" || code) && raw.includes(boardUrl)) navigation = true;
      if (navigation && (item.tool === "browser_take_screenshot" || (code && raw.includes("screenshot"))))
        for (const name of ["desktop.png", "mobile.png"]) if (raw.includes(name)) captures.add(name);
    }
  });
  const exit = new Promise<void>((resolve, reject) => {
    child.once("error", () => reject(Error("Codex unavailable. Install Codex CLI and authenticate with codex login.")));
    child.once("close", () => resolve());
  });
  child.stdin.on("error", () => { stdinFailed = true; });
  child.stdin.end(prompt);
  let success = false;
  let reason = "process error";
  try {
    await exit;
    reason = timedOut ? "deadline" : child.signalCode ? "signal " + child.signalCode :
      child.exitCode !== 0 ? "exit " + child.exitCode : failed ? "turn failed" : stdinFailed ? "stdin failed" : "completed";
    success = reason === "completed";
    if (!success) throw Error("Codex " + role + " failed (" + reason + "). Check --status before resuming.");
    return { navigation, captures };
  } finally {
    clearTimeout(timer);
    clearTimeout(force);
    appendFileSync(join(work, "usage.ndjson"), JSON.stringify({ role, started: new Date(started),
      exitCode: child.exitCode, signal: child.signalCode, timedOut, budgetMs: timeout, reason,
      elapsedMs: Date.now() - started, usage, success, tools: [...tools] }) + "\n", { mode: 0o600 });
  }
}
