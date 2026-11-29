import { readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { explorationLimitsSchema, navigationSettingsSchema, networkSettingsSchema, privacySettingsSchema, readinessSettingsSchema, scenariosSchema, viewportSettingsSchema } from "@app-storyboard/core/result";

const configName = "app-storyboard.config.json";
export type CaptureFlags = { config?: string; project?: string; "server-url"?: string; "start-url"?: string[]; output?: string; "storage-state"?: string; guest?: boolean };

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
  return { projectPath, outputDirectory, settings, configDirectory: dirname(configPath),
    serverValue: flags["server-url"] ?? configuredString(settings, "serverUrl") };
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

  return { projectPath, appDirectory, startUrls, defaultStart, outputDirectory, storageStatePath, server,
    privacy: privacySettingsSchema.parse(settings.privacy ?? {}), navigation: navigationSettingsSchema.parse(settings.navigation ?? {}),
    limits: explorationLimitsSchema.parse(settings),
    screenQueryKeys: [...new Set<string>(screenQueryKeys)], network: networkSettingsSchema.parse(settings.network ?? {}),
    scenarios: scenariosSchema.parse(settings.scenarios),
    viewport: viewportSettingsSchema.parse(settings.viewport), readiness: readinessSettingsSchema.parse(settings.readiness ?? {}) };
}
