import { Box, Text } from "ink";
import type { ReactNode } from "react";

export const terminalColors = {
  accent: "#67d9ed",
  panel: "#151a21",
  surface: "#1d2b37",
  selected: "#243946",
  border: "#435464",
  track: "#526170",
  text: "#e2e8f0",
  subdued: "#a8b4c2",
  pending: "#8995a5",
  complete: "#55d68a",
  warning: "#f0c776",
  error: "#f29090",
};

export type PanelLayout = { width: number; inner: number; compact: boolean; tall: boolean; roomy: boolean; padding: number };

/** 터미널 열과 행에 맞춰 공통 패널 너비와 여백을 계산한다. */
export function panelLayout(columns: number, rows: number): PanelLayout {
  const width = Math.max(1, Math.min(100, columns - 1));
  const padding = width >= 68 ? 2 : width >= 42 ? 1 : 0;
  return { width, inner: Math.max(1, width - 2 * padding - 2), compact: rows < 26, tall: rows >= 38,
    roomy: rows >= 48, padding };
}

/** 타이틀, 프로젝트 정보, 인증 또는 분석 본문을 하나의 테두리 안에 표시한다. */
export function TerminalPanel({ layout, version, elapsed, project, app, framework, children }: {
  layout: PanelLayout; version: string; elapsed: string; project: string; app?: string; framework?: string; children: ReactNode;
}) {
  const { width, padding, compact, tall } = layout;
  const stackHeader = width < 42;
  return <Box width={width} flexDirection="column" borderStyle="round" borderColor={terminalColors.border} backgroundColor={terminalColors.panel}
    paddingX={padding} paddingY={tall ? 1 : 0}>
    <Box flexDirection={stackHeader ? "column" : "row"} justifyContent="space-between">
      <Text wrap="truncate-end"><Text bold color={terminalColors.accent}>App Storyboard</Text>
        <Text color={terminalColors.pending}>{`  v${version}`}</Text>
      </Text>
      <Text color={terminalColors.subdued} wrap="truncate-end">{elapsed} elapsed</Text>
    </Box>
    <PanelDivider layout={layout} />
    <Box flexDirection="column">
      {!compact && <Text color={terminalColors.subdued}>PROJECT</Text>}
      <Text bold wrap="truncate-middle">{project}{app && app !== "." && ` / ${app}`}</Text>
      {framework && <Text color={terminalColors.subdued} wrap="truncate-end">{framework}</Text>}
    </Box>
    <PanelDivider layout={layout} />
    {children}
  </Box>;
}

/** 현재 단계나 선택에 필요한 정보만 공통 강조 배경과 테두리로 묶는다. */
export function PanelCard({ layout, warning, children }: { layout: PanelLayout; warning?: boolean; children: ReactNode }) {
  return <Box flexDirection="column" borderStyle="round"
    borderColor={warning ? terminalColors.warning : terminalColors.border} backgroundColor={terminalColors.surface}
    paddingX={layout.inner >= 40 ? 1 : 0} gap={layout.tall ? 1 : 0}>
    {children}
  </Box>;
}

/** 패널 하단에 현재 화면에서 적용되는 키 입력 힌트를 배치한다. */
export function PanelFooter({ layout, children }: { layout: PanelLayout; children: ReactNode }) {
  return <Box flexDirection="column">
    <PanelDivider layout={layout} />
    <Text color={terminalColors.subdued} wrap="wrap">{children}</Text>
  </Box>;
}

/** 내부 콘텐츠 너비를 넘기지 않는 한 줄 구분선을 표시한다. */
export function PanelDivider({ layout }: { layout: PanelLayout }) {
  return <Box marginY={layout.tall ? 1 : 0}>
    <Text color={terminalColors.border}>{"─".repeat(layout.inner)}</Text>
  </Box>;
}
