import { Box, Text, render, useInput, usePaste } from "ink";
import { execFile } from "node:child_process";
import { basename, relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { promisify } from "node:util";
import { serveStoryboard } from "@app-storyboard/viewer/server";
import { AuthenticationPromptError } from "./auth-session.js";
import { analysisStages, reportStage, withAnalysisProgress } from "./progress.js";
import type { ProgressEvent, ProgressMetrics, Stage, StageStatus } from "./progress.js";
import { createTerminalAuth } from "./terminal-auth-input.js";
import { TerminalAuthPanel } from "./terminal-auth.js";
import type { TerminalAuth } from "./terminal-auth-input.js";
import { PanelCard, PanelDivider, PanelFooter, TerminalPanel, panelLayout, terminalColors as colors } from "./terminal-panel.js";
import type { PanelLayout } from "./terminal-panel.js";
import type { AnalysisAction, AnalysisSelection, AnalysisSummary, AnalysisWorkflow } from "./analysis-selection.js";
import type { AuthPrompt } from "./auth-interaction.js";
import { TerminalCompletion } from "./terminal-completion.js";

const stages = Object.keys(analysisStages) as Stage[];
const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const indicators = {
  pending: { icon: "○", color: colors.pending, label: "Pending" },
  running: { icon: "", color: colors.accent, label: "Running" },
  waiting: { icon: "Ⅱ", color: colors.warning, label: "Waiting" },
  done: { icon: "✓", color: colors.complete, label: "Done" },
  reused: { icon: "✓", color: colors.complete, label: "Cached" },
  skipped: { icon: "–", color: colors.pending, label: "Skipped" },
  partial: { icon: "!", color: colors.warning, label: "Pending work" },
  failed: { icon: "×", color: colors.error, label: "Failed" },
} as const;
type StageView = { status: StageStatus; task?: string };

const clean = (text: string) => stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
const elapsed = (milliseconds: number) => {
  const seconds = Math.floor(milliseconds / 1000);
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
};

/** 현재 단계에서 분모와 분자를 모두 관찰한 작업만 진행 막대로 표시한다. */
function StageProgress({ stage, metrics, layout }: { stage: Stage; metrics: ProgressMetrics; layout: PanelLayout }) {
  const { files, batches, relationships, screens, rendering } = metrics;
  const progress = stage === "source" && files ? { label: "Files", ...files } :
    stage === "relationships" && relationships ? { label: "Relationships reviewed", ...relationships } :
    stage === "render" && screens && screens.rendered !== undefined ?
      { label: (screens.label ?? "App targets") + " attempted", done: screens.rendered + (screens.failed ?? 0), total: screens.discovered } : undefined;
  const width = Math.max(1, layout.inner - (layout.inner >= 40 ? 4 : 2));
  const filled = progress?.total ? Math.max(0, Math.min(width, Math.floor(width * progress.done / progress.total))) : 0;
  return <Box flexDirection="column">
    {progress && progress.total > 0 && <>
      <Text wrap="truncate-end"><Text color={colors.accent}>{"━".repeat(filled)}</Text>
        <Text color={colors.track}>{"━".repeat(width - filled)}</Text></Text>
      <Box justifyContent="space-between">
        <Text color={colors.subdued} wrap="truncate-end">
          {stage === "source" && files ? `Files ${files.done}/${files.total} · ${files.reused} reused` : progress.label}
        </Text>
        {stage !== "source" && <Text color={colors.accent}>{`${progress.done} / ${progress.total}`}</Text>}
      </Box>
    </>}
    {stage === "source" && batches && <Text wrap="truncate-end" color={colors.subdued}>
      {`Batch ${batches.first === batches.last ? batches.first : `${batches.first}–${batches.last}`}/${batches.total} · source pass ${batches.round}`}
    </Text>}
    {stage === "render" && rendering && <Text wrap="truncate-end" color={colors.subdued}>
      {`Rendering pass ${rendering.pass}/${rendering.budget} · ${rendering.retries} retries`}
    </Text>}
    {stage === "render" && metrics.captureMetrics && <Text wrap="truncate-end" color={colors.subdued}>
      {metrics.captureMetrics.stages.context?.count ?? 0} contexts · {metrics.captureMetrics.stages.prefixClicks?.count ?? 0} prefix clicks · {metrics.captureMetrics.stages.visit?.timeouts ?? 0} timeouts
    </Text>}
  </Box>;
}

/** 분석 통계는 넓은 터미널에서 3열로, 좁은 터미널에서 값이 보이는 행으로 표시한다. */
function DashboardStats({ metrics, layout }: { metrics: ProgressMetrics; layout: PanelLayout }) {
  const { files, screens } = metrics;
  const stacked = layout.inner < 52;
  const stats = [
    { label: "Cached files", value: files?.reused, color: colors.complete },
    { label: "New reviews", value: files && files.done - files.reused, color: colors.text },
    { label: screens?.label ?? "App targets", value: screens?.discovered, color: colors.accent },
  ];
  return <>
    <PanelDivider layout={layout} />
    <Box flexDirection={stacked ? "column" : "row"}>
      {stats.map(({ label, value, color }) => <Box key={label} flexDirection={stacked ? "row" : "column"}
        flexBasis={stacked ? undefined : "33.33%"} justifyContent={stacked ? "space-between" : undefined}>
        <Text color={colors.subdued} wrap="truncate-end">{label}</Text>
        <Text color={color} bold>{value ?? "—"}</Text>
      </Box>)}
    </Box>
    {metrics.analysis && <Text color={colors.subdued} wrap="truncate-end">
      {Object.values(metrics.analysis.stages).reduce((sum, item) => sum + item.aiCalls, 0)} AI calls ·{" "}
      {Object.values(metrics.analysis.stages).reduce((sum, item) => sum + item.aiCacheHits, 0)} AI cache hits
    </Text>}
    {Boolean(metrics.relationships?.reused || metrics.reusedCaptures || metrics.reusedTransitions || metrics.reusedProfiles) &&
      <Text color={colors.subdued} wrap={stacked ? "wrap" : "truncate-end"}>
        {[
          metrics.relationships?.reused && `${metrics.relationships.reused} relationships`,
          metrics.reusedCaptures && `${metrics.reusedCaptures} captures`,
          metrics.reusedTransitions && `${metrics.reusedTransitions} transitions`,
          metrics.reusedProfiles && `${metrics.reusedProfiles} fixtures`,
        ].filter(Boolean).join(" · ")} reused
      </Text>}
    {Boolean(metrics.reusedContracts || metrics.reusedFixtureData) && <Text color={colors.subdued} wrap="truncate-end">
      {metrics.reusedContracts ?? 0} contract lookups reused · {metrics.reusedFixtureData ?? 0} fixture profiles reused
    </Text>}
  </>;
}

function Dashboard({ version, project, app, framework, state, stage, metrics, since, now, width, rows, notice, auth, prompting, choosing, summary, report }: {
  version: string; project: string; app?: string; framework?: string; state: Record<Stage, StageView>; stage: Stage;
  metrics: ProgressMetrics; since: number; now: number; width: number; rows: number; notice?: string; auth: TerminalAuth;
  prompting: boolean; choosing: boolean; summary?: AnalysisSummary; report: boolean;
}) {
  // 입력 구독을 한 곳에서 유지해 완료 화면과 메뉴가 교체되는 순간에도 Ctrl+C를 받는다.
  useInput(auth.input);
  usePaste(auth.paste);
  const layout = panelLayout(width, rows);
  const frame = spinner[Math.floor((now - since) / 100) % spinner.length];
  const activeIndex = stages.indexOf(stage);
  const reserve = (layout.inner < 52 ? 20 : 16) + Number(Boolean(notice));
  const stageCount = Math.max(1, Math.min(stages.length, rows - reserve));
  const first = Math.max(0, Math.min(stages.length - stageCount, activeIndex - Math.floor(stageCount / 2)));
  const visibleStages = stages.slice(first, first + stageCount);
  return <TerminalPanel layout={layout} version={version} elapsed={elapsed(now - since)} project={clean(basename(project) || project)}
    app={app && clean(relative(project, app) || ".")} framework={framework && `React · ${clean(framework === "vite" ? "Vite" : framework)}`}>
    {summary && <TerminalCompletion result={summary} metrics={metrics} layout={layout} report={report} clean={clean} />}
    {summary && notice && <Text color={colors.warning} wrap="truncate-end">{clean(notice)}</Text>}
    {prompting || choosing ? <TerminalAuthPanel auth={auth} spin={frame} layout={layout} clean={clean} plain={choosing} /> : !summary && <>
      <Box flexDirection="column" gap={layout.roomy ? 1 : 0}>
        {visibleStages.map((id) => {
          const { status, task } = state[id];
          const { icon, color, label } = indicators[status];
          const active = id === stage && (status === "running" || status === "waiting");
          const name = active && task ? clean(task) : analysisStages[id];
          const stats = metrics.analysis?.stages[id];
          const clock = metrics.analysis?.active;
          const time = (stats?.elapsedMs ?? 0) + (clock?.stage === id && !clock.waiting ? now - clock.since : 0);
          const usage = layout.inner < 62 ? !active && time > 0 ? elapsed(time) : "" : [
            time > 0 && elapsed(time),
            stats?.aiCalls && `${stats.aiCalls} AI`,
            stats?.aiCacheHits && `${stats.aiCacheHits} cached`,
          ].filter(Boolean).join(" · ");
          const title = <Box justifyContent="space-between" paddingX={active || layout.inner < 40 ? 0 : 1}>
            <Text color={active || status === "pending" ? color : colors.text} bold={active} wrap="truncate-end">
              <Text color={color}>{status === "running" ? frame : icon}</Text>{`  ${name}`}
            </Text>
            {status !== "pending" && <Box marginLeft={1} flexShrink={0}>
              <Text color={color}>{label}{usage && <Text color={colors.subdued}>{`  ${usage}`}</Text>}</Text>
            </Box>}
          </Box>;
          return active ? <PanelCard key={id} layout={layout} warning={status === "waiting"}>
            {title}
            <StageProgress stage={id} metrics={metrics} layout={layout} />
            {layout.inner < 62 && (time > 0 || Boolean(stats?.aiCalls || stats?.aiCacheHits)) &&
              <Text color={colors.subdued} wrap="truncate-end">{elapsed(time)} · {stats?.aiCalls ?? 0} AI · {stats?.aiCacheHits ?? 0} cached</Text>}
          </PanelCard> : <Box key={id} flexDirection="column">{title}</Box>;
        })}
      </Box>
      {notice && <Text color={colors.warning} wrap="truncate-end">{clean(notice)}</Text>}
      <DashboardStats metrics={metrics} layout={layout} />
      <PanelFooter layout={layout}><Text bold>Ctrl+C</Text> · Save checkpoint &amp; exit</PanelFooter>
    </>}
  </TerminalPanel>;
}

/** 분석과 인증을 같은 Ink 인스턴스에 표시하고, 실행 결과는 기본 터미널 화면에 남긴다. */
export async function runTerminalProgress(version: string, run: (workflow: AnalysisWorkflow) => Promise<AnalysisSummary | void>, visualOnly=false) {
  const output = process.stderr;
  let since = performance.now();
  let finishedAt: number | undefined;
  const state = Object.fromEntries(stages.map((stage) => [stage, { status: "pending" }])) as Record<Stage, StageView>;
  const metrics: ProgressMetrics = {};
  const results: string[] = [];
  let project = process.cwd();
  let app: string | undefined;
  let framework: string | undefined;
  let stage: Stage = "project";
  let notice: string | undefined;
  let checkpoint: string | undefined;
  let interrupted = false;
  let prompting = false;
  let choosing = false;
  let report = false;
  let summary: AnalysisSummary | undefined;
  const auth = createTerminalAuth(() => terminal?.rerender(frame()));

  function frame() {
    return <Dashboard {...{ version, project, app, framework, state, stage, metrics, since, notice }}
      {...{ auth, prompting }} now={finishedAt ?? performance.now()} width={output.columns || 80}
      rows={output.rows || 24} {...{ choosing, summary, report }} />;
  }
  function mount() {
    return render(frame(), { stdout: output, stdin: process.stdin, stderr: output, alternateScreen: true,
      exitOnCtrlC: false, kittyKeyboard: { mode: "disabled" }, patchConsole: false, interactive: true });
  }
  let terminal: ReturnType<typeof mount> | undefined = mount();
  const timer = setInterval(() => terminal?.rerender(frame()), 100).unref();

  function send(event: ProgressEvent) {
    switch (event.type) {
      case "stage": {
        const active = event.status === "running" || event.status === "waiting";
        if (active) stage = event.stage;
        state[event.stage] = { status: event.status, task: event.task };
        break;
      }
      case "project": ({ project, app, framework } = event); break;
      case "metrics": Object.assign(metrics, event.values); break;
      case "notice": notice = event.text; break;
      case "checkpoint": checkpoint = event.path; break;
      case "output": results.push(event.text); break;
    }
  }

  async function unmount() {
    const current = terminal;
    terminal = undefined;
    current?.unmount();
    await current?.waitUntilExit();
  }

  function resumeHint() {
    return (checkpoint ? `Checkpoint saved: ${clean(checkpoint)}` : "No checkpoint was confirmed for this run.") +
      "\nRun app-storyboard analyze again with the same project and options. Omit --full to resume.";
  }

  function interrupt() {
    if (interrupted || prompting) return;
    interrupted = true;
    clearInterval(timer);
    void unmount().finally(() => output.write(
      `\nInterrupted · ${analysisStages[stage]}\n${resumeHint()}\n`, () => process.exit(130)));
  }
  process.prependListener("SIGINT", interrupt);
  async function ask(question: Extract<AuthPrompt, { kind: "menu" | "input" }>) {
    choosing = true;
    auth.reset();
    try { return await auth.sink.ask(question, new AbortController().signal); }
    finally { choosing = false; }
  }

  async function nextAction(current: AnalysisSummary): Promise<AnalysisAction | undefined> {
    for (;;) {
      const choice = await ask({ kind: "menu", title: "Analysis actions", escape: "7", choices: [
        { value: "1", label: "Open storyboard" },
        ...visualOnly?[]:[{ value: "2", label: "Resume incomplete branches" },
        { value: "3", label: "Analyze another root" },
        { value: "4", label: "Re-analyze changed files" },
        { value: "5", label: "Change viewport" }],
        { value: "6", label: "View analysis report" },
        { value: "7", label: "Exit" },
      ] });
      if (choice === "1") {
        try {
          if (!current.viewer) {
            const viewer = await serveStoryboard(current.directory);
            current.viewer = { url: viewer.url, close: () => new Promise<void>((done) => viewer.server.close(() => done())) };
          }
          const open = promisify(execFile);
          const url = current.viewer.url;
          if (process.platform === "darwin") await open("open", [url]);
          else if (process.platform === "win32") await open("rundll32.exe", ["url.dll,FileProtocolHandler", url]);
          else await open("xdg-open", [url]);
        } catch { notice = "The storyboard browser could not be opened. Use the viewer address above."; }
        continue;
      }
      if (choice === "6") {
        report = true;
        await ask({ kind: "menu", title: "Analysis report", escape: "back", choices: [{ value: "back", label: "Back" }] });
        report = false;
        continue;
      }
      return choice === "2" ? "resume" : choice === "3" ? "another-root" :
        choice === "4" ? "changed-files" : choice === "5" ? "viewport" : undefined;
    }
  }

  try {
    let action: AnalysisAction | undefined = "initial";
    const selection: AnalysisSelection = {};
    while (action && !interrupted) {
      const step: AnalysisAction = action;
      finishedAt = undefined;
      since = performance.now();
      notice = undefined;
      for (const id of stages) state[id] = { status: "pending" };
      for (const key of Object.keys(metrics) as (keyof ProgressMetrics)[]) delete metrics[key];
      await summary?.viewer?.close();
      summary = undefined;
      summary = (await withAnalysisProgress({
      send,
      auth: auth.sink,
      async prompt(ask) {
        reportStage("auth", "waiting", "Waiting for login input");
        prompting = true;
        auth.reset();
        terminal?.rerender(frame());
        try {
          const answer = await ask();
          await terminal?.waitUntilRenderFlush();
          reportStage("auth", "running", "Resuming analysis");
          return answer;
        } finally { prompting = false; terminal?.rerender(frame()); }
      },
      }, () => run({ action: step, selection, ask }))) || undefined;
      if (interrupted || !summary) break;
      await terminal?.waitUntilRenderFlush();
      finishedAt = performance.now();
      action = await nextAction(summary);
    }
    if (interrupted) return;
    terminal?.rerender(frame());
    await terminal?.waitUntilRenderFlush();
    await unmount();
    const partial = summary?.partial ?? stages.some((id) => state[id].status === "partial");
    output.write(`${partial ? "Analysis saved with pending work" : "Analysis complete"} · ${elapsed(performance.now() - since)} elapsed\n`);
    if (metrics.files) {
      const { done, total, reused, requested } = metrics.files;
      output.write(`Source files: ${done}/${total} reviewed, ${reused} reused, ${done - reused} newly reviewed, ${requested} submitted\n`);
    }
    if (summary) {
      const { primary, percent, events, activity } = summary.report;
      output.write(`${primary.label}: ${primary.done}/${primary.total}${percent === null ? "" : ` (${percent}%)`} · ${activity.verifiedTransitions} transitions` +
        (events.total ? ` · Events verified: ${events.done}/${events.total}` : "") + "\n");
    } else if (metrics.screens?.rendered !== undefined) {
      output.write(`${metrics.screens.label ?? "Screens"}: ${metrics.screens.rendered} rendered, ${metrics.screens.failed} failed` +
        (metrics.reusedCaptures === undefined ? "\n" : `, ${metrics.reusedCaptures} captures reused\n`));
    }
    if (metrics.analysis) {
      const stats = Object.values(metrics.analysis.stages);
      output.write(`AI: ${stats.reduce((sum, item) => sum + item.aiCalls, 0)} calls, ${stats.reduce((sum, item) => sum + item.aiCacheHits, 0)} cache hits\n`);
    }
    if (partial) output.write(resumeHint() + "\n");
    if (notice) output.write(clean(notice) + "\n");
  } catch (error) {
    if (interrupted) return;
    if (error instanceof AuthenticationPromptError && error.exitCode === 130) {
      await unmount();
      output.write(`\nInterrupted · ${analysisStages[stage]}\n${resumeHint()}\n`);
      throw error;
    }
    send({ type: "stage", stage, status: "failed" });
    terminal?.rerender(frame());
    await unmount();
    output.write(`\nAnalysis failed · ${analysisStages[stage]}\n${resumeHint()}\n`);
    throw error;
  } finally {
    await summary?.viewer?.close();
    process.removeListener("SIGINT", interrupt);
    clearInterval(timer);
    if (!interrupted) for (const result of results) console.log(result);
  }
}
