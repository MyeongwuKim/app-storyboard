import { Box, Text } from "ink";
import { PanelCard, PanelFooter, terminalColors as colors } from "./terminal-panel.js";
import type { PanelLayout } from "./terminal-panel.js";
import type { TerminalAuth } from "./terminal-auth-input.js";

const steps = {
  connection: "Checking the test API connection",
  opening: "Opening Chromium",
  prepare: "Inspecting the login form",
  user: "Waiting for sign-in",
  request: "Processing the authentication request",
  verify: "Verifying the login on a protected screen",
  save: "Saving the test session",
  resume: "Resuming analysis",
};

/** URL과 요청 범위는 좁은 터미널에서도 생략하지 않고 다음 줄에 이어 표시한다. */
function RequestField({ label, value, stacked }: { label: string; value: string; stacked: boolean }) {
  return <Box flexDirection={stacked ? "column" : "row"}>
    <Box width={stacked ? undefined : 10} flexShrink={0}><Text color={colors.subdued}>{label}</Text></Box>
    <Box flexShrink={1}><Text wrap="wrap">{value}</Text></Box>
  </Box>;
}

/** 공통 패널에서 인증 입력, 진행 상태와 현재 단계의 키보드 조작을 함께 표시한다. */
export function TerminalAuthPanel({ auth, spin, layout, clean, plain = false }: {
  auth: TerminalAuth; spin: string; layout: PanelLayout; clean: (text: string) => string; plain?: boolean;
}) {
  const { prompt, step, selected, draft, cursor, invalid, notice, saved } = auth.view();
  const { compact, inner, tall } = layout;
  const waiting = prompt && (prompt.kind !== "browser" || step === "user");
  const status = prompt?.kind === "approval" ? prompt.image ? "Waiting for image resource approval" : "Waiting for API request approval" :
    prompt?.kind === "menu" ? "Analysis paused for authentication" : steps[step];
  const help = prompt?.kind === "menu" ? `↑/↓ Move  ·  Enter Select  ·  1–${prompt.choices.length} + Enter${prompt.escape ? "  ·  Esc Back" : ""}` :
    prompt?.kind === "approval" ? "←/→ Choose  ·  Enter Confirm  ·  Y/N  ·  Esc Back" :
    prompt?.kind === "input" ? "Enter Submit  ·  Esc Back" :
    prompt?.kind === "browser" ? "done / retry + Enter  ·  Esc Back" : "Ctrl+C Cancel analysis";
  const typed = prompt?.kind === "input" || draft ? <Text wrap="truncate-middle">
    <Text color={colors.accent}>› </Text>{clean(draft.slice(0, cursor))}<Text inverse>{clean(draft[cursor] ?? " ")}</Text>{clean(draft.slice(cursor + 1))}
  </Text> : null;
  const title = prompt?.kind === "menu" || prompt?.kind === "input" ? prompt.title :
    prompt?.kind === "approval" ? prompt.image ? "Approve image access" : "Approve authentication request" : undefined;
  const statusColor = step === "resume" ? colors.complete : waiting ? colors.warning : colors.accent;

  return <>
    <PanelCard layout={layout} warning={notice?.tone === "error"}>
      <Box flexDirection="column">
        {!plain && <Text bold color={statusColor} wrap="truncate-end">{step === "resume" ? "✓" : waiting ? "Ⅱ" : spin}{`  ${status}`}</Text>}
        {!plain && (step === "save" || step === "resume") && <Text color={colors.complete}>✓ Login verified{saved && "  ·  ✓ Test session saved"}</Text>}
        {notice && <Text wrap="wrap" color={notice.tone === "error" ? colors.warning :
          notice.tone === "success" ? colors.complete : colors.subdued}>{notice.text.split("\n").map(clean).join("\n")}</Text>}
      </Box>
      {title && <Text bold color={colors.text} wrap="wrap">
        {clean(title)}{prompt?.kind === "input" && prompt.secret && " (hidden)"}
      </Text>}

      {prompt?.kind === "menu" && <Box flexDirection="column">
        {prompt.choices.map(({ label, value, description }, index) => <Box key={value} flexDirection="column"
          backgroundColor={index === selected ? colors.selected : undefined}
          paddingX={inner >= 40 ? 1 : 0} marginBottom={!plain && tall && index < prompt.choices.length - 1 ? 1 : 0}>
          <Text wrap="truncate-end" bold={index === selected} color={index === selected ? colors.accent : colors.text}>
            {index === selected ? "› " : "  "}{`${index + 1}. ${label}`}
          </Text>
          {description && (!compact || index === selected) && <Text color={colors.subdued} wrap="truncate-end">{`     ${description}`}</Text>}
        </Box>)}
      </Box>}

      {prompt?.kind === "approval" && <Box flexDirection="column">
        <RequestField label="Method" value={clean(prompt.method)} stacked={inner < 36} />
        <RequestField label="Endpoint" value={clean(prompt.address)} stacked={inner < 52} />
        <RequestField label="Purpose" value={prompt.purpose ? clean(prompt.purpose) : prompt.operation ? `${clean(prompt.operation)} (GraphQL)` : "Test sign-in"} stacked={inner < 36} />
        <RequestField label="Scope" value={prompt.scope ? clean(prompt.scope) : "One request during this sign-in"} stacked={inner < 52} />
        <Box marginTop={compact ? 0 : 1} gap={2}>
          {["Yes", "No"].map((label, index) => <Box key={label} paddingX={1}
            backgroundColor={selected === index ? colors.selected : undefined}>
            <Text bold={selected === index} color={selected === index ? colors.accent : colors.subdued}>
              {selected === index ? `› ${label}` : `  ${label}`}
            </Text>
          </Box>)}
        </Box>
      </Box>}

      {prompt?.kind === "input" && prompt.hint && <Text color={colors.subdued} wrap="wrap">{clean(prompt.hint)}</Text>}
      {prompt?.kind === "browser" && <Text wrap="wrap">
        Sign in in Chromium. If the session is not detected, enter <Text bold>done</Text> to verify it.
      </Text>}
      {typed}
      {invalid && <Text color={colors.warning} wrap="wrap">
        {prompt?.kind === "approval" ? "Choose Yes or No, or enter allow or deny." : "Choose one of the listed options."}
      </Text>}
    </PanelCard>
    <PanelFooter layout={layout}>{help}</PanelFooter>
  </>;
}
