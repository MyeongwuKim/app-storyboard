import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { explain } from "../packages/cli/dist/direct-explain.js";
import { measureAnalysis, sourceUsage } from "../packages/cli/dist/progress.js";

const facts = ["source · useItems() → ItemList · src/hooks/useItems.ts:32", "source · GET /api/items → Card"];
const question = "목록은 어디서 받아오나요?";
const usage = { input_tokens: 20, cached_input_tokens: 5, output_tokens: 8 };

async function fixture(t) {
  const work = await mkdtemp(join(tmpdir(), "direct-explain-test-"));
  const codex = join(work, "fake.cjs");
  const log = join(work, "calls");
  const before = process.env;
  process.env = { ...before, APP_STORYBOARD_CODEX: codex, APP_STORYBOARD_MAX_AI_CALLS: "10",
    APP_TEST_SECRET: "private-example", STORYBOARD_MODEL: "fixture" };
  t.after(async () => {
    process.env = before;
    await rm(work, { recursive: true, force: true });
  });
  await writeFile(log, "");
  await writeFile(codex, `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0, "utf8");
const {question, facts} = JSON.parse(prompt.split("\\n").at(-1));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({prompt, cwd:process.cwd(), args:process.argv.slice(2),
  files: fs.readdirSync("."), secret:process.env.APP_TEST_SECRET}) + "\\n");
const print = value => console.log(JSON.stringify(value));
if (question === "실패") { console.error("private-example"); process.exit(1); }
if (question === "실행") print({type:"item.started",item:{type:"command_execution"}});
const text = question === "링크" ? "참고 https://example.com" : question === "유출" ? "암호 private-example" :
  facts.some(f => f.includes("미확인")) ? "로그인 조건은 확인할 수 없습니다." : "목록 조회로 보입니다.";
print({type:"item.completed",item:{type:"agent_message",text}});
if (question !== "미완료") print({type:"turn.completed",usage:question === "오류" ? {input_tokens:-1} : ${JSON.stringify(usage)}});
`, { mode: 0o700 });
  return async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
}

test("Codex only receives selected facts in an empty, read-only workspace without app secrets or tool access", async t => {
  const calls = await fixture(t);
  const [first, shared] = await measureAnalysis(async () => {
    const answers = await Promise.all([explain(question, facts), explain(question, facts)]);
    assert.deepEqual(sourceUsage(), { calls: 1, cached: 1, input: 20, output: 8 });
    return answers;
  });
  assert.deepEqual(first, { text: "목록 조회로 보입니다.", cached: false, usage });
  assert.deepEqual(shared, { text: first.text, cached: true, usage: null });
  process.env.APP_STORYBOARD_MAX_AI_CALLS = "0";
  assert.deepEqual(await measureAnalysis(() => explain(question, facts)), shared);
  await assert.rejects(measureAnalysis(() => explain("새 질문", facts)), /APP_STORYBOARD_MAX_AI_CALLS/);
  const entries = await calls();
  assert.equal(entries.length, 1);
  const [{ args, cwd, files, prompt, secret }] = entries;
  assert.deepEqual(files, []);
  assert.equal(existsSync(cwd), false);
  assert.equal(secret, undefined);
  assert.equal(args[0], "exec");
  for (const arg of ["--ignore-user-config", "--ignore-rules", "--no-read-memories", "--no-subagents", "--ephemeral",
    "mcp_servers={}", "--sandbox", "--web-search", "--strict-config"]) assert.ok(args.includes(arg));
  assert.equal(args[args.indexOf("--sandbox")+1], "read-only");
  assert.equal(args[args.indexOf("--web-search")+1], "disabled");
  for (const feature of ["shell_tool", "unified_exec", "plugins", "apps", "hooks", "memories", "computer_use", "browser_use"])
    assert.equal(args[args.indexOf(feature)-1], "--disable");
  assert.deepEqual(JSON.parse(prompt.split("\n").at(-1)), { question, facts });
  assert.ok(!args.includes(question));
});

test("unconfirmed conditions and changed provider settings cannot hit a confirmed answer", async t => {
  const calls = await fixture(t);
  await explain(question, facts);
  const unknown = await explain(question, ["로그인 조건 미확인"]);
  assert.equal(unknown.cached, false);
  assert.match(unknown.text, /확인할 수 없/);
  process.env.STORYBOARD_MODEL = "other";
  assert.equal((await explain(question, facts)).cached, false);
  assert.equal((await calls()).length, 3);
});

test("private values, raw payloads, missing facts and oversized inputs fail before launching Codex", async t => {
  const calls = await fixture(t);
  for (const value of ["", "   ", "private-example", "a@b.co", "010-1234-5678", "Bearer abc", "password: abc",
    "-----BEGIN OPENSSH PRIVATE KEY-----", "sk-proj-abc123", "access_token", '{"raw":"value"}', "const x = 1", "긴".repeat(513)]) {
    await assert.rejects(explain(value, facts));
    await assert.rejects(explain(question, [value]));
  }
  await assert.rejects(explain(question, []));
  await assert.rejects(explain(question, Array(17).fill("근거")));
  assert.deepEqual(await calls(), []);
});

test("failed, incomplete, unsafe and tool-using turns never retry or leak output, invalid usage stays unknown", async t => {
  const calls = await fixture(t);
  await measureAnalysis(async () => {
    for (const input of ["실패", "미완료", "실행", "링크", "유출", "실패"])
      await assert.rejects(explain(input, facts), { message: "Codex 답변을 확인하지 못했습니다." });
    assert.equal((await explain("오류", facts)).usage, null);
    assert.equal(sourceUsage().calls, 7);
  });
  assert.equal((await calls()).length, 7);
});
