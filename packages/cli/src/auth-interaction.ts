export type AuthStep = "connection" | "opening" | "prepare" | "user" | "request" | "verify" | "save" | "resume";

export type AuthChoice = { value: string; label: string; description?: string };
export type AuthPrompt =
  | { kind: "menu"; title: string; choices: readonly AuthChoice[]; escape?: string; selected?: string }
  | { kind: "approval"; method: string; address: string; operation?: string; browser?: boolean; image?: boolean; purpose?: string; scope?: string }
  | { kind: "input"; title: string; secret?: boolean; hint?: string; initial?: string }
  | { kind: "browser" };

export type AuthTerminal = {
  ask(prompt: AuthPrompt, signal: AbortSignal): Promise<string | null>;
  replace(prompt: AuthPrompt): void;
  step(step: AuthStep): void;
  notice(text: string, tone: "info" | "error" | "success"): void;
};

/** 승인과 거부의 동의어를 같은 방식으로 해석하고 빈 입력은 거부한다. */
export function approvalAnswer(answer: string): boolean | undefined {
  const choice = answer.trim().toLowerCase();
  if (/^(?:y|yes|allow)$/.test(choice)) return true;
  if (!choice || /^(?:n|no|deny)$/.test(choice)) return false;
}
