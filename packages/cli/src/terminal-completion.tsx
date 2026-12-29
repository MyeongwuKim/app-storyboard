import { Box, Text } from "ink";
import type { AnalysisSummary } from "./analysis-selection.js";
import type { ProgressMetrics } from "./progress.js";
import { PanelCard, terminalColors as colors } from "./terminal-panel.js";
import type { PanelLayout } from "./terminal-panel.js";

/** 저장된 결과와 이번 실행의 재사용 통계를 공통 Ink 패널에 표시한다. */
export function TerminalCompletion({ result, metrics, layout, report, clean }: {
  result: AnalysisSummary; metrics: ProgressMetrics; layout: PanelLayout; report: boolean; clean: (text: string) => string;
}) {
  const { partial, viewport, roots, discovered, rendered, transitions, pending, failed, directory, viewer } = result;
  const { primary, percent, events, visual, activity, data } = result.report;
  const stages = Object.values(metrics.analysis?.stages ?? {});
  return <PanelCard layout={layout} warning={partial}>
    <Box flexDirection="column">
      <Text bold color={partial ? colors.warning : colors.complete}>{partial ? "◐  Analysis saved with pending work" : "✓  Analysis complete"}</Text>
      <Text wrap="truncate-end">{viewport.width} × {viewport.height} · {roots.length ? roots.map(({ label }) => clean(label)).join(" / ") : "App entry"}</Text>
      <Text wrap="truncate-end">{primary.label} {rendered}/{discovered}{percent !== null && ` (${percent}%)`} · {transitions} transitions{events.total > 0 && ` · Events verified ${events.done}/${events.total}`}</Text>
      <Text wrap="truncate-end" color={partial ? colors.warning : colors.subdued}>
        {events.total > 0 && `${pending} events pending · ${failed} failed · `}{stages.reduce((sum, item) => sum + item.aiCalls, 0)} AI calls
      </Text>
      <Text wrap="truncate-end" color={colors.subdued}>
        Reused {metrics.files?.reused ?? 0} files · {metrics.relationships?.reused ?? 0} relationships · {metrics.reusedProfiles ?? 0} fixtures · {metrics.reusedCaptures ?? 0} captures · {metrics.reusedTransitions ?? 0} transitions
      </Text>
      <Text wrap="truncate-end" color={colors.subdued}>
        Reused {metrics.reusedContracts ?? 0} API contracts · {metrics.reusedFixtureData ?? 0} fixture profiles
      </Text>
      {data.emptyOnly > 0 && <Text color={colors.warning}>{data.emptyOnly} screens with empty data only</Text>}
      {visual.visible > 0 && <Text wrap="truncate-end" color={visual.partial ? colors.warning : colors.subdued}>
        Images {visual.loaded}/{visual.visible} visible · {visual.synthetic} synthetic · {visual.partial} visual partial
      </Text>}
      {report && visual.requested > 0 && <Text wrap="truncate-end">Image requests {visual.succeeded}/{visual.requested} · {visual.total} checked frames</Text>}
      <Text wrap="truncate-middle">Result: {clean(directory)}</Text>
      {viewer && <Text wrap="truncate-end" color={colors.accent}>Viewer: {viewer.url}</Text>}
      {report && activity.totalEvents > 0 && <>
        <Text wrap="truncate-end">{activity.totalEvents} discovered · {activity.uniqueEvents} unique events</Text>
        <Text wrap="truncate-end">{activity.uniqueJourneys} unique verified journeys · {activity.uiStateChanges} UI changes</Text>
        <Text wrap="truncate-end">{activity.pendingBranches} pending branches · {activity.safetyBlocked} safety blocked · {activity.budgetDeferred} budget deferred</Text>
      </>}
      {report && (result.diagnostics.length ? result.diagnostics.slice(0, layout.compact ? 3 : 6).map((message) =>
        <Text key={message} color={colors.subdued} wrap="truncate-end">{clean(message)}</Text>) :
        <Text color={colors.subdued}>No additional diagnostics.</Text>)}
    </Box>
  </PanelCard>;
}
