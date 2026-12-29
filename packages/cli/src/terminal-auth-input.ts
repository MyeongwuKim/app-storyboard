import type { Key } from "ink";
import { approvalAnswer } from "./auth-interaction.js";
import type { AuthPrompt, AuthStep, AuthTerminal } from "./auth-interaction.js";

/** 인증 화면의 단일 입력 요청과 초안을 관리한다. 비밀번호 원문은 렌더링 상태에 넣지 않는다. */
export function createTerminalAuth(redraw: () => void) {
  let request: { finish: (answer: string | null) => void } | undefined;
  let prompt: AuthPrompt | undefined;
  let step: AuthStep = "connection";
  let draft = "";
  let cursor = 0;
  let selected = 0;
  let invalid = false;
  let saved = false;
  let notice: { text: string; tone: "info" | "error" | "success" } | undefined;
  let shortcut: ReturnType<typeof setTimeout> | undefined;

  function replace(next: AuthPrompt) {
    clearTimeout(shortcut);
    prompt = next;
    draft = next.kind === "input" && !next.secret ? next.initial ?? "" : "";
    cursor = draft.length;
    invalid = false;
    selected = next.kind === "approval" ? 1 : next.kind === "menu" ? Math.max(0, next.choices.findIndex(({ value }) => value === next.selected)) : 0;
    redraw();
  }

  const sink: AuthTerminal = {
    ask(next, signal) {
      return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        function close() {
          clearTimeout(shortcut);
          signal.removeEventListener("abort", abort);
          request = undefined;
          prompt = undefined;
          draft = "";
          redraw();
        }
        function abort() { close(); reject(signal.reason); }
        request = { finish: (answer) => { close(); resolve(answer); } };
        signal.addEventListener("abort", abort, { once: true });
        replace(next);
      });
    },
    replace(next) { if (request) replace(next); },
    step(next) {
      if (next === "resume") saved = step === "save";
      step = next;
      if (next === "connection" || next === "resume") notice = undefined;
      redraw();
    },
    notice(text, tone) { notice = text ? { text, tone } : undefined; redraw(); },
  };

  function put(text: string) {
    const value = text.replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 4096 - draft.length);
    draft = draft.slice(0, cursor) + value + draft.slice(cursor);
    cursor += value.length;
    invalid = false;
    redraw();
  }

  function submit() {
    if (!prompt || !request) return;
    let answer = draft;
    const command = draft.trim().toLowerCase();
    if (command === "back" || command === "cancel" || prompt.kind === "input" || prompt.kind === "browser" ||
        prompt.kind === "approval" && prompt.browser && command === "retry") return request.finish(answer);
    if (prompt.kind === "menu") {
      answer = command ? prompt.choices.find(({ value }) => value === command)?.value ?? "" : prompt.choices[selected].value;
    } else {
      const approved = command ? approvalAnswer(command) : selected === 0;
      answer = approved === undefined ? "" : approved ? "y" : "n";
    }
    if (answer) request.finish(answer);
    else {
      draft = "";
      cursor = 0;
      invalid = true;
      redraw();
    }
  }

  function input(value: string, key: Key) {
    if (key.ctrl && value === "c") { process.emit("SIGINT"); return; }
    if (!prompt || !request) return;
    clearTimeout(shortcut);
    if (key.escape) {
      if (prompt.kind !== "menu" || prompt.escape !== undefined) request.finish(prompt.kind === "menu" ? prompt.escape! : null);
      return;
    }
    if (key.return) { submit(); return; }
    // Ink는 빠르게 들어온 일반 문자와 Enter를 한 덩어리로 전달할 수 있다.
    const line = /^([^\r\n]*)(?:\r\n?|\n)$/.exec(value);
    if (line) { if (line[1]) put(line[1]); submit(); return; }
    const size = prompt.kind === "menu" ? prompt.choices.length : prompt.kind === "approval" ? 2 : 0;
    if (size && (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow)) {
      selected = (selected + (key.upArrow || key.leftArrow ? size - 1 : 1)) % size;
      draft = "";
      cursor = 0;
      invalid = false;
      redraw();
    } else if (key.backspace || key.delete || key.leftArrow || key.rightArrow || key.home || key.end) {
      if (key.backspace && cursor) { draft = draft.slice(0, cursor - 1) + draft.slice(cursor); cursor--; }
      else if (key.delete) draft = draft.slice(0, cursor) + draft.slice(cursor + 1);
      else if (key.leftArrow) cursor = Math.max(0, cursor - 1);
      else if (key.rightArrow) cursor = Math.min(draft.length, cursor + 1);
      else if (key.home) cursor = 0;
      else if (key.end) cursor = draft.length;
      redraw();
    } else if (key.ctrl && value === "u") {
      draft = "";
      cursor = 0;
      redraw();
    } else if (!key.ctrl && !key.meta && value) {
      const singleApproval = prompt.kind === "approval" && !draft && /^[yn]$/i.test(value);
      put(value);
      // 짧게 기다려 yes/no 입력을 한 글자 단축키와 구분한다.
      if (singleApproval) shortcut = setTimeout(submit, 350);
    }
  }

  return {
    sink, input,
    paste(text: string) { if (request) { clearTimeout(shortcut); put(text); } },
    reset() { step = "connection"; notice = undefined; prompt = undefined; saved = false; },
    view() {
      return { prompt, step, selected, invalid, notice, cursor, saved,
        draft: prompt?.kind === "input" && prompt.secret ? "•".repeat(draft.length) : draft };
    },
  };
}

export type TerminalAuth = ReturnType<typeof createTerminalAuth>;
