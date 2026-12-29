import { readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { DataCaptureProfile } from "@app-storyboard/core/capture";
import { documentUrl, routeLocation } from "@app-storyboard/core/router-location";
import { collectionResponses } from "./auto-collection.js";
import { collectionVariantsSchema, explorationLimitsSchema, navigationSettingsSchema, networkSettingsSchema, privacySettingsSchema, readinessSettingsSchema, scenariosSchema, sessionRoleSchema, viewportSettingsSchema } from "@app-storyboard/core/result";

const configName = "app-storyboard.config.json";
export type CaptureFlags = { hybrid?: boolean; "no-e2e"?: boolean; recordings?: string; "goal-directed"?: boolean; "goal-ai"?: boolean; "exploration-mode"?: string; config?: string; project?: string; "server-url"?: string; "start-url"?: string[]; output?: string; "storage-state"?: string; guest?: boolean };

function isSettings(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configuredString(settings: Record<string, unknown>, key: string) {
  const value = settings[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error(`Config ${key} must be a non-empty string.`);
  return value;
}

function configuredStarts(settings: Record<string, unknown>, fallback: string): string[] {
  const values = settings.startUrls;
  if (values === undefined) return [configuredString(settings, "startUrl") ?? fallback];
  if (!Array.isArray(values) || !values.length || !values.every((value) => typeof value === "string" && value.trim())) {
    throw new Error("Config startUrls must be a non-empty array of URL strings.");
  }
  return values;
}

/** 발견만 실행해도 같은 프로젝트 경로와 결과 디렉터리를 사용한다. */
export async function resolveProjectSettings(flags: CaptureFlags, cwd: string) {
  const selectedConfig = flags.config ?? process.env.APP_STORYBOARD_CONFIG;
  const configPath = resolve(cwd, selectedConfig ?? configName);
  let settings: Record<string, unknown> = {};
  try {
    const data: unknown = JSON.parse(await readFile(configPath, "utf8"));
    if (!isSettings(data)) throw new Error("Expected a JSON object.");
    settings = data;
  } catch (error) {
    if (selectedConfig !== undefined || !(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw new Error(`Could not load config ${configPath}: ${error instanceof Error ? error.message : error}`);
    }
  }

  const configuredProject = flags.project === undefined ? configuredString(settings, "projectPath") : undefined;
  const projectPath = flags.project !== undefined
    ? resolve(cwd, flags.project)
    : configuredProject === undefined ? cwd : resolve(dirname(configPath), configuredProject);
  if (!(await stat(projectPath).catch(() => undefined))?.isDirectory()) {
    throw new Error(`Project directory does not exist: ${projectPath}`);
  }

  const configuredOutput = flags.output === undefined ? configuredString(settings, "outputDirectory") : undefined;
  const outputDirectory = flags.output !== undefined
    ? resolve(cwd, flags.output)
    : resolve(projectPath, configuredOutput ?? ".app-storyboard");
  return { projectPath, outputDirectory, settings, configPath, configDirectory: dirname(configPath),
    serverValue: flags["server-url"] ?? configuredString(settings, "serverUrl") };
}

/** 최초 캡처와 이미지 재촬영 모두에서 외부 읽기 승인을 거부한다. */
export function checkIsolatedNetwork(server: URL, network: ReturnType<typeof networkSettingsSchema.parse>) {
  if (!["localhost", "127.0.0.1", "[::1]"].includes(server.hostname) ||
      !["http:", "https:"].includes(server.protocol) || server.username || server.password ||
      network.allowReads.length || network.allowGraphqlReads.length || network.imageOrigins.length)
    throw new Error("isolatedExploration requires a loopback server and mock-only requests.");
}

/** 브라우저에 전달할 URL과 설정을 검증한다. */
export function resolveCaptureOptions(flags: CaptureFlags, cwd: string, project: Awaited<ReturnType<typeof resolveProjectSettings>>,
  serverValue: string, appDirectory = project.projectPath) {
  const { projectPath, outputDirectory, settings } = project;
  if (!serverValue) throw new Error("Set the local Vite URL with --server-url or config serverUrl.");
  const server = URL.parse(serverValue);
  if (!server || !["http:", "https:"].includes(server.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(server.hostname) || server.username || server.password) {
    throw new Error(`Expected a local HTTP(S) development server URL: ${serverValue}`);
  }

  const startValues = flags["start-url"] ?? configuredStarts(settings, server.href);
  const defaultStart = flags["start-url"] === undefined && settings.startUrls === undefined && settings.startUrl === undefined &&
    server.pathname === "/" && !server.search && !server.hash;
  const startUrls = startValues.map((value) => {
    const url = URL.parse(value, server);
    if (!value.trim() || !url || !["http:", "https:"].includes(url.protocol) ||
        url.origin !== server.origin || url.username || url.password) {
      throw new Error(`Start URL must be on ${server.origin}: ${value}`);
    }
    return url;
  });

  const screenQueryKeys = settings.screenQueryKeys ?? [];
  if (!Array.isArray(screenQueryKeys) || !screenQueryKeys.every((item) => typeof item === "string" && item.trim())) {
    throw new Error("Config screenQueryKeys must contain non-empty query key names.");
  }
  const statePath = flags.guest ? undefined : flags["storage-state"] ?? configuredString(settings, "storageState");
  if (statePath !== undefined && !statePath.trim()) throw new Error("--storage-state requires a local test session file or - for stdin.");
  const storageStatePath = statePath === undefined || statePath === "-" ? statePath :
    resolve(flags["storage-state"] === undefined ? project.configDirectory : cwd, statePath);

  const navigation = navigationSettingsSchema.parse(settings.navigation ?? {});
  const scenarios = scenariosSchema.parse(settings.scenarios);
  // 탭별 시작 주소와 실제 링크가 명시된 경우에만 왕복 경로를 생성한다. 같은 목적지의 본문 버튼은 탭 검증을 대신하지 않는다.
  const tabs = navigation.verifyTabs?.filter(tab => startUrls.some(url => url.href === new URL(tab.startUrl, server).href)) ?? [];
  for (const from of tabs) for (const to of tabs) {
    if (from.startUrl === to.startUrl || from.href === to.href || scenarios.some(scenario =>
      scenario.startUrl === from.startUrl && scenario.steps[0].expect.primaryTab && scenario.steps[0].expect.url === to.href)) continue;
    const link = (href: string) => ':is(nav,[role=navigation],[role=tablist]) a[href=' + JSON.stringify(href) + ']';
    const selector = ':is(nav,[role=navigation],[role=tablist]):has(a[aria-current=page][href=' +
      JSON.stringify(from.href) + ']) a[href=' + JSON.stringify(to.href) + ']:not([aria-current=page])';
    scenarios.push({ startUrl: from.startUrl, name: from.startUrl + ' → ' + to.startUrl,
      steps: [{ label: to.startUrl, selector, expect: { url: to.href, primaryTab: true,
        visible: [link(to.href) + '[aria-current=page]'], hidden: [link(from.href) + '[aria-current=page]'] } }] });
  }
  if (settings.isolatedExploration !== undefined && typeof settings.isolatedExploration !== "boolean") {
    throw new Error("isolatedExploration must be a boolean.");
  }
  const network = networkSettingsSchema.parse(settings.network ?? {});
  if (settings.isolatedExploration) checkIsolatedNetwork(server, network);
  // 기존에 명시한 상한은 모드를 선택하기 전까지 유지한다. 0은 두 모드 모두 실행 금지다.
  const hybrid = flags.hybrid ?? settings.hybrid ?? false;
  const detectE2E = flags["no-e2e"] ? false : settings.detectE2E ?? true;
  const recordings = flags.recordings ?? configuredString(settings, "recordings");
  if (typeof hybrid !== "boolean" || typeof detectE2E !== "boolean") throw new Error("hybrid and detectE2E must be booleans.");
  if (!hybrid && (recordings || flags["no-e2e"])) throw new Error("Recordings and --no-e2e require hybrid capture.");
  const goalDirected = hybrid || (flags["goal-directed"] ?? settings.goalDirected ?? false);
  if (typeof goalDirected !== "boolean" || goalDirected && !settings.isolatedExploration)
    throw new Error("goalDirected requires isolatedExploration and a boolean value.");
  if (flags["goal-ai"] && !goalDirected) throw new Error("--goal-ai requires --goal-directed.");
  const selected = flags["exploration-mode"] ?? settings.explorationMode ?? (goalDirected ? "fast" : undefined);
  if (selected !== undefined && (selected !== "fast" && selected !== "full" || !settings.isolatedExploration))
    throw new Error("explorationMode requires isolatedExploration and must be fast or full.");
  const explorationMode: "fast" | "full" | undefined = selected ??
    (settings.isolatedExploration && settings.maxDataActionsPerFrame === undefined ? "fast" : undefined);
  return { ...(hybrid ? { hybrid, detectE2E, recordings } : {}), goalDirected, goalAi: flags["goal-ai"], explorationMode, isolatedExploration: settings.isolatedExploration === true, projectPath, appDirectory, startUrls, defaultStart, startUrlsOverridden: flags["start-url"] !== undefined,
    outputDirectory, storageStatePath, server,
    sessionRole: storageStatePath && settings.sessionRole !== undefined ? sessionRoleSchema.parse(settings.sessionRole) : undefined,
    privacy: privacySettingsSchema.parse(settings.privacy ?? {}), navigation,
    limits: explorationLimitsSchema.parse(settings),
    screenQueryKeys: [...new Set<string>(screenQueryKeys)], network,
    scenarios,
    viewport: viewportSettingsSchema.parse(settings.viewport), readiness: readinessSettingsSchema.parse(settings.readiness ?? {}) };
}

/** 두 응답의 data 아래에서 빈 배열과 항목이 있는 배열로 바뀌는 공통 경로를 찾는다. */
function comparisonPath(example: ReturnType<typeof collectionVariantsSchema.parse>[number]) {
  const paths: string[][] = [];
  const explicit = example.collectionPath;
  function compare(left: unknown, right: unknown, path: string[]) {
    if (Array.isArray(left) && Array.isArray(right)) {
      if (path.length && (!explicit || path.length === explicit.length) && Boolean(left.length) !== Boolean(right.length)) {
        paths.push(path);
      }
      return;
    }
    if (!isSettings(left) || !isSettings(right)) return;
    for (const key of Object.keys(left)) {
      if ((explicit && explicit[path.length] !== key) || !Object.hasOwn(right, key)) continue;
      compare(left[key], right[key], [...path, key]);
    }
  }
  const left = example.populated.json;
  const right = example.empty.json;
  if (isSettings(left) && isSettings(right)) compare(left.data, right.data, []);
  if (paths.length !== 1) throw new Error("Set collectionPath to a single array that changes between empty and populated under data: " + example.operationName);
  return paths[0];
}

/** 계획 없는 캡처에서 등록된 GraphQL 모의 조회를 화면별로 교체한다. 새 서버나 조회 권한은 추가하지 않는다. */
export function collectionProfiles(input: unknown, options: ReturnType<typeof resolveCaptureOptions>): DataCaptureProfile[] {
  const seen = new Set<string>();
  const starts = new Set(options.startUrls.map(url => documentUrl(url).href));
  return collectionVariantsSchema.parse(input).flatMap(config => {
    const { path, operationName } = config;
    const address = new URL(path, options.server);
    const key = documentUrl(address).href;
    const route = routeLocation(address);
    if (address.origin !== options.server.origin || route.hash || address.username || address.password) {
      throw new Error("Invalid local collection URL: " + path);
    }
    if (options.startUrlsOverridden && !starts.has(key)) return [];
    if (!starts.has(key) || seen.has(key)) throw new Error("Each collection variant needs a unique local start URL: " + path);
    seen.add(key);
    const matches = options.network.graphqlMocks.filter(rule => rule.operationName === operationName);
    if (matches.length !== 1) throw new Error("Register one GraphQL mock for collection variants: " + operationName);
    const rule = matches[0];
    const example = collectionResponses(config, rule, options.server, options.network.graphqlMocks);
    const collection = { operationName, path: comparisonPath(example) };
    const profiles: DataCaptureProfile[] = (["populated", "empty"] as const).map(variant => {
      // 공통 제목은 허용하고 반대 상태에만 있는 표시가 함께 보이면 성공으로 인정하지 않는다.
      const { visible, json } = example[variant];
      const other = example[variant === "empty" ? "populated" : "empty"];
      const hidden = other.visible.filter(selector => !visible.includes(selector));
      if (!hidden.length) throw new Error("Each collection variant needs a distinct visible marker: " + path);
      return {
        address, expect: { visible, hidden },
        mocks: [{ ...rule, generated: true, json }, ...(variant === "populated" ? example.detailMocks : [])], getMocks: [],
        required: { variant, operations: [operationName], detailOperations: [], collection },
        report: { variant, targetId: path, status: "unattempted" as const, reason: "Configured collection variant",
          evidence: [], operations: [operationName] },
      };
    });
    // 별도로 선언한 상태만 재현한다. 보류와 실패 모두 기존 조회에만 적용한다.
    for (const variant of ["loading", "error"] as const) {
      const visible = config[variant]?.visible;
      if (!visible) continue;
      const others = [...example.populated.visible, ...example.empty.visible,
        ...config[variant === "loading" ? "error" : "loading"]?.visible ?? []];
      if (!visible.some(marker => !others.includes(marker))) throw new Error("Each collection variant needs a distinct visible marker: " + path);
      profiles.push({
        address, expect: { visible, hidden: [...new Set(others)].filter(marker => !visible.includes(marker)) },
        mocks: [{ ...rule, generated: true, hold: variant === "loading", status: 200,
          json: { errors: [{ message: "Storyboard test error" }] } }], getMocks: [],
        required: { variant, operations: [operationName], detailOperations: [], collection },
        report: { variant, targetId: path, status: "unattempted", reason: "Configured collection variant",
          evidence: [], operations: [operationName] },
      });
    }
    return profiles;
  });
}
