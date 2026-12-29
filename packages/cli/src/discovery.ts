import { aiLimitError, analysisLog, countAnalysis, countDataReuse, recordUsage, reportProgress, reportStage, reserveAiCall } from "./progress.js";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { agentOutputSchema, discoveryDraftSchema, integrationDraftSchema, journeyDraftSchema, repairDraftSchema,
  sourceIntegrationDraftSchema } from "@app-storyboard/core/plan";
import { indexDataContracts } from "@app-storyboard/core/data-contracts";
import { coversDeclaredRoute, indexSourceRelations } from "@app-storyboard/core/source-relations";
import { overviewSchema } from "@app-storyboard/core/structure";
import type { DiscoveryDraft, IntegrationDraft, PlannedScenario, PlannedTarget, ProjectPlan } from "@app-storyboard/core/plan";
import { fingerprint, inventoryProject } from "./inventory.js";
import { groupParts, splitSource, verifyEvidence } from "./source-batches.js";
import type { SourcePart } from "./source-batches.js";
import { compileStructure } from "./application-structure.js";
import { executableScenario, prepareTransitionGraph } from "./transition-plan.js";
import { analysisEngineIdentity, openAnalysisCache, semanticInputKey } from "./analysis-cache.js";
import type { AnalysisCache } from "./analysis-cache.js";
import { affectedTargets, sourceImpact } from "./source-impact.js";
import { scopeFrontend } from "./frontend.js";
import { scenarioExecutionKey } from "./runtime-work.js";
import { modelInput } from "./private-input.js";
import { scopedTargetIds } from "./tab-scope.js";

const exec = promisify(execFile);
const skillFile = new URL("../skills/storyboard-discovery/SKILL.md", import.meta.url);
export const discoveryInstructions = () => readFile(skillFile, "utf8");
export const legacyDiscoverySkill = (skill: string) => skill.split("\n## CLI execution\n")[0].trimEnd() + "\n";
export const fileReviewInstructions = (skill: string) => skill.split("\n## Cross-file integration")[0].trimEnd() + "\n";
const relationshipInstructions = (skill: string) => legacyDiscoverySkill(skill).split("\n## Source wireframes")[0];

/** 엔진 갱신 후에도 같은 파일 검토 지침으로 얻은 인용은 현재 해시와 원문을 대조해 재사용한다. */
export function compatibleFileReviews(plan: ProjectPlan, skill: string) {
  const review = fileReviewInstructions(skill);
  const { skillHash, reviewSkillHash } = plan.inventory;
  return skillHash === fingerprint(skill) || skillHash === fingerprint(legacyDiscoverySkill(skill)) ||
    [fingerprint(review), fingerprint(review.replace("\n## Runtime plan\n\n", ""))].includes(reviewSkillHash ?? skillHash);
}

/** 구조화된 CLI 종료 이벤트만 신뢰한다. 모델의 답변, 도구 출력과 일반 로그에서 토큰 수를 추측하지 않는다. */
function turnUsage(stdout: string) {
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  for (const line of stdout.split("\n")) {
    let event: { type?: unknown; usage?: Record<string, unknown> };
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type !== "turn.completed" || !event.usage) continue;
    const { input_tokens: inputTokens, cached_input_tokens: cachedInputTokens, output_tokens: outputTokens } = event.usage;
    if (count(inputTokens) && count(cachedInputTokens) && count(outputTokens) && cachedInputTokens <= inputTokens) {
      return { inputTokens, cachedInputTokens, outputTokens };
    }
  }
}

/** 신뢰할 수 없는 소스를 프롬프트 데이터로 전달하고, 대상과 떨어진 빈 디렉터리에서 구조화 응답을 받는다. */
export async function askCodex(mode: Parameters<typeof agentOutputSchema>[0], skill: string, input: unknown, planning = false, sourceOnly = false, timeout = 180_000) {
  const blocked = aiLimitError();
  if (blocked) throw blocked;
  const work = await mkdtemp(join(tmpdir(), "storyboard-agent-"));
  try {
    const schema = join(work, "output-schema.json");
    const output = join(work, "output.json");
    await writeFile(schema, JSON.stringify(agentOutputSchema(mode)));
    const args = ["exec", "--json", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check",
      "--sandbox", "read-only", "--cd", work, "--output-schema", schema, "--output-last-message", output, "-"];
    const instructions = mode === "board" || mode === "goals" ? "" : sourceOnly && mode === "discover"
      ? "\n\nReview every supplied source or part before proposing targets. Copy files[].path (the review key) into the review's path and files[].sourcePath (the real filename) into evidence.file. Use a file-specific finding and one short verbatim quote."
      : mode === "source-integrate" ? ""
      : mode === "data" || mode === "preview"
      ? ""
      : mode === "overview"
      ? "\n\nApply the feature-tag and milestone rules in the skill. Use existing IDs. In milestones include only meaningful page-sized task states such as a distinct result, active session, or input step. Ordinary routes and source-backed detail transitions are already included by the viewer."
      : mode === "journey"
      ? "\n\nBuild ordered end-to-end user journeys for the supplied screen IDs, including paths that can't be replayed yet. Connect entry, input, state or store changes, and completion across components. Prioritize a complete feature outcome over opening or closing a panel. Treat going back, closing, and switching primary tabs as supporting. Reuse existing IDs. If source excerpts prove a user-visible state required by the journey that is missing in targets, add it with exact evidence and a known parent. Every step must give a verbatim source quote with a real filename and line. Omit relationships with no source support."
      : mode === "integrate"
      ? "\n\nReview each assigned entry using the cross-file integration instructions. Put only genuinely reviewed assigned IDs in reviewed. Return targets for missing destinations and transitions for real user events, using exact target IDs. When unresolved is nonempty, focus on those exact edges and solve their replay without changing endpoints. Preserve genuine unresolved edges with the missing precondition, locator or read in reason. Use scenario when the supplied source supports a replay, including intermediate clicks if required. Give a distinct positive assertion on every step and make the final target ID the destination of the transition. Include exact source evidence for each flow entry and for the event. Keep working selectors from supplied scenarios where applicable."
      : planning
      ? "\n\nThis pass plans runtime entry for the supplied targets across source files already reviewed. Return files: []. Prioritize the IDs in targets, using their ancestors and the numbered source excerpts. Reuse exact known IDs. For a concrete route missing a positive assertion, return the same target with a source-backed assertion. For UI states and overlays, return a complete ordered sequence including intermediate interactions unless a direct starting URL is supported by the router. Every step needs a distinctive positive assertion. Use valid Playwright locator syntax (role=button[name=\"Label\"], with no exact attribute). Avoid previews, test-only routes and interactions that need unavailable state, writes, browser injection or fabricated data. Report other dependencies only if supported by the source."
      : mode === "discover"
      ? "\n\nReview every supplied source or part before proposing targets. Copy files[].path (the review key) into the review's path and files[].sourcePath (the real filename) into evidence.file. Each review needs one exact quoted substring of a numbered source line and a short file-specific finding. Keep findings concise."
      : "\n\nUse valid Playwright locator syntax (role=button[name=\"Label\"], with no exact attribute). If only one assertion failed, retain the other distinctive assertions of the destination and adjust the failed assertion with source or runtime evidence. Preserve the target and keep a positive destination condition. For missing sessions, SDKs, fixtures or unsupported controls, omit the replacement unless the source supports a safe alternative.";
    const prompt = `${skill}${instructions}\n\nMode: ${mode}\nInput data:\n${modelInput(input)}`;
    const stage = mode === "data" ? "data" : mode === "preview" || mode === "repair" ? "render" : undefined;
    reserveAiCall();
    const call = exec(process.env.APP_STORYBOARD_CODEX || "codex", args, { timeout, maxBuffer: 24 * 1024 * 1024 });
    call.child.stdin?.on("error", () => undefined);
    const callStage = countAnalysis("call", [], Buffer.byteLength(prompt), stage);
    call.child.stdin?.end(prompt);
    try {
      const { stdout } = await call;
      const usage = callStage && turnUsage(stdout);
      if (callStage && usage) recordUsage(callStage, usage);
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { killed?: boolean; stderr?: string };
      if (failure.code === "ENOENT") throw new Error("Codex executable is unavailable. Install and sign in to Codex to use discovery.");
      if (failure.stderr?.includes("invalid_json_schema")) throw new Error("Codex rejected the structured-output schema.");
      if (failure.stderr?.match(/(?:401 Unauthorized|authentication required|not logged in)/i)) {
        throw new Error("Codex authentication is required.");
      }
      if (failure.killed) countAnalysis("timeout", [], 0, callStage);
      throw new Error(failure.killed ? "Codex exceeded the discovery time limit." : "Codex did not finish. Check its connectivity.");
    }
    return JSON.parse(await readFile(output, "utf8")) as unknown;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function hasPositiveCondition(value: { visible: string[]; text: string[] }) {
  return [...value.visible, ...value.text].some((part) => part.trim());
}

/** 후보와 상위 화면의 인용문 주변을 원본 줄 번호와 함께 전달한다. 큰 파일은 필요한 부분만 가져온다. */
function flowSources(batch: PlannedTarget[], known: ReadonlyMap<string, PlannedTarget>, parts: ReadonlyMap<string, SourcePart[]>) {
  const seen = new Set<string>();
  const nearby = new Map<string, Set<number>>();
  for (const target of batch) {
    let entry: PlannedTarget | undefined = target;
    while (entry && !seen.has(entry.id)) {
      seen.add(entry.id);
      for (const { file, line } of entry.evidence) {
        const lines = nearby.get(file) ?? new Set<number>();
        lines.add(line);
        nearby.set(file, lines);
      }
      entry = entry.parentId ? known.get(entry.parentId) : undefined;
    }
  }
  let remaining = 135_000;
  const sources: SourcePart[] = [];
  for (const [path, evidenceLines] of nearby) {
    const source = parts.get(path)?.flatMap(({ lines }) => lines) ?? [];
    const numbered = source.length <= 160 ? source : source.filter(({ line }) =>
      [...evidenceLines].some((evidence) => Math.abs(line - evidence) <= 32));
    const lines: SourcePart["lines"] = [];
    const before = remaining;
    for (const entry of numbered) {
      const size = Buffer.byteLength(entry.text) + 10;
      if (remaining < size) break;
      remaining -= size;
      lines.push(entry);
    }
    if (lines.length) sources.push({ id: path, path, lines, bytes: before - remaining });
  }
  return sources;
}

/** 한 진입점의 JSX와 내부 의존성을 따라가며 관련 원문을 우선 제공한다. */
export function integrationSources(entry: PlannedTarget[], parts: ReadonlyMap<string, SourcePart[]>,
  dependencies: ReadonlyMap<string, string[]>, additional: readonly string[] = [], maxBytes = 125_000,
  routes?: ReturnType<typeof indexSourceRelations>["routeSources"], primaryCount = 1) {
  const excerpts = flowSources(entry, new Map(), parts);
  const stem = (path: string) => path.split("/").at(-1)!.replace(/\.[^.]+$/, "");
  const jsxNames = (text: string) => [...text.matchAll(/<([A-Z][\w$]*)\b/g)].map((match) => match[1]);
  const boundaries = new Map<string, Set<string>>();
  for (const target of entry) {
    const route = target.path && routes?.get(target.path);
    if (!route) continue;
    const components = boundaries.get(route.declaration) ?? new Set<string>();
    for (const component of route.components) if (component !== route.declaration) components.add(component);
    boundaries.set(route.declaration, components);
  }
  const isRouter = (path: string) => boundaries.has(path) || /(?:\/router\/|\bAppRouter\.)/.test(path);
  const words = new Set(entry.flatMap(({ evidence }) => evidence.flatMap(({ file, line }) =>
    (parts.get(file) ?? []).flatMap((part) => part.lines.filter((value) => Math.abs(value.line - line) <= (boundaries.has(file) ? 0 : 4))
      .flatMap(({ text }) => jsxNames(text))))));
  const named = [...parts.keys()].filter((path) => words.has(stem(path)));
  const excerptsByPath = new Map(excerpts.map((part) => [part.path, part]));
  const files = new Map<string, SourcePart>();
  const entryFiles = excerpts.map(({ path }) => path);
  const scoped = [...boundaries.values()].flatMap((components) => [...components]);
  const primary = new Set(entry.slice(0, primaryCount).flatMap((target) => {
    const route = target.path && routes?.get(target.path);
    return route ? [...(route.entryComponents.length ? route.entryComponents : route.components.slice(0, 1)),
      route.declaration] : target.evidence.map(({ file }) => file);
  }));
  const queue = [...new Set([...primary, ...entryFiles.filter(isRouter), ...additional, ...scoped, ...named, ...entryFiles])]
    .filter((path) => parts.has(path)).map((path) => ({ path, depth: 0 }));
  const seen = new Set<string>();
  let remaining = maxBytes;
  while (queue.length && remaining >= 1500) {
    const { path, depth } = queue.shift()!;
    if (seen.has(path) || depth > 4 || !/\.(?:[cm]?[jt]sx?|html|vue|svelte|astro)$/.test(path) ||
      /(?:^|\/)(?:tests?|generated|fixtures)\//i.test(path)) continue;
    seen.add(path);
    const lines = parts.get(path)?.flatMap((part) => part.lines) ?? [];
    const rendered = new Set(lines.flatMap(({ text }) => jsxNames(text)));
    const dependency = dependencies.get(path) ?? [];
    const router = isRouter(path);
    const linked = dependency.filter((file) => rendered.has(stem(file)));
    if (!router) {
      // 페이지가 렌더링하는 기능용 자식과 조회 경계에 문맥을 우선 배정한다.
      const feature = stem(path).replace(/(?:Page|Screen|View)$/i, "");
      const essential = dependency.filter((file) => linked.includes(file) &&
        (lines.length <= 80 || stem(file).startsWith(feature) || /(?:Card|Detail|Popup|Dialog|Sheet)$/.test(stem(file))) ||
        /(?:\/api\/|Api\.[cm]?[jt]s$|\/hooks\/use)/.test(file) && depth <= 1);
      const priority = (file: string) => linked.includes(file) ? 0 :
        /(?:^|\/)hooks\//.test(file) ? 1 : 2;
      const pending = essential.sort((a, b) => priority(a) - priority(b)).map((file) => ({ path: file, depth: depth + 1 }));
      if (depth <= 1) {
        const next = queue.findIndex(({ path }) => !primary.has(path));
        queue.splice(next === -1 ? queue.length : next, 0, ...pending);
      }
      else queue.push(...pending);
      queue.push(...dependency.filter((file) => !essential.includes(file)).map((file) => ({ path: file, depth: depth + 1 })));
    } else if (!boundaries.has(path) && !named.length) {
      queue.push(...linked.map((file) => ({ path: file, depth: depth + 1 })));
    }
    const size = parts.get(path)?.reduce((total, part) => total + part.bytes, 0) ?? 0;
    if (router || size > Math.min(remaining, 72_000)) {
      const excerpt = excerptsByPath.get(path) ?? (primary.has(path) ? parts.get(path)?.[0] : undefined);
      if (excerpt && excerpt.bytes < remaining - (primary.has(path) && !router ? 1500 : 0)) {
        files.set(path, excerpt);
        remaining -= excerpt.bytes;
      } else if (primary.has(path) && !router) {
        const prioritized = lines.filter(({ text }) => /\b(?:return|on[A-Z]\w*|useState|useReducer|navigate|dispatch)\b|<[A-Z]/.test(text));
        const anchors = new Set(prioritized.map(({ line }) => line));
        const selected: SourcePart["lines"] = [];
        let bytes = 0;
        for (const line of lines) {
          if (![-2, -1, 0, 1, 2].some((offset) => anchors.has(line.line + offset))) continue;
          const size = Buffer.byteLength(line.text) + 10;
          if (bytes + size > Math.min(remaining - 1500, 22_000)) break;
          selected.push(line);
          bytes += size;
        }
        if (selected.length) { files.set(path, { id: path, path, lines: selected, bytes }); remaining -= bytes; }
      }
      continue;
    }
    if (!lines.length) continue;
    files.set(path, { id: path, path, lines, bytes: size });
    remaining -= size;
  }
  return [...files.values()];
}

/** 큰 진입 파일과 직접 렌더링되는 자식이 첫 입력에 다 들어가지 않으면 별도 검토 작업으로 보존한다. */
function integrationWork(scope: PlannedTarget[], related: PlannedTarget[], parts: ReadonlyMap<string, SourcePart[]>,
  index: ReturnType<typeof indexSourceRelations>) {
  const base = integrationSources([...scope, ...related], parts, index.dependencies, [], 32_000, index.routeSources, scope.length);
  const roots = new Set(scope.flatMap(({ path, evidence }) => {
    const route = path && index.routeSources.get(path);
    return route ? route.entryComponents.length ? route.entryComponents : route.components.slice(0, 1) : evidence.map(({ file }) => file);
  }));
  const required = new Set(roots);
  for (const file of roots) {
    const names = new Set((parts.get(file) ?? []).flatMap(({ lines }) => lines.flatMap(({ text }) =>
      [...text.matchAll(/<([A-Z][\w$]*)\b/g)].map((match) => match[1]))));
    for (const dependency of index.dependencies.get(file) ?? []) {
      if (names.has(dependency.split("/").at(-1)!.replace(/\.[^.]+$/, ""))) required.add(dependency);
    }
  }
  const covered = new Map(base.map(({ path, lines }) => [path, new Set(lines.map(({ line, text }) => JSON.stringify([line, text])))]));
  const missing = [...required].flatMap((path) => (parts.get(path) ?? []).flatMap((part) => {
    const lines = part.lines.filter(({ line, text }) => !covered.get(path)?.has(JSON.stringify([line, text])));
    return lines.length ? [{ ...part, lines }] : [];
  }));
  const context = flowSources(scope, new Map(), parts).filter(({ path }) => roots.has(path) ||
    scope.some((target) => target.path && index.routeSources.get(target.path)?.declaration === path));
  const work = [base];
  let batch = new Map<string, SourcePart>();
  let bytes = 0;
  // 여러 작은 자식 파일은 하나의 작업에 묶고, 큰 파일은 원본 줄 번호를 보존해 나눈다.
  function save() {
    if (!batch.size) return;
    let anchorBytes = 0;
    for (const part of context) {
      const existing = batch.get(part.path);
      const recorded = new Set(existing?.lines.map(({ line, text }) => JSON.stringify([line, text])) ?? []);
      const anchors = new Set(scope.flatMap(({ evidence }) => evidence.filter(({ file }) => file === part.path).map(({ line }) => line)));
      const supporting = part.lines.filter(({ line }) => [...anchors].some((anchor) => Math.abs(anchor - line) <= 10));
      for (const line of supporting) {
        const key = JSON.stringify([line.line, line.text]);
        const size = Buffer.byteLength(line.text) + 10;
        if (recorded.has(key) || anchorBytes + size > 6_000) continue;
        recorded.add(key);
        anchorBytes += size;
        const item = batch.get(part.path) ?? { ...part, lines: [], bytes: 0 };
        item.lines.push(line);
        item.bytes += size;
        batch.set(part.path, item);
      }
    }
    work.push([...batch.values()].map((part) => ({ ...part, lines: part.lines.sort((a, b) => a.line - b.line) })));
    batch = new Map();
    bytes = 0;
  }
  for (const part of missing) for (const line of part.lines) {
    const size = Buffer.byteLength(line.text) + 10;
    if (bytes + size > 24_000) save();
    const item = batch.get(part.path) ?? { ...part, lines: [], bytes: 0 };
    item.lines.push(line);
    item.bytes += size;
    batch.set(part.path, item);
    bytes += size;
  }
  save();
  return work;
}

/** 후보 설명이나 외부 분기 메타데이터가 달라져도 이미 시간 초과된 동일 원문 묶음은 작게 재개한다. */
export function relationshipPartitionTimeoutKey(files: SourcePart[], scope: PlannedTarget[]) {
  return "partition-timeout-" + fingerprint(semanticInputKey([
    scope.map(({ id, path }) => [id, path]),
    files.map(({ path, lines }) => [path, lines.map(({ line, text }) => [line, text])]),
  ]));
}

/** 같은 입력이 제한 시간을 초과하면 원문과 진입점 인용을 보존한 더 작은 작업으로 나눈다. */
export function splitRelationshipWork(files: SourcePart[], scope: PlannedTarget[]) {
  const total = files.reduce((sum, part) => sum + part.bytes, 0);
  if (total < 12_000) return [];
  const halves: SourcePart[][] = [[], []];
  let bytes = 0;
  for (const part of files) for (const line of part.lines) {
    const index = bytes < total / 2 ? 0 : 1;
    const size = Buffer.byteLength(line.text) + 10;
    let item = halves[index].find(({ path }) => path === part.path);
    if (!item) { item = { ...part, lines: [], bytes: 0 }; halves[index].push(item); }
    item.lines.push(line);
    item.bytes += size;
    bytes += size;
  }
  if (halves.some((half) => !half.length)) return [];
  for (const half of halves) {
    let anchors = 0;
    for (const part of files) {
      const exact = scope.flatMap(({ evidence }) => evidence.filter(({ file }) => file === part.path).map(({ line }) => line));
      for (const line of part.lines) {
        if (!exact.some((anchor) => Math.abs(anchor - line.line) <= 2)) continue;
        const size = Buffer.byteLength(line.text) + 10;
        if (anchors + size > 4_000) continue;
        let item = half.find(({ path }) => path === part.path);
        if (!item) { item = { ...part, lines: [], bytes: 0 }; half.push(item); }
        if (item.lines.some((entry) => entry.line === line.line && entry.text === line.text)) continue;
        item.lines.push(line);
        item.bytes += size;
        anchors += size;
      }
      half.find(({ path }) => path === part.path)?.lines.sort((a, b) => a.line - b.line);
    }
  }
  return halves.every((half) => half.reduce((sum, part) => sum + part.bytes, 0) < total * .85) ? halves : [];
}

/** 통합 응답의 대상과 각 흐름 근거를 실제로 전달한 원문에 맞춰 검증한다. */
export function acceptIntegration(answer: IntegrationDraft, files: SourcePart[], scope: PlannedTarget[], known: Map<string, PlannedTarget>) {
  const numbered = new Map(files.map(({ path, lines }) => [path, lines]));
  const verify = (item: PlannedTarget["evidence"][number]) => verifyEvidence(item, numbered.get(item.file) ?? []);
  const expected = new Set(scope.map(({ id }) => id));
  const reviewed = [...new Set(answer.reviewed.filter((id) => expected.has(id) &&
    known.get(id)?.evidence.some((item) => verify(item))))];
  const rooted = (id: string): boolean => {
    const seen = new Set<string>();
    for (let target = known.get(id); target && !seen.has(target.id); target = known.get(target.parentId ?? "")) {
      if (expected.has(target.id)) return true;
      seen.add(target.id);
    }
    return false;
  };
  const incoming = answer.targets.flatMap((target) => {
    if (known.has(target.id) || !target.parentId) return [];
    const evidence = target.evidence.flatMap((item) => verify(item) ?? []);
    return evidence.length && target.id.trim() && target.title.trim() ? [{ ...target, evidence }] : [];
  });
  for (let waiting = incoming; waiting.length;) {
    const next = waiting.filter((target) => {
      if (!rooted(target.parentId!)) return true;
      if (!known.has(target.id)) known.set(target.id, target);
      return false;
    });
    if (next.length === waiting.length) break;
    waiting = next;
  }
  const transitions = answer.transitions.flatMap((edge) => {
    if (!rooted(edge.from) || !known.has(edge.to) || edge.from === edge.to || !edge.label.trim()) return [];
    const evidence = edge.evidence.flatMap((item) => verify(item) ?? []);
    const flow = edge.flow.flatMap((step) => {
      const verified = verify(step.evidence);
      return verified && step.name.trim() ? [{ ...step, evidence: verified }] : [];
    });
    return evidence.length && flow.length ? [{ ...edge, evidence, flow }] : [];
  });
  return { reviewed, transitions };
}

type DiscoveryOptions = {
  jobs: number;
  maxBatches?: number;
  resume?: ProjectPlan;
  cached?: ProjectPlan;
  legacy?: ProjectPlan;
  cache?: AnalysisCache;
  appDirectory?: string;
  inventory?: Awaited<ReturnType<typeof inventoryProject>>;
  focus?: string[];
  scope?: string[];
  sourceIndex?: ReturnType<typeof indexSourceRelations>;
  runtimeFeedback?: boolean;
  sourceOnly?: boolean;
  checkpoint: (plan: ProjectPlan) => Promise<void>;
};

/** 현재 해시와 인용문을 확인해 검토한 부분만 재사용하고, 나머지 소스는 묶음 단위로 검증한다. */
export async function discoverProject(projectPath: string, outputDirectory: string, options: DiscoveryOptions): Promise<ProjectPlan> {
  reportStage("source", "running", "Index source files and validate saved reviews");
  const root = await realpath(projectPath);
  const skill = await readFile(skillFile, "utf8");
  const skillHash = fingerprint(skill);
  const reviewSkill = fileReviewInstructions(skill);
  const sourceSkill = legacyDiscoverySkill(skill);
  const wireframeSkill = sourceSkill.split("\n## Runtime plan")[0] + "\n\n## Source wireframes" + sourceSkill.split("\n## Source wireframes")[1];
  const relationSkill = options.sourceOnly ? wireframeSkill : relationshipInstructions(skill);
  const reviewSkillHash = fingerprint(options.sourceOnly ? wireframeSkill : reviewSkill);
  const engine = options.cache?.engine ?? await analysisEngineIdentity("source");
  const relationshipMemoEngine = fingerprint(JSON.stringify([await analysisEngineIdentity("relationships"), relationSkill,
    acceptIntegration.toString(), options.sourceOnly ?? false]));
  const relationshipEngine = fingerprint(JSON.stringify([relationshipMemoEngine,
    integrationSources.toString(), integrationWork.toString(), splitRelationshipWork.toString(), integrationInput.toString()]));
  const relationshipCache = options.cache && await openAnalysisCache(outputDirectory, root,
    { phase: "relationships", appDirectory: options.appDirectory ?? root, sourceOnly: options.sourceOnly ?? false }, options.cache.full, relationshipMemoEngine);
  const inventory = options.inventory ?? await inventoryProject(root, outputDirectory);
  if (options.resume && options.resume.projectPath !== root) throw new Error("The discovery checkpoint belongs to a different project.");
  const legacy = options.legacy && options.legacy.projectPath === root && !options.legacy.inventory.engine &&
    options.legacy.inventory.skillHash === fingerprint(legacyDiscoverySkill(skill)) ? options.legacy : undefined;
  const candidate = options.resume ?? options.cached ?? legacy;
  const previous = candidate && (options.sourceOnly ? candidate.inventory.reviewSkillHash === reviewSkillHash :
    compatibleFileReviews(candidate, skill)) ? candidate : undefined;
  const oldFiles = new Map(previous?.inventory.files.map((file) => [file.path, file]));
  const partsByFile = new Map(inventory.sources.map((source) => [source.file.path, splitSource(source)]));
  const sourceIndex = options.sourceIndex ?? indexSourceRelations(root, inventory.files.filter(({ status, hash }) => status !== "excluded" || hash).map(({ path }) => path),
    { wireframes: options.sourceOnly, appDirectory: options.appDirectory });
  const dependencies = Object.fromEntries(sourceIndex.dependencies);
  const baseline = [options.resume, options.cached].find((plan) => plan?.structure &&
    (plan.inventory.relationshipEngine === relationshipEngine ||
      !plan.inventory.relationshipEngine && plan.inventory.engine === engine && plan.inventory.skillHash === skillHash) &&
    (plan.inventory.analysisMode ?? (plan.structure.relationshipAnalysis?.evidence ? "source" : "runtime")) ===
      (options.sourceOnly ? "source" : "runtime")) ?? legacy;
  const comparable = previous && !previous.inventory.engine ? inventory.files.filter(({ status }) => status !== "excluded") : inventory.files;
  const impact = baseline && sourceImpact(baseline.inventory.files, comparable, baseline.structure?.files, dependencies);
  const dirty = baseline && impact ? affectedTargets(baseline.targets, baseline.structure, impact, sourceIndex.routeSources) : new Set<string>();
  const changed = previous ? sourceImpact(previous.inventory.files, comparable).changed : new Set<string>();
  const integrationTargets = new Set(baseline?.inventory.integrationTargets ?? []);
  // 전체 라우터 인덱스는 유지하고, 정적으로 연결된 Root와 공유 의존성에 파일 검토 예산을 우선 배정한다.
  const sourceNavigation = sourceIndex.navigation.length ? sourceIndex.navigation :
    [...sourceIndex.declaredRoutes.values()].filter(({ path }) => !/[:*]/.test(path)).map(({ path, evidence }) => ({ path, label: path, evidence }));
  const rootReviewFiles: Record<string, string[]> = {};
  const requestedRoots = sourceNavigation.filter(({ path, label }) => options.scope?.some((value) =>
    [path.toLowerCase(), label.toLowerCase()].includes(value.toLowerCase())));
  const declarations = new Set([...sourceIndex.routeSources.values()].map(({ declaration }) => declaration));
  for (const { path } of sourceNavigation) {
    const own = sourceIndex.routeSources.get(path);
    if (!own?.components.length) continue;
    const owned = scopedTargetIds(previous?.targets ?? [], sourceNavigation, [path], baseline?.structure?.transitions);
    const branch = (previous?.targets ?? []).filter(({ id }) => owned.has(id));
    const branchPaths = new Set(branch.flatMap(({ path }) => path ?? []));
    const routes = [...sourceIndex.routeSources].filter(([route]) => branchPaths.has(route) || route === path ||
      path !== "/" && route.startsWith(path + "/") && !sourceNavigation.some((other) => other.path !== path &&
        (route === other.path || route.startsWith(other.path + "/"))));
    const files = new Set(routes.flatMap(([, { declaration, components }]) => [declaration, ...components]));
    for (const target of branch) if (target.path !== path || !own.entryComponents.length) for (const evidence of target.evidence) files.add(evidence.file);
    const ownEntries = new Set(routes.flatMap(([, route]) => route.entryComponents));
    const foreignEntries = new Set(sourceNavigation.filter((other) => other.path !== path)
      .flatMap((other) => sourceIndex.routeSources.get(other.path)?.entryComponents ?? []).filter((file) => !ownEntries.has(file)));
    const shared = new Set(sourceNavigation.filter((other) => other.path !== path)
      .flatMap((other) => sourceIndex.routeSources.get(other.path)?.components ?? []));
    for (const file of files) if (!declarations.has(file)) for (const dependency of sourceIndex.dependencies.get(file) ?? []) {
      if (!foreignEntries.has(dependency) || !shared.has(file)) files.add(dependency);
    }
    rootReviewFiles[path] = [...files].sort();
  }
  const selectedReviewFiles = options.scope?.length && requestedRoots.length === options.scope.length &&
    requestedRoots.every(({ path }) => rootReviewFiles[path]) ?
    new Set(requestedRoots.flatMap(({ path }) => rootReviewFiles[path])) : undefined;
  if (impact) analysisLog(`Source changes: ${impact.added.length} added, ${impact.modified.length} modified, ${impact.removed.length} removed.`);
  const parts = [...partsByFile.values()].flat();
  const targets = new Map<string, PlannedTarget>();
  const scenarios = new Map<string, PlannedScenario>();
  const fixtures = new Map<string, ProjectPlan["fixtures"][number]>();
  const diagnostics: string[] = [];
  let app = previous?.app ?? { summary: "", stack: [], devScript: null };

  for (const { file } of inventory.sources) {
    const cached = oldFiles.get(file.path);
    if (!cached || !file.hash || file.hash !== cached.hash) continue;
    const fileParts = partsByFile.get(file.path)!;
    const reviews = cached.reviewedParts ?? (fileParts.length === 1 && cached.status === "analyzed" && cached.summary && cached.evidence
      ? [{ id: file.path, summary: cached.summary, evidence: cached.evidence }] : []);
    const byId = new Map(reviews.map((review) => [review.id, review]));
    for (const part of fileParts) {
      const review = byId.get(part.id);
      const evidence = review?.evidence.file === part.path ? verifyEvidence(review.evidence, part.lines) : undefined;
      if (review?.summary.trim() && evidence) part.review = { ...review, evidence };
    }
  }
  function currentEvidence(item: PlannedTarget["evidence"][number]) {
    return partsByFile.get(item.file)?.map(({ lines }) => verifyEvidence(item, lines)).find(Boolean);
  }
  for (const target of previous?.targets ?? []) {
    if (target.evidence.some(({ file }) => changed.has(file)) || integrationTargets.has(target.id) && dirty.has(target.id)) continue;
    const evidence = target.evidence.flatMap((item) => currentEvidence(item) ?? []);
    if (evidence.length && evidence.length === target.evidence.length) targets.set(target.id, { ...target, evidence });
  }
  for (const scenario of options.sourceOnly ? [] : previous?.scenarios ?? []) {
    const entry = baseline?.targets.find(({ path, kind }) => kind === "route" && path === scenario.startUrl);
    if ((!entry || !dirty.has(entry.id)) && !scenario.steps.some(({ targetId }) => dirty.has(targetId)) &&
        executableScenario(scenario, targets)) scenarios.set(scenario.id, scenario);
  }
  for (const fixture of options.sourceOnly ? [] : previous?.fixtures ?? []) {
    const source = currentEvidence(fixture.source);
    if (source && targets.has(fixture.targetId)) fixtures.set(JSON.stringify({ ...fixture, source }), { ...fixture, source });
  }

  function snapshot(): ProjectPlan {
    for (const { file } of inventory.sources) {
      const fileParts = partsByFile.get(file.path)!;
      const reviews = fileParts.flatMap(({ review }) => review ?? []);
      file.reviewedParts = fileParts.length > 1 ? reviews : undefined;
      if (reviews.length === fileParts.length) {
        Object.assign(file, { status: "analyzed", reason: undefined, summary: reviews[0].summary, evidence: reviews[0].evidence });
      }
    }
    return { schemaVersion: 1, projectPath: root, app, inventory: { skillHash, reviewSkillHash, fingerprint: inventory.fingerprint, files: inventory.files,
      engine, relationshipEngine, rootReviewFiles, integrationTargets: [...integrationTargets].filter((id) => targets.has(id)), analysisMode: options.sourceOnly ? "source" : "runtime" },
      targets: [...targets.values()], scenarios: [...scenarios.values()].filter((scenario) => executableScenario(scenario, targets)),
      fixtures: [...fixtures.values()].filter(({ targetId }) => targets.has(targetId)), diagnostics: [...diagnostics] };
  }

  function merge(batch: SourcePart[], answer: DiscoveryDraft, planning = false) {
    app = { summary: app.summary || answer.app.summary, devScript: app.devScript ?? answer.app.devScript,
      stack: [...new Set([...app.stack, ...answer.app.stack])] };
    const reviews = new Map(answer.files.map((review) => [review.path, review]));
    const supplied = new Map<string, SourcePart["lines"]>();
    for (const part of batch) {
      const lines = supplied.get(part.path) ?? [];
      supplied.set(part.path, [...lines, ...part.lines]);
      const review = reviews.get(part.id);
      const evidence = review?.evidence.file === part.path ? verifyEvidence(review.evidence, part.lines) : undefined;
      if (!planning && review?.summary.trim() && evidence) part.review = { id: part.id, summary: review.summary, evidence };
    }
    const checked = (item: PlannedTarget["evidence"][number]) => verifyEvidence(item, supplied.get(item.file) ?? []);
    for (const target of answer.targets) {
      const evidence = target.evidence.flatMap((item) => checked(item) ?? []);
      if (!target.id.trim() || !target.title.trim() || !evidence.length) continue;
      const existing = targets.get(target.id);
      const expect = planning && existing && !hasPositiveCondition(existing.expect) ? target.expect : (existing ?? target).expect;
      targets.set(target.id, { ...(existing ?? target), expect, evidence: [...new Map([...(existing?.evidence ?? []), ...evidence]
        .map((item) => [JSON.stringify(item), item])).values()] });
    }
    for (const scenario of options.sourceOnly ? [] : answer.scenarios) {
      const existing = scenarios.get(scenario.id);
      if (!existing || planning && !executableScenario(existing, targets)) scenarios.set(scenario.id, scenario);
    }
    for (const fixture of options.sourceOnly ? [] : answer.fixtures) {
      const source = checked(fixture.source);
      if (source) fixtures.set(JSON.stringify({ ...fixture, source }), { ...fixture, source });
    }
  }

  if (!parts.length) diagnostics.push("No eligible source files were found.");
  async function checkpointFileReviews() {
    const next = snapshot();
    // 관계 통합이 끝난 항목은 파일 검토를 다시 시작하는 동안에도 다음 실행에서 복원할 수 있게 보관한다.
    if (baseline?.structure && baseline.inventory.fingerprint === next.inventory.fingerprint) {
      next.structure = baseline.structure;
      next.journeys = baseline.journeys;
    }
    await options.checkpoint(next);
  }
  await checkpointFileReviews();
  const reused = inventory.files.filter(({ status }) => status === "analyzed").length;
  if (reused) analysisLog(`Reused verified reviews for ${reused} unchanged files.`);
  const filePaths = inventory.sources.map(({ file }) => file.path);
  const requestedFiles = new Set<string>();
  const reportFiles = (done: number) => reportProgress({ type: "metrics", values: {
    files: { done, total: filePaths.length, reused, requested: requestedFiles.size },
    screens: { discovered: [...targets.values()].filter(({ kind }) => kind !== "component").length },
  } });
  reportFiles(reused);
  let submitted = 0;
  let stop = false;
  // 이미 시작한 병렬 요청의 정상 응답은 반영하고, 거절된 요청은 실패 재시도나 시간 초과 분할 대상으로 보내지 않는다.
  function stoppedByLimit(error: unknown, messages = diagnostics) {
    const limit = aiLimitError();
    if (!limit || error !== limit) return false;
    stop = true;
    if (!messages.includes(limit.message)) messages.push(limit.message);
    return true;
  }
  // 시간 제한에 걸린 파일 묶음은 더 작게 나눠 같은 요청을 반복하지 않는다.
  const ceilings = previous?.diagnostics.some((message) => message.includes("Codex exceeded the discovery time limit.")) ?
    [2, 1] : [30, 10, 4, 1];
  const budget = options.maxBatches ?? Infinity;
  for (const [round, maxFiles] of ceilings.entries()) {
    const groups = groupParts(parts.filter((part) => !part.review && (!selectedReviewFiles || selectedReviewFiles.has(part.path))), maxFiles).slice(0, budget - submitted);
    for (let index = 0; index < groups.length && !stop; index += options.jobs) {
      const wave = groups.slice(index, index + options.jobs);
      reportStage("source", "running", "Review source batches");
      for (const batch of wave) for (const { path } of batch) requestedFiles.add(path);
      reportProgress({ type: "metrics", values: { batches: { round: round + 1, first: index + 1,
        last: index + wave.length, total: groups.length } } });
      reportFiles(inventory.files.filter(({ status }) => status === "analyzed").length);
      const knownTargets = [...targets.values()].slice(0, 100).map(({ id, path, title }) => ({ id, path, title }));
      const results = await Promise.allSettled(wave.map((batch, offset) => {
        countAnalysis("batch", batch.map(({ path }) => path));
        analysisLog(`Discovering source batch ${index + offset + 1}/${groups.length} (pass ${round + 1}, ${batch.length} source parts).`);
        return askCodex("discover", options.sourceOnly ? wireframeSkill : reviewSkill,
          { project: app, inventory: filePaths.slice(0, 600), knownTargets,
          dependencies: Object.fromEntries(batch.map(({ path }) => [path, sourceIndex.dependencies.get(path) ?? []])),
          files: batch.map(({ id, path, lines }) => ({ path: id, sourcePath: path,
            content: lines.map(({ line, text }) => `${line}\t${text}`).join("\n") })),
        }, false, options.sourceOnly).then((response) => discoveryDraftSchema.parse(response));
      }));
      for (const [offset, result] of results.entries()) {
        if (result.status === "fulfilled") {
          merge(wave[offset], result.value);
          continue;
        }
        const error: unknown = result.reason;
        if (stoppedByLimit(error)) continue;
        const detail = error instanceof Error && /^(Codex executable|Codex did not|Codex exceeded|Codex rejected|Codex authentication)/.test(error.message)
          ? error.message : "Codex returned unusable structured analysis.";
        diagnostics.push(`Pass ${round + 1}, batch ${index + offset + 1}: ${detail}`);
        if (/^Codex (executable|rejected|authentication)/.test(detail)) stop = true;
      }
      submitted += wave.length;
      await checkpointFileReviews();
      const analyzed = inventory.files.filter(({ status }) => status === "analyzed").length;
      reportFiles(analyzed);
      analysisLog(`Verified ${analyzed}/${filePaths.length} readable source files.`);
    }
    if (stop || submitted >= budget) break;
  }

  for (const { file } of inventory.sources) {
    const missing = partsByFile.get(file.path)!.filter((part) => !part.review);
    if (missing.length) file.reason = selectedReviewFiles && !selectedReviewFiles.has(file.path) ? "Deferred outside the selected root" : stop ? "Discovery could not continue"
      : submitted >= budget ? "Discovery batch budget reached"
      : `Missing verified review for ${missing.length} source part(s) after retries`;
  }
  const reviewed = snapshot();
  const pending = inventory.files.filter(({ status }) => status === "unanalyzed").length;
  const sourcePending = inventory.files.filter(({ status, path }) => status === "unanalyzed" &&
    (!selectedReviewFiles || selectedReviewFiles.has(path))).length;
  reportStage("source", sourcePending ? "partial" : requestedFiles.size ? "done" : reused ? "reused" : "skipped");
  reportStage("relationships", "running", "Find entry screens and build their hierarchy");
  const resumingJourneys = previous?.inventory.fingerprint === reviewed.inventory.fingerprint && !!previous.journeys?.length;
  if (!options.sourceOnly && !options.runtimeFeedback && !pending && !stop && submitted < budget && !resumingJourneys) {
    const planned = new Set(reviewed.scenarios.flatMap(({ steps }) => steps.map(({ targetId }) => targetId)));
    const gaps = reviewed.targets.filter((target) => target.kind !== "component" && !planned.has(target.id) &&
      (target.kind !== "route" || !target.path || !hasPositiveCondition(target.expect)));
    const size = 8;
    for (let index = 0; index < gaps.length && submitted < budget && !stop; index += options.jobs * size) {
      const batches = [];
      for (let offset = index; offset < gaps.length && batches.length < Math.min(options.jobs, budget - submitted); offset += size) {
        batches.push(gaps.slice(offset, offset + size));
      }
      const known = [...targets.values()].map(({ id, path, title, parentId, requiresAuth }) => ({ id, path, title, parentId, requiresAuth }));
      analysisLog(`Planning entry for ${Math.min(index + batches.length * size, gaps.length)}/${gaps.length} uncovered screen candidates.`);
      const answers = await Promise.allSettled(batches.map(async (batch) => {
        const files = flowSources(batch, targets, partsByFile);
        const draft = discoveryDraftSchema.parse(await askCodex("discover", skill, {
          planning: true, targets: batch, knownTargets: known,
          files: files.map(({ id, path, lines }) => ({ path: id, sourcePath: path,
            content: lines.map(({ line, text }) => `${line}\t${text}`).join("\n") })),
        }, true));
        const assigned = new Set(batch.map(({ id }) => id));
        draft.scenarios = draft.scenarios.filter(({ steps }) => steps.some(({ targetId }) => assigned.has(targetId)));
        return { files, draft };
      }));
      submitted += batches.length;
      for (const answer of answers) {
        if (answer.status === "fulfilled") merge(answer.value.files, answer.value.draft, true);
        else if (!stoppedByLimit(answer.reason)) diagnostics.push("Some screen candidates could not be replanned across source files.");
      }
      await options.checkpoint(snapshot());
    }
  }
  if (options.appDirectory && options.appDirectory !== root) {
    const selected = scopeFrontend(snapshot(), options.appDirectory);
    const scoped = new Set(selected.targets.map(({ id }) => id));
    for (const id of targets.keys()) if (!scoped.has(id)) targets.delete(id);
    for (const [id, scenario] of scenarios) if (!selected.scenarios.includes(scenario)) scenarios.delete(id);
  }
  const current = snapshot();
  const verifiedJourneys = (journeys: NonNullable<ProjectPlan["journeys"]>) => journeys.flatMap((journey) => {
    const steps = journey.steps.flatMap((step) => {
      if (step.from === step.to || !targets.has(step.from) || !targets.has(step.to) || !step.label.trim()) return [];
      const evidence = partsByFile.get(step.evidence.file)?.map(({ lines }) => verifyEvidence(step.evidence, lines)).find(Boolean);
      return evidence ? [{ ...step, evidence }] : [];
    });
    return journey.name.trim() && steps.length ? [{ ...journey, steps }] : [];
  });
  const journeys = verifiedJourneys(previous?.journeys ?? []);
  const routeEntries = new Map<string, PlannedTarget>();
  for (const declaration of sourceIndex.wireframeRoutes ?? sourceIndex.declaredRoutes.values()) {
    const { path, evidence } = declaration;
    const requiresAuth = !options.sourceOnly && sourceIndex.declaredRoutes.get(path)?.requiresAuth === true;
    const match = current.targets.find((target) => coversDeclaredRoute(target, declaration));
    if (match) {
      const entry = { ...match, requiresAuth: match.requiresAuth || requiresAuth,
        evidence: match.evidence.some((item) => item.file === evidence.file && item.line === evidence.line)
          ? match.evidence : [...match.evidence, evidence] };
      targets.set(entry.id, entry);
      routeEntries.set(entry.id, entry);
      continue;
    }
    const id = `declared-route:${path}`;
    const entry: PlannedTarget = { id, title: path, kind: "route", path, parentId: null, group: null, requiresAuth,
      preconditions: ["The route declaration was found. Its rendered entry and readiness conditions are unresolved."],
      expect: { visible: [], hidden: [], text: [] }, evidence: [evidence] };
    targets.set(id, entry);
    routeEntries.set(id, entry);
  }
  const entries = options.sourceOnly && routeEntries.size ? [...routeEntries.values()] : [...new Map(
    [...routeEntries.values(), ...targets.values()].filter(({ kind }) => kind === "route")
      .map((entry) => [entry.path ?? entry.id, routeEntries.get(entry.id) ?? [...routeEntries.values()].find(({ path }) => path === entry.path) ?? entry])).values()];
  const assigned = entries.length ? entries : [...targets.values()].filter(({ parentId, kind }) => !parentId && kind !== "component");
  const requested = new Set(options.focus?.map((value) => value.toLowerCase()));
  const priorityTabs = sourceIndex.navigation.filter(({ path, label }) =>
    !requested.size || requested.has(path.toLowerCase()) || requested.has(label.toLowerCase()));
  const focus = new Set([...options.focus ?? [], ...priorityTabs.map(({ path }) => path)]);
  const relationshipEvidence: Record<string, PlannedTarget["evidence"][number]> = Object.create(null);
  const reviewedRelationships = new Set<string>();
  const savedRelationships = baseline?.structure?.relationshipAnalysis;
  const owners = new Set(assigned.map(({ id }) => id));
  for (const id of savedRelationships?.reviewed ?? []) {
    if (!owners.has(id) || dirty.has(id)) continue;
    const evidence = savedRelationships?.evidence?.[id];
    const proof = evidence && currentEvidence(evidence);
    if (options.sourceOnly && !proof) continue;
    if (legacy && !options.sourceOnly && !baseline?.structure?.transitions.some((edge) => edge.from === id && edge.replay?.length)) continue;
    if (proof) relationshipEvidence[id] = proof;
    reviewedRelationships.add(id);
  }
  const navigation = sourceIndex.navigation.length ? sourceIndex.navigation :
    assigned.filter(({ path }) => path && !/[:*]/.test(path)).map(({ path, title, evidence }) => ({ path: path!, label: title, evidence: evidence[0] }));
  const selectedIds = options.scope?.length ? scopedTargetIds([...targets.values()], navigation, options.scope,
    baseline?.structure?.transitions) : undefined;
  const needsIntegration = assigned.filter(({ id }) => !reviewedRelationships.has(id) && (!selectedIds || selectedIds.has(id)));
  const reusedRelationships = reviewedRelationships.size;
  const reportRelationships = () => reportProgress({ type: "metrics", values: {
    relationships: { done: assigned.filter(({ id }) => (!selectedIds || selectedIds.has(id)) && reviewedRelationships.has(id)).length,
      total: assigned.filter(({ id }) => !selectedIds || selectedIds.has(id)).length,
      reused: selectedIds ? [...reviewedRelationships].filter((id) => selectedIds.has(id) && !needsIntegration.some((target) => target.id === id)).length : reusedRelationships },
    screens: { discovered: [...targets.values()].filter(({ kind }) => kind !== "component").length },
  } });
  reportRelationships();
  const focused = needsIntegration.filter(({ id, path }) => focus.has(id) || Boolean(path && focus.has(path)));
  const rest = needsIntegration.filter((entry) => !focused.includes(entry));
  const scopes = [...focused.map((entry) => [entry])];
  const scopeSize = options.sourceOnly ? 2 : options.scope?.length ? 1 : 3;
  for (let index = 0; index < rest.length; index += scopeSize) scopes.push(rest.slice(index, index + scopeSize));
  const integrated: IntegrationDraft["transitions"] = [];
  const savedTransitions = baseline?.structure?.transitions.filter((edge) => edge.role !== "hierarchy" &&
    targets.has(edge.from) && targets.has(edge.to) && !dirty.has(edge.from) &&
    ![...edge.evidence ?? [], ...edge.flow?.map(({ evidence }) => evidence) ?? []]
      .some((evidence) => impact?.changed.has(evidence.file) || !currentEvidence(evidence))) ?? [];
  function rememberIntegration<T>(mode: "source-integrate" | "integrate", instructions: string, input: unknown,
    parse: (value: unknown) => T, reusable: (value: T) => boolean) {
    const ask = async () => parse(await askCodex(mode, instructions, input));
    return relationshipCache?.remembered(semanticInputKey([mode, instructions, input]), parse, ask, reusable) ?? ask();
  }
  const unresolvedScopes: { scope: PlannedTarget[]; files: SourcePart[]; pending: IntegrationDraft["transitions"] }[] = [];
  let contracts: ReturnType<typeof indexDataContracts> | undefined;
  function integrationInput(scope: PlannedTarget[], files: SourcePart[], unresolved = [] as IntegrationDraft["transitions"],
    known = targets, workUnit = false) {
    const ids = new Set(scope.map(({ id }) => id));
    const numbered = new Map(files.map(({ path, lines }) => [path, lines]));
    const verified = (target: PlannedTarget) => target.evidence.filter((item) => verifyEvidence(item, numbered.get(item.file) ?? []));
    const relevant = new Set(ids);
    if (!workUnit) for (const id of relevant) for (const target of known.values()) if (target.parentId === id) relevant.add(target.id);
    const declarations = new Set([...sourceIndex.routeSources.values()].map(({ declaration }) => declaration));
    for (const target of known.values()) if (verified(target).some(({ file }) => !declarations.has(file))) relevant.add(target.id);
    if (workUnit) {
      const sourceText = files.flatMap(({ lines }) => lines.map(({ text }) => text)).join("\n");
      for (const target of known.values()) if (target.path && target.path !== "/" &&
        [`'${target.path}'`, `"${target.path}"`, `\`${target.path}\``].some((literal) => sourceText.includes(literal))) relevant.add(target.id);
      for (const id of relevant) {
        const parent = known.get(id)?.parentId;
        if (parent) relevant.add(parent);
      }
    }
    if (!workUnit) for (const edge of savedTransitions) if (relevant.has(edge.from)) relevant.add(edge.to);
    contracts ??= indexDataContracts(inventory.sources.map(({ file, content }) => ({ path: file.path, content })), root);
    const documents = new Set(files.flatMap(({ lines }) => lines.flatMap(({ text }) =>
      [...text.matchAll(/\b\w+Document\b/g)].map((match) => match[0]))));
    const paths = new Set(files.map(({ path }) => path));
    const reads = [...contracts.values()].filter(({ source }) => documents.has(source.quote) || paths.has(source.file))
      .map(({ operation, source }) => ({ operation, source }));
    const evidenceInInput = (target: PlannedTarget) => ({ ...target, evidence: verified(target) });
    return { entries: scope.map(evidenceInInput), related: [...known.values()].filter(({ id, parentId }) => parentId && ids.has(parentId) && (!workUnit || relevant.has(id))).map(evidenceInInput),
      existingJourneys: workUnit ? [] : journeys.flatMap(({ steps }) => steps.filter(({ from }) => ids.has(from))),
      unresolved, reads,
      targets: [...known.values()].filter(({ id }) => relevant.has(id)).map(({ id, path, title, kind, parentId, group }) => ({ id, path, title, kind, parentId, group })),
      scenarios: current.scenarios.filter(({ startUrl }) => scope.some(({ path }) => path === startUrl)),
      files: files.map(({ path, lines }) => ({ path, content: lines.map(({ line, text }) => `${line}\t${text}`).join("\n") })),
    };
  }
  /** 파일 검토와 지금까지 검증한 관계를 함께 기록해 남은 진입점만 재개할 수 있게 한다. */
  function relationshipCheckpoint() {
    let result = snapshot();
    if (pending) result.diagnostics.push(`Partial source analysis: ${pending} file(s) remain unverified.`);
    if (result.scenarios.length < scenarios.size) result.diagnostics.push("Some scenario steps could not be linked to sourced targets or verified with a positive UI condition.");
    result.journeys = [...new Map(journeys.map((journey) => [journey.name.trim().toLowerCase(), journey])).values()];
    const originalTargets = new Map(baseline?.targets.map((target) => [target.id, target]));
    const retrace = new Set(dirty);
    for (const target of result.targets) if (JSON.stringify(target) !== JSON.stringify(originalTargets.get(target.id))) retrace.add(target.id);
    result.structure = compileStructure(result, sourceIndex, baseline?.structure, retrace);
    const live = new Set(result.targets.map(({ id }) => id));
    const liveEdges = new Set(savedTransitions.map(({ id }) => id));
    result.structure.transitions.push(...savedTransitions.map((edge) => ({ ...edge,
      replay: edge.replay?.filter((replay) => (!replay.dataTargetId || live.has(replay.dataTargetId)) &&
        replay.steps.every(({ targetId, transitionId }) => live.has(targetId) && !dirty.has(targetId) && (!transitionId || liveEdges.has(transitionId)))) })));
    if (selectedReviewFiles) for (const { path } of requestedRoots) {
      const owned = scopedTargetIds(result.targets, sourceNavigation, [path], result.structure.transitions);
      const original = new Set(rootReviewFiles[path]);
      const files = new Set(original);
      for (const target of result.targets) if (owned.has(target.id) && target.path !== path) for (const { file } of target.evidence) files.add(file);
      for (const file of files) if (!original.has(file) && !declarations.has(file)) for (const dependency of sourceIndex.dependencies.get(file) ?? []) files.add(dependency);
      rootReviewFiles[path] = [...files].sort();
    }
    const pendingRelationships = assigned.map(({ id }) => id).filter((id) => !reviewedRelationships.has(id));
    if (pendingRelationships.length) result.diagnostics.push(`Cross-file relationship analysis is pending for ${pendingRelationships.length} entries.`);
    result = prepareTransitionGraph(result, { integrated, prepared: true, analysis: {
      status: !pending && !pendingRelationships.length && assigned.length ? "complete" : reviewedRelationships.size ? "partial" : "pending",
      reviewed: [...reviewedRelationships], pending: pendingRelationships,
      evidence: options.sourceOnly ? relationshipEvidence : undefined,
    } });
    return result;
  }
  if ((!pending || options.runtimeFeedback || options.sourceOnly) && !stop && submitted < budget) {
    const selected = options.sourceOnly ? scopes.slice(0, budget - submitted) : scopes;
    for (let index = 0; index < selected.length && !stop;) {
      const wave = selected.slice(index, index + Math.max(1, Math.min(options.jobs, budget - submitted)));
      reportStage("relationships", "running", "Review screen and component relationships");
      if (submitted < budget) analysisLog(`Integrating source relationships for entry group ${index + 1}–${index + wave.length}/${scopes.length}.`);
      const answers = await Promise.allSettled(wave.map(async (scope) => {
        const ids = new Set(scope.map(({ id }) => id));
        const related = [...targets.values()].filter(({ parentId }) => parentId && ids.has(parentId));
        if (options.sourceOnly) {
          const files = integrationSources([...scope, ...related.slice(0, 5)], partsByFile, sourceIndex.dependencies, [], 42_000, sourceIndex.routeSources, scope.length);
          const input = {
            entries: scope.map(({ id, path, title, evidence }) => ({ id, path, title, evidence })),
            knownTargets: [...targets.values()].map(({ id, path, title, parentId }) => ({ id, path, title, parentId })),
            files: files.map(({ path, lines }) => ({ path, content: lines.map(({ line, text }) => `${line}\t${text}`).join("\n") })),
          };
          const draft = await rememberIntegration("source-integrate", wireframeSkill, input, sourceIntegrationDraftSchema.parse,
            (value) => scope.every(({ id }) => value.reviewed.some((review) => review.id === id &&
              files.some(({ path, lines }) => path === review.evidence.file && verifyEvidence(review.evidence, lines)))));
          const numbered = new Map(files.map(({ path, lines }) => [path, lines]));
          const proof = draft.reviewed.flatMap(({ id, evidence }) => {
            const entry = scope.find((target) => target.id === id);
            if (!entry?.evidence.some(({ file }) => file === evidence.file || sourceIndex.dependencies.get(file)?.includes(evidence.file))) return [];
            const quote = verifyEvidence(evidence, numbered.get(evidence.file) ?? []);
            return quote ? [{ id, evidence: quote }] : [];
          });
          const answer: IntegrationDraft = { reviewed: [], targets: draft.targets.map((target) => ({ ...target,
            expect: { visible: [], hidden: [], text: [] } })), transitions: draft.transitions.map((edge) => ({ ...edge, scenario: null })) };
          return { results: [{ answer, files, proof }], scope, complete: true };
        }
        const localTargets = new Map([...targets].filter(([id]) => !integrationTargets.has(id) || ids.has(id)));
        const works = integrationWork(scope, related.filter(({ id }) => localTargets.has(id)), partsByFile, sourceIndex);
        const results: { answer: IntegrationDraft; files: SourcePart[]; proof: never[] }[] = [];
        for (let unit = 0; unit < works.length; unit++) {
          const files = works[unit];
          const input = integrationInput(scope, files, [], localTargets, true);
          const instructions = relationSkill + "\n\nReview only the supplied source partition. Prioritize its rendered controls and immediate callback, state and destination evidence. Other partitions are checked separately. Do not expand to the entire route or repeat previously reviewed components. Return concise transitions with exact source quotes.";
          const key = semanticInputKey(["integrate", instructions, input]);
          const reusable = (value: IntegrationDraft) => scope.every(({ id }) =>
            acceptIntegration(value, files, scope, new Map(localTargets)).reviewed.includes(id));
          let answer = await relationshipCache?.lookup(key, integrationDraftSchema.parse, reusable);
          const timeoutKey = "timeout-" + fingerprint(key);
          const partitionTimeoutKey = relationshipPartitionTimeoutKey(files, scope);
          if (!answer && (await relationshipCache?.resumeState(timeoutKey) ||
            await relationshipCache?.resumeState(partitionTimeoutKey))) {
            const smaller = splitRelationshipWork(files, scope);
            if (!smaller.length) {
              diagnostics.push("A relationship partition exceeded its time limit and remains pending because it cannot be divided further.");
              break;
            }
            works.splice(unit, 1, ...smaller);
            unit--;
            continue;
          }
          if (answer) {
            countDataReuse("relationshipUnits", 1);
            analysisLog("Reused relationship work for " + scope.map(({ id }) => id).join(", ") + ".");
          }
          if (!answer) {
            if (submitted >= budget) break;
            submitted++;
            analysisLog("Relationship work " + (results.length + 1) + "/" + works.length + " for " +
              scope.map(({ id }) => id).join(", ") + ": " + files.map(({ path }) => path).join(", ") +
              " (" + files.reduce((sum, item) => sum + item.bytes, 0) + " source bytes).");
            try {
              answer = integrationDraftSchema.parse(await askCodex("integrate", instructions, input));
              if (reusable(answer)) await relationshipCache?.writeMemo(key, answer);
            } catch (error) {
              if (stoppedByLimit(error)) break;
              if (error instanceof Error && error.message.includes("exceeded the discovery time limit")) {
                await relationshipCache?.writeState(timeoutKey, { timeout: true });
                await relationshipCache?.writeState(partitionTimeoutKey, { timeout: true });
              }
              diagnostics.push("A source integration group did not return valid relationships: " +
                (error instanceof Error ? error.message.slice(0, 300) : "unknown error"));
              break;
            }
          }
          if (!reusable(answer)) break;
          acceptIntegration(answer, files, scope, localTargets);
          results.push({ answer, files, proof: [] });
        }
        return { results, scope, complete: results.length === works.length };
      }));
      for (const response of answers) {
        if (response.status === "rejected") {
          if (stoppedByLimit(response.reason)) continue;
          diagnostics.push("A source integration group did not return valid relationships: " +
            (response.reason instanceof Error ? response.reason.message.slice(0, 300) : "unknown error"));
          continue;
        }
        const { results, scope, complete } = response.value;
        for (const { answer, files, proof } of results) {
          const added = answer.targets.filter(({ id }) => !targets.has(id)).map(({ id }) => id);
          const accepted = acceptIntegration(answer, files, scope, targets);
          for (const id of added) if (targets.has(id)) integrationTargets.add(id);
          integrated.push(...accepted.transitions);
          if (complete) for (const id of accepted.reviewed) reviewedRelationships.add(id);
          for (const { id, evidence } of proof) {
            reviewedRelationships.add(id);
            relationshipEvidence[id] = evidence;
          }
          const unresolved = accepted.transitions.filter(({ surface, scenario }) => surface === "screen" &&
            (!scenario || !executableScenario(scenario, targets)));
          if (!options.sourceOnly && unresolved.length) unresolvedScopes.push({ scope, files, pending: unresolved });
        }
      }
      if (options.sourceOnly) submitted += wave.length;
      await options.checkpoint(relationshipCheckpoint());
      reportRelationships();
      index += wave.length;
    }
  }
  const refinements = options.runtimeFeedback ? [] : unresolvedScopes.slice(0, budget - submitted);
  for (let index = 0; index < refinements.length && !stop; index += options.jobs) {
    const group = refinements.slice(index, index + options.jobs);
    analysisLog(`Planning replay for unresolved source transitions in ${index + group.length}/${refinements.length} entry groups.`);
    const answers = await Promise.allSettled(group.map(({ scope, files, pending: unresolved }) =>
      askCodex("integrate", skill, integrationInput(scope, files, unresolved)).then((value) => integrationDraftSchema.parse(value))));
    for (const [offset, answer] of answers.entries()) {
      if (answer.status !== "fulfilled") { stoppedByLimit(answer.reason); continue; }
      const { scope, files, pending: unresolved } = group[offset];
      const edges = acceptIntegration({ ...answer.value, targets: [] }, files, scope, targets).transitions;
      for (const edge of edges) {
        const match = unresolved.find(({ from, to }) => from === edge.from && to === edge.to);
        if (match && edge.scenario && executableScenario(edge.scenario, targets)) {
          match.scenario = edge.scenario;
        }
      }
    }
    submitted += group.length;
  }
  if (!options.sourceOnly && !options.runtimeFeedback && !pending && !stop && submitted < budget && current.targets.some(({ parentId }) => parentId)) {
    const focus = [...targets.values()].filter(({ kind }) => kind !== "component");
    async function proposeJourney(label: string, scope: PlannedTarget[]) {
      const files = flowSources(scope, targets, partsByFile);
      const draft = journeyDraftSchema.parse(await askCodex("journey", skill, {
        feature: label, focus: scope.map(({ id }) => id), targets: focus, scenarios: current.scenarios,
        files: files.map(({ path, lines }) => ({ path, content: lines.map(({ line, text }) => `${line}\t${text}`).join("\n") })),
      }));
      return { draft, files };
    }
    function accept({ draft, files }: Awaited<ReturnType<typeof proposeJourney>>) {
      const available = new Map(files.map(({ path, lines }) => [path, lines]));
      const upcoming = draft.targets.filter(({ parentId, id }) => !targets.has(id) && parentId && targets.has(parentId));
      merge(files, { app, files: [], scenarios: [], fixtures: [], targets: upcoming }, true);
      journeys.push(...verifiedJourneys(draft.journeys.map((journey) => ({ ...journey, steps: journey.steps.filter(({ evidence }) =>
        verifyEvidence(evidence, available.get(evidence.file) ?? [])) }))));
    }
    if (!journeys.length) {
      analysisLog("Assembling source-backed user journeys.");
      submitted++;
      try { accept(await proposeJourney("Cross-feature journeys", focus)); }
      catch (error) { if (!stoppedByLimit(error)) diagnostics.push("The agent did not provide a valid cross-feature journey graph."); }
    }
    const covered = new Set(journeys.flatMap(({ steps }) => steps.filter(({ role }) => role === "primary").flatMap(({ from, to }) => [from, to])));
    const groups = new Map<string, PlannedTarget[]>();
    for (const item of focus) {
      const group = item.group?.trim().toLowerCase();
      if (group) groups.set(group, [...(groups.get(group) ?? []), item]);
    }
    const gaps = [...groups].map(([name, members]) => ({ name, members,
      missing: members.filter(({ id, kind }) => kind !== "route" && !covered.has(id)).length }))
      .filter(({ missing }) => missing >= 3).sort((a, b) => b.missing - a.missing).slice(0, budget - submitted);
    for (let index = 0; index < gaps.length && !stop; index += options.jobs) {
      const wave = gaps.slice(index, index + options.jobs);
      analysisLog(`Composing journeys for ${index + wave.length}/${gaps.length} feature groups with uncovered states.`);
      const answers = await Promise.allSettled(wave.map(({ name, members }) => proposeJourney(name, members)));
      for (const [offset, answer] of answers.entries()) {
        if (answer.status === "fulfilled") accept(answer.value);
        else if (!stoppedByLimit(answer.reason)) diagnostics.push(`Some journeys for ${wave[offset].name} remain unresolved.`);
      }
    }
  }
  const result = relationshipCheckpoint();
  const choices = verifiedOverview(result, previous?.structure?.overview);
  if (choices && (choices.features.length || choices.milestones?.length) && resumingJourneys) result.structure!.overview = choices;
  else if (!options.sourceOnly && result.journeys?.length && !stop && submitted < budget) {
    try { result.structure!.overview = await selectOverview(result, skill); }
    catch (error) { if (!stoppedByLimit(error, result.diagnostics)) result.diagnostics.push("The feature overview could not be summarized. Product pages remain available."); }
  }
  await options.checkpoint(result);
  reportRelationships();
  const relationshipStatus = result.structure?.relationshipAnalysis?.status;
  reportStage("relationships", relationshipStatus === "complete" ? needsIntegration.length ? "done" : "reused" : "partial");
  if (stop && !aiLimitError()) analysisLog(diagnostics.find((message) => /: Codex (executable|rejected|authentication)/.test(message)) ?? "Source analysis stopped.", true);
  return result;
}

function verifiedOverview(plan: ProjectPlan, selection: NonNullable<ProjectPlan["structure"]>["overview"]) {
  if (!selection || !plan.structure) return;
  const permitted = new Set(plan.targets.filter(({ id, kind }) => {
    const screen = plan.structure!.screens[id];
    return screen && !screen.preview && !screen.duplicateOf && kind !== "component";
  }).map(({ id }) => id));
  const features = selection.features.flatMap(({ name, targets }) => {
    const matching = [...new Set(targets.filter((id) => permitted.has(id)))];
    return name.trim() && matching.length ? [{ name: name.trim(), targets: matching }] : [];
  });
  const primary = new Set(plan.structure.transitions.filter(({ role, navigationKind }) =>
    role === "primary" && navigationKind !== "return" && navigationKind !== "tab-switch").flatMap(({ from, to }) => [from, to]));
  const states = new Set(plan.targets.filter(({ id, kind }) => kind === "state" && permitted.has(id) && primary.has(id)).map(({ id }) => id));
  const milestones = selection.milestones && [...new Set(selection.milestones.filter((id) => states.has(id)))];
  return { features, milestones };
}

/** 기능 태그와 주요 상태 화면을 따로 고른다. 화면 부모 관계와 배치 순서는 이 단계에서 결정하지 않는다. */
export async function selectOverview(plan: ProjectPlan, instructions?: string) {
  const skill = instructions ?? await readFile(skillFile, "utf8");
  const draft = overviewSchema.parse(await askCodex("overview", skill, {
    app: plan.app,
    targets: plan.targets.filter(({ id }) => !plan.structure?.screens[id]?.preview).map(({ id, title, kind, path, group, parentId, preconditions }) =>
      ({ id, title, kind, path, group, parentId, condition: preconditions[0] })),
    journeys: plan.journeys?.map(({ goal, name, steps }) => ({ goal, name, steps: steps.map(({ from, to, label, role }) => ({ from, to, label, role })) })),
  }));
  return verifiedOverview(plan, draft);
}

/** 보정은 실패한 시나리오의 기존 대상 순서와 인증 범위를 유지한다. */
export async function repairScenarios(plan: ProjectPlan, failures: { scenario: PlannedScenario; reason: string }[]) {
  const skill = await readFile(skillFile, "utf8");
  const attempted = new Map(failures.map(({ scenario }) => [scenario.id, scenario]));
  const targets = new Map(plan.targets.map((target) => [target.id, target]));
  const related = new Set(failures.flatMap(({ scenario }) => scenario.steps.map(({ targetId }) => targetId)));
  const answer = repairDraftSchema.parse(await askCodex("repair", skill, {
    failures, targets: plan.targets.filter(({ id }) => related.has(id)),
    transitions: plan.structure?.transitions.filter(({ to, role }) => related.has(to) && role !== "hierarchy")
      .map(({ from, to, flow, event }) => ({ from, to, event, flow })),
  }));
  return [...new Map(answer.scenarios.map((scenario) => [scenario.id, scenario])).values()].filter((scenario) => {
    const previous = attempted.get(scenario.id);
    return previous && scenario.startUrl === previous.startUrl && scenario.requiresAuth === previous.requiresAuth &&
      scenario.steps.length === previous.steps.length && scenario.steps.every((step, index) => step.targetId === previous.steps[index].targetId) &&
      executableScenario(scenario, targets) && scenarioExecutionKey(scenario) !== scenarioExecutionKey(previous);
  });
}
