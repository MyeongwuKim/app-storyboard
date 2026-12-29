import { analysisLog } from "./progress.js";
import { copyFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import ts from "typescript";
import { indexDataContracts } from "@app-storyboard/core/data-contracts";
import { createProjectCode } from "@app-storyboard/core/project-code";
import { previewDraftSchema } from "@app-storyboard/core/plan";
import type { DataProfile, PlannedTarget, PreviewPlan, ProjectPlan } from "@app-storyboard/core/plan";
import { openPreviewBrowser } from "@app-storyboard/core/preview-capture";
import { networkSettingsSchema } from "@app-storyboard/core/result";
import type { PreviewReport, ScreenNetwork } from "@app-storyboard/core/result";
import { isTransientTarget } from "@app-storyboard/core/transition-mounts";
import type { resolveCaptureOptions } from "./config.js";
import { compileDataProfiles } from "./data-profiles.js";
import { askCodex, discoveryInstructions } from "./discovery.js";
import { fingerprint, inventoryProject } from "./inventory.js";
import { previewEntries, previewObject, previewPackages, renderPreviewModule } from "./preview-runtime.js";
import { previewSourceContext } from "./preview-source-context.js";
import { startProjectServer } from "./runtime.js";
import { splitSource, verifyEvidence } from "./source-batches.js";
import { targetBranch } from "./transition-plan.js";

type Options = ReturnType<typeof resolveCaptureOptions>;
type Attempt = PreviewReport["attempts"][number];
type Observation = Awaited<ReturnType<Awaited<ReturnType<typeof openPreviewBrowser>>["capture"]>>;
type Pending = { target: PlannedTarget; report: PreviewReport; plan?: PreviewPlan; observation?: Observation; executionKey?: string; requested?: string[] };
export type SavedPreview = { directory: string; report: PreviewReport; plan: PreviewPlan };
type PreviewBatch = { reports: PreviewReport[]; plans: PreviewPlan[] };
const testSource = /(?:^|\/)(?:tests?|__tests__|fixtures|stories|\.storybook)(?:\/|$)|\.(?:spec|test|stories)\.[^.]+$/i;
const codeFile = /\.[cm]?[jt]sx?$/;
const positive = (expect: PreviewPlan["expect"]) => [...expect.visible, ...expect.text].some((value) => value.trim());

/** 독립 화면과 주요 목적지를 선택한다. 화면 전환이 없는 컴포넌트는 사용자가 ID로 지정한 경우에만 추가한다. */
export function previewTargets(plan: ProjectPlan, focus: ReadonlySet<string> = new Set()) {
  const screenIds = new Set(plan.structure?.transitions.filter(({ surface }) => surface === "screen").map(({ to }) => to));
  const supporting = new Set(plan.structure?.transitions.filter(({ surface }) => surface === "state").map(({ to }) => to));
  const targets = new Map(plan.targets.map((target) => [target.id, target]));
  function isTestBranch(target: PlannedTarget) {
    const seen = new Set<string>();
    for (let ancestor: PlannedTarget | undefined = target; ancestor && !seen.has(ancestor.id);
        ancestor = targets.get(ancestor.parentId ?? "")) {
      if (plan.structure?.screens[ancestor.id]?.preview || ancestor.path && testSource.test(ancestor.path) ||
          ancestor.evidence.every(({ file }) => testSource.test(file))) return true;
      seen.add(ancestor.id);
    }
    return false;
  }
  return plan.targets.filter((target) => {
    const screen = plan.structure?.screens[target.id];
    if (screen?.duplicateOf || isTestBranch(target)) return false;
    if (target.kind === "route") return Boolean(target.path || target.evidence.some(({ file }) => codeFile.test(file)));
    if (screenIds.has(target.id)) return true;
    if (target.kind === "component" && focus.has(target.id) &&
        target.evidence.some(({ file }) => codeFile.test(file) && !testSource.test(file))) return true;
    if (!target.parentId) return false;
    if (isTransientTarget(target)) return false;
    const quotes = target.evidence.map(({ quote }) => quote);
    if (target.kind === "state" && positive(target.expect) && quotes.some((quote) => /<h1\b/.test(quote))) return true;
    if (supporting.has(target.id)) return false;
    if (target.kind === "overlay") return true;
    // 통합 분석이 중단된 경우에도 조건부로 열리는 이름 있는 콘텐츠 영역을 프리뷰 후보로 유지한다.
    return positive(target.expect) && quotes.some((quote) => /(?:&&|\?)\s*\(?\s*<(?:[A-Z]|section\b|article\b|dialog\b)/.test(quote)) &&
      quotes.some((quote) => /<(?:section|article)\b[^>]*\baria-label\s*=|<dialog\b|createPortal\s*\(/.test(quote));
  });
}

/** 원본 export와 사용 가능한 입력을 확인해 생성 코드에 경로·실행 표현식을 직접 전달하지 않도록 한다. */
function previewSourceIndex(root: string, sources: Map<string, string>) {
  const paths = [...sources.keys()].filter((file) => codeFile.test(file) && !testSource.test(file));
  const { checker, program } = createProjectCode(root, paths);
  const exportsByFile = new Map<string, string[]>();
  function exportsFor(file: string) {
    let exports = exportsByFile.get(file);
    if (!exports) {
      const source = program.getSourceFile(resolve(root, file));
      const symbol = source && checker.getSymbolAtLocation(source);
      exports = symbol ? checker.getExportsOfModule(symbol).filter((entry) =>
        ((entry.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(entry) : entry).flags & ts.SymbolFlags.Value) !== 0)
        .map(({ name }) => name) : [];
      exportsByFile.set(file, exports);
    }
    return exports;
  }
  function check(ref: PreviewPlan["component"]) {
    if (!sources.has(ref.file) || !codeFile.test(ref.file) || testSource.test(ref.file) ||
        !exportsFor(ref.file).includes(ref.exportName)) throw new Error("Missing project export: " + ref.file + " · " + ref.exportName);
    if (/\b(?:createRoot|hydrateRoot)\s*\(/.test(sources.get(ref.file)!)) throw new Error("The module already boots the application: " + ref.file);
  }
  function checkProps(plan: PreviewPlan) {
    const file = program.getSourceFile(resolve(root, plan.component.file));
    const module = file && checker.getSymbolAtLocation(file);
    const entry = module && checker.getExportsOfModule(module).find(({ name }) => name === plan.component.exportName);
    if (!entry || !file) return;
    const symbol = entry.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(entry) : entry;
    const props = previewObject(plan.propsJson);
    const signatures = checker.getSignaturesOfType(checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration ?? file), ts.SignatureKind.Call);
    const missingBySignature = signatures.map(({ parameters }) => {
      const arg = parameters[0];
      if (!arg || !arg.valueDeclaration) return [];
      const shape = checker.getTypeOfSymbolAtLocation(arg, arg.valueDeclaration);
      if (shape.isUnion()) return [];
      return checker.getPropertiesOfType(shape).filter(({ name, flags }) =>
        !(flags & ts.SymbolFlags.Optional) && !Object.hasOwn(props, name) && !plan.callbacks.includes(name)).map(({ name }) => name);
    });
    if (missingBySignature.length && missingBySignature.every((keys) => keys.length)) {
      throw new Error("Missing required component props: " + missingBySignature[0].join(", "));
    }
  }
  return { exportsFor, check, checkProps, paths };
}

function record(item: Pending, reason: string, evidence: string[] = []) {
  const attempt: Attempt = { reason: reason.slice(0, 2200), evidence: evidence.slice(0, 20).map((value) => value.slice(0, 420)) };
  item.report.attempts.push(attempt);
}

/** 실패한 렌더에서 실제 요청 주소를 읽고, 원본의 HTTP·GraphQL 응답 타입으로 Fixture를 검증한다. */
function previewNetwork(root: string, origin: string, plan: PreviewPlan, contracts: ReturnType<typeof indexDataContracts>, observed?: ScreenNetwork) {
  const requests = [...(observed?.blocked ?? []), ...(observed?.responses ?? [])].filter(({ url }) => new URL(url).origin === origin);
  const fixtures: DataProfile["fixtures"] = [];
  const bindings: DataProfile["contracts"] = [];
  for (const { endpoint, ...fixture } of plan.fixtures) {
    const found = contracts.get(fixture.operation);
    if (!found) throw new Error("No typed source read contract: " + fixture.operation);
    const { typeText, ...contract } = found;
    const addresses = new Set(requests.filter(({ operation, read }) => read === "graphql" && operation === fixture.operation)
      .map(({ url }) => new URL(url).pathname));
    const address = addresses.size === 1 ? [...addresses][0] : endpoint;
    if (!contract.get && !address) continue;
    fixtures.push(fixture);
    bindings.push({ ...contract, endpoint: address ?? undefined });
  }
  if (!fixtures.length) return networkSettingsSchema.parse({});
  const variant = fixtures.some(({ status, json }) => status >= 400 || Array.isArray(JSON.parse(json)?.errors)) ? "error" : "populated";
  const checked = compileDataProfiles(root, [{
    targetId: plan.targetId, variant, expect: plan.expect, reason: "Component preview", evidence: plan.evidence,
    fixtures, contracts: bindings, endpoint: "/", links: [], scenario: null,
  }]);
  const valid = checked.valid[0];
  if (!valid) throw new Error(checked.diagnostics.join(" "));
  return networkSettingsSchema.parse({ mocks: valid.getMocks, graphqlMocks: valid.mocks });
}

/** 소스 그래프에서 독립 프리뷰를 계획하고 브라우저 결과가 실패한 경우에만 다음 계획을 요청한다. */
export async function renderComponentPreviews(options: Pick<Options, "projectPath" | "appDirectory" | "outputDirectory" | "viewport" | "readiness" | "privacy" | "isolatedExploration">,
  plan: ProjectPlan, output: string, settings: { jobs: number; attempts: number; limit: number; focus?: string[] },
  reuse: ReadonlyMap<string, SavedPreview> = new Map(), checkpoint?: (value: PreviewBatch) => Promise<void>) {
  const focus = new Set(settings.focus);
  const candidates = previewTargets(plan, focus);
  const followUps = new Set(candidates.filter(({ kind }) => kind !== "route").map(({ id }) => id));
  const branches = new Set(plan.targets.filter(({ id, path }) => focus.has(id) || path && focus.has(path))
    .flatMap(({ id }) => [...targetBranch(plan.targets, id)]));
  if (focus.size && !branches.size) throw new Error("No source target matches --preview-for.");
  const outgoing = new Map<string, string[]>();
  for (const { from, to, surface, role } of plan.structure?.transitions ?? []) {
    if (followUps.has(to) && (surface === "screen" || !surface && role === "primary")) {
      outgoing.set(from, [...(outgoing.get(from) ?? []), to]);
    }
  }
  // 진입점과의 연결이 부모 계층 대신 전환 그래프에 기록된 상세도 선택한 분기에 포함한다.
  for (const id of branches) for (const next of outgoing.get(id) ?? []) {
    if (!branches.has(next)) for (const child of targetBranch(plan.targets, next)) branches.add(child);
  }
  const selected = candidates.filter(({ id }) => !focus.size || branches.has(id));
  const items: Pending[] = selected.map((target, index) => ({ target, report: { targetId: target.id,
    status: index < settings.limit ? "failed" : "blocked",
    attempts: index < settings.limit ? [] : [{ reason: "Preview target budget reached.", evidence: [] }] } }));
  const result = () => ({ reports: items.map(({ report }) => report), plans: items.flatMap(({ plan }) => plan ?? []) });
  if (!items.length) return result();
  const active = items.slice(0, settings.limit);
  let reused = 0;
  if (reuse.size) await mkdir(join(output, "captures"), { recursive: true });
  for (const item of active) {
    const saved = reuse.get(item.target.id);
    const frame = saved?.report.frame;
    if (!saved || !frame) continue;
    try {
      await Promise.all([frame.capture, frame.fullCapture].flatMap((image) => image ?
        [copyFile(join(saved.directory, image.file), join(output, image.file))] : []));
      item.report = saved.report;
      item.plan = saved.plan;
      reused++;
    } catch { /* 캐시 이미지가 지워졌으면 원본 컴포넌트를 렌더한다. */ }
  }
  if (reused) analysisLog(`Reused ${reused} component preview(s).`);
  if (reused === active.length) return result();
  const activeByTarget = new Map(active.map((item) => [item.target.id, item]));
  const packages = previewPackages(options.appDirectory);
  if (!packages.includes("react") || !packages.includes("react-dom/client")) {
    for (const item of active.filter(({ report }) => report.status !== "rendered")) {
      item.report.status = "blocked";
      record(item, "The project does not provide a browser React renderer.");
    }
    return result();
  }
  const { sources } = await inventoryProject(plan.projectPath, options.outputDirectory);
  const contents = new Map(sources.map(({ file, content }) => [file.path, content]));
  const parts = new Map(sources.map((source) => [source.file.path, splitSource(source)]));
  const dependencies = new Map(Object.entries(plan.structure?.files ?? {}));
  const contracts = indexDataContracts(sources.map(({ file, content }) => ({ path: file.path, content })), plan.projectPath);
  const symbols = previewSourceIndex(plan.projectPath, contents);
  const known = new Map(plan.targets.map((target) => [target.id, target]));
  const bootstrap = sources.filter(({ file, content }) => codeFile.test(file.path) && !testSource.test(file.path) &&
    /\b(?:createRoot|hydrateRoot)\s*\(/.test(content)).slice(0, 4);
  const startupStyles = [...new Set(bootstrap.flatMap(({ file, content }) => [...content.matchAll(/\bimport\s*["'](\.[^"'\n]+\.(?:css|scss|sass|less))["']/g)]
    .map(([, path]) => resolve("/" + file.path, "..", path).slice(1)).filter((path) => contents.has(path))))];
  const startup = bootstrap.map(({ file, content }) => ({ path: file.path, content: content.slice(0, 10_000) }));
  const transport = sources.filter(({ file, content }) => codeFile.test(file.path) && !testSource.test(file.path) &&
    /fetch\s*\(/.test(content) && /graphql|application\/json/i.test(content)).slice(0, 12).map(({ file, content }) => ({
      file: file.path, lines: content.split("\n").flatMap((text, index) =>
        /graphql|fetch\s*\(|endpoint|\/api\//i.test(text) && text.length < 500 ? [[index + 1, text]] : []).slice(0, 20),
    }));
  const skill = (await discoveryInstructions()) + `

## Component preview

Build one independent browser preview per assigned target. Return only the structured plan. Render the original exported component for that exact screen and preserve its real presentation. For route targets, capture the entry with steps: []; for data-backed lists assert a visible content item from the fixture. Follow the JSX call site, props, contexts, store, router, styles and typed reads. Use the closest importable ancestor and a short sequence of real safe clicks when a child is unexported or depends on private state. Include a distinctive positive visible selector or exact text proving the destination, including for the last step. Each step has input: null for clicks, or input: {kind: fill | select, value: "<synthetic value>"} for a supported native input. After filling, assert the visible form state. Use the actual rendered controls from a previous attempt if available. No fake component, source edit, arbitrary code, live session, form submission, API writes or setters for private hook state.

An app route's requiresAuth and test-session requirements are app replay evidence only. For its isolated preview, mount the known original presentation below the route guard with synthetic props and supported data or provider inputs. Prefer the destination's own export when its props are public. When a needed original declaration or contract is missing, include its relative path in unavailable.neededFiles from the imports or source candidates. The next pass will supply those files. If no additional file can help, set neededFiles to [].

Use the response contracts below including their referenced enum and union declarations. If a source-backed selector and minimal typed fixture are available, return a plan for live DOM validation. Unknown decorative props, an unset optional field, or an empty array for an unused collection need not prevent checking the original render.

When a related preview already rendered, reuse its verified component configuration, fixture identity and actual controls to reach the next same-document screen. Preserve the minimum distinct assertion for the new screen, and add the next documented read or click to the working inputs.

App replay expectations may refer to different fixture values or localized strings. Derive the preview assertion from the rendered markup and the data in this preview. If a display label is computed, assert visible controls or markup unique to the destination instead of guessing its text.

Provide real file paths and exact export names (default for a default export). Use startup files as configuration evidence and import the component from its original module, avoiding modules that already call createRoot or hydrateRoot. Props, provider props, store state and query cache use JSON strings. A Context object has kind context and propsJson with a value field. An exported Provider or real layout component has kind provider. Providers are listed outermost first inside the router. Include legitimate theme and locale defaults from source. Add source-grounded stylesheet paths. Router entry is a concrete path plus query, pattern is the matching route pattern, mode is data for useLoaderData and memory for a component that consumes route params. Use mode tree for an original component that already declares its own Routes inside the router. For Zustand seeds use the exported store and existing data fields only. Use synthetic data compatible with the real types. Fill callback names only when a directly mounted component needs a callback prop to display, or mount the real parent to exercise its callback. Seed query data only with the exact key and the shape returned by queryFn. For GraphQL send a full data envelope and include the observed or source-backed same-origin endpoint, null if unknown. Fixtures for GET have raw JSON and null variables. Preserve relationship IDs by reusing exact target IDs. Quote at least one exact source line supplied below for each preview. Return explicit unavailability if the boundary cannot mount independently with the supported inputs.
`;
  const entries = previewEntries(options.appDirectory);
  let runtime: Awaited<ReturnType<typeof startProjectServer>> | undefined;
  let browser: Awaited<ReturnType<typeof openPreviewBrowser>> | undefined;
  try {
    runtime = await startProjectServer(options.appDirectory, [entries.plugin], plan.projectPath, 0, options.isolatedExploration);
    browser = await openPreviewBrowser(plan.projectPath, options.viewport, options.readiness, options.privacy, options.appDirectory, settings.jobs);
    await mkdir(join(output, "captures"), { recursive: true });
    for (let pass = 1; pass <= settings.attempts; pass++) {
      const pending = active.filter(({ report }) => report.status === "failed");
      if (!pending.length) break;
      analysisLog(`Component preview pass ${pass}/${settings.attempts} · ${pending.length} targets.`);
      const groups: Pending[][] = [];
      const groupSize = pass === 1 ? 2 : 1;
      for (let offset = 0; offset < pending.length; offset += groupSize) groups.push(pending.slice(offset, offset + groupSize));
      for (let offset = 0; offset < groups.length; offset += settings.jobs) {
        await Promise.all(groups.slice(offset, offset + settings.jobs).map(async (group) => {
          try {
            const ids = new Set(group.map(({ target }) => target.id));
            const scope = new Map(group.map(({ target }) => [target.id, target]));
            for (const target of scope.values()) {
              const parent = target.parentId && known.get(target.parentId);
              if (parent && !scope.has(parent.id)) scope.set(parent.id, parent);
            }
            const transitions = plan.structure?.transitions.filter(({ from, to, role }) => role !== "hierarchy" &&
              (ids.has(to) || ids.has(from) || scope.has(from) && scope.has(to))) ?? [];
            const targets = group.map(({ target }) => target);
            const related = [...scope.values()].filter(({ id }) => !ids.has(id));
            const context = previewSourceContext({ targets, related, edges: transitions, parts, dependencies,
              paths: symbols.paths, requested: group.flatMap(({ requested }) => requested ?? []) });
            const { files } = context;
            const lines = new Map(files.map(({ path, lines }) => [path, lines]));
            const operationNames = new Set(transitions.filter(({ to }) => ids.has(to)).flatMap(({ operations }) => operations ?? [])
              .map((operation) => operation.toLowerCase()));
            const sourceNames = new Set<string>();
            for (const { lines } of files) for (const { text } of lines) {
              for (const [word] of text.matchAll(/\b[a-zA-Z_]\w{3,}\b/g)) sourceNames.add(word.replace(/Document$/, "").toLowerCase());
            }
            for (const { observation } of group) for (const read of observation?.network?.blocked ?? []) {
              operationNames.add((read.operation ?? "GET " + new URL(read.url).pathname).toLowerCase());
            }
            const availableContracts = [...contracts.values()].filter(({ operation, get, source }) =>
              operationNames.has(operation.toLowerCase()) || sourceNames.has(operation.toLowerCase()) || get && lines.has(source.file));
            availableContracts.sort((left, right) => Number(operationNames.has(right.operation.toLowerCase())) -
              Number(operationNames.has(left.operation.toLowerCase())));
            const prerequisites = new Set([...scope.keys(), ...transitions.filter(({ to }) => ids.has(to)).map(({ from }) => from)]);
            const relatedPreviews = [...prerequisites].flatMap((id) => {
              const related = activeByTarget.get(id);
              return related?.report.status === "rendered" && related.plan ? [{ targetId: id, plan: related.plan,
                actual: related.observation?.observations }] : [];
            }).slice(0, 3);
            const answer = previewDraftSchema.parse(await askCodex("preview", skill, {
              targets: group.map(({ target, report, plan, observation }) => ({ target, previous: plan,
                failures: report.attempts.slice(-2), actual: observation && { ...observation.observations,
                  reads: observation.network && { blocked: observation.network.blocked.slice(0, 20), responses: observation.network.responses?.slice(0, 20) } } })),
              related, transitions, relatedPreviews, sourceCandidates: context.candidates,
              files: files.map(({ path, lines }) => ({ path, exports: symbols.exportsFor(path),
                content: lines.map(({ line, text }) => line + "\t" + text).join("\n") })),
              startup, startupStyles, transport, packages,
              contracts: availableContracts.slice(0, 26).map(({ document, ...contract }) => ({ ...contract, document: document.slice(0, 6200) })),
            }));
            await Promise.all(group.map(async (item) => {
              try {
                const proposed = answer.previews.find(({ targetId }) => targetId === item.target.id);
                if (!proposed) {
                  const unavailable = answer.unavailable.find(({ targetId }) => targetId === item.target.id);
                  item.requested = [...new Set([...(item.requested ?? []), ...(unavailable?.neededFiles ?? [])
                    .filter((path) => symbols.paths.includes(path))])].slice(0, 16);
                  record(item, unavailable?.reason || "No source-backed preview plan.", item.requested.map((path) => "Requested source · " + path));
                  return;
                }
                const evidence = proposed.evidence.flatMap((part) => verifyEvidence(part, lines.get(part.file) ?? []) ?? []);
                if (!evidence.length || !positive(proposed.expect) || proposed.steps.length > 10 || proposed.steps.some(({ selector, expect, input }) =>
                    !selector.trim() || !positive(expect) || (input?.value.length ?? 0) > 2000))
                  throw new Error("The preview needs source evidence and a visible assertion for each step.");
                if (item.target.kind === "route" && proposed.steps.length)
                  throw new Error("A route preview must capture its entry screen. Configure the router, providers and data directly without preview steps.");
                if (!lines.has(proposed.component.file)) throw new Error("The preview component was not among the supplied source dependencies.");
                if (proposed.providers.length > 12 || proposed.stores.length > 10 || proposed.callbacks.length > 32 ||
                    proposed.callbacks.some((name) => !/^[\w$]+$/.test(name)) || (proposed.queryClient?.seeds.length ?? 0) > 20)
                  throw new Error("Preview inputs exceed the supported limits.");
                symbols.check(proposed.component);
                for (const binding of [...proposed.providers, ...proposed.stores]) symbols.check(binding);
                symbols.checkProps(proposed);
                const styles = [...new Set([...startupStyles, ...proposed.styles])];
                if (styles.some((path) => !contents.has(path) || !/\.(?:css|scss|sass|less)$/.test(path) || testSource.test(path)))
                  throw new Error("The preview references an unavailable stylesheet.");
                const next = { ...proposed, evidence, styles };
                item.plan = next;
                item.report.component = next.component;
                const network = previewNetwork(plan.projectPath, new URL(runtime!.url).origin, next, contracts, item.observation?.network);
                const code = renderPreviewModule(next, packages, plan.projectPath, options.appDirectory);
                const executionKey = fingerprint(JSON.stringify([code, network, next.steps, next.expect]));
                if (item.executionKey === executionKey) {
                  item.report.status = "blocked";
                  record(item, "The preview inputs did not change after the failed render.");
                  return;
                }
                item.executionKey = executionKey;
                const entry = entries.register(code);
                const url = new URL(entry.documentPath, runtime!.url);
                item.observation = await browser!.capture(url, entry.modulePath, next, network, output, fingerprint(item.target.id).slice(0, 20));
                record(item, item.observation.reason, item.observation.evidence);
                if (item.observation.frame) {
                  item.report.frame = item.observation.frame;
                  item.report.status = "rendered";
                }
              } catch (error) { record(item, error instanceof Error ? error.message : "Invalid preview plan."); }
            }));
          } catch (error) {
            for (const item of group) record(item, error instanceof Error ? error.message : "Preview planning failed.");
          }
        }));
        if (checkpoint) await checkpoint(result());
      }
      analysisLog(`Component previews rendered: ${active.filter(({ report }) => report.status === "rendered").length}/${active.length}.`);
    }
  } catch (error) {
    for (const item of active.filter(({ report }) => report.status !== "rendered")) {
      item.report.status = "blocked";
      record(item, error instanceof Error ? error.message : "Could not start the component preview runtime.");
    }
  } finally {
    await Promise.allSettled([browser?.close(), runtime?.close()]);
  }
  return result();
}
