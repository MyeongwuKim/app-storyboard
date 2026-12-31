import { analysisRequests, type AdditionalAnalysis } from "./additional.js";
export type { AdditionalAnalysis } from "./additional.js";
import { routeCoverage } from "@app-storyboard/core/exploration-stats";
import { readFile, realpath } from "node:fs/promises";
import { sourceBoardSchema } from "@app-storyboard/core/board-model";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analysisRunSchema } from "@app-storyboard/core/result";
import { supplementScreenFlow } from "./screen-flow.js";

const webDirectory = fileURLToPath(new URL("../web/", import.meta.url));
const assetTypes: Readonly<Record<string, string>> = {
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

async function readRun(directory: string) {
  const file = join(directory, "result.json");
  try {
    const data = JSON.parse(await readFile(file, "utf8"));
    return data?.version === 1 && Array.isArray(data.pages) ? sourceBoardSchema.parse(data) : analysisRunSchema.parse(data);
  } catch (error) {
    throw new Error(`Could not open saved result ${file}: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
}

/** 실행별 결과와 캡처 파일을 한 루프백 주소에서 제공한다. 기존 결과 URL은 첫 실행을 사용한다. */
export async function serveStoryboard(input: string | readonly string[], onListen?: () => void, analysis?: AdditionalAnalysis) {
  const directories = typeof input === "string" ? [input] : [...new Set(input)];
  if (!directories.length) throw new Error("Provide at least one saved run directory.");
  async function load(directory: string, index: number) {
    const run = await readRun(directory);
    if ("pages" in run) {
      if (directories.length !== 1 || analysis) throw new Error("Open one source board at a time without a capture server.");
      const captureFiles = new Set(run.images.flatMap(image => image.file ? ["/" + image.file] : []));
      return { id: "1", directory, captureFiles, manifest: JSON.stringify(run), sourceBoard: true,
        scope: undefined, session: undefined, sessionRole: undefined };
    }
    const captureFiles = new Set(run.screens.flatMap((screen) =>
      screen.instances.flatMap((instance) => instance.states.flatMap((state) =>
        ["/" + state.capture.file, ...(state.fullCapture ? ["/" + state.fullCapture.file] : [])]))
    ));
    for (const { frame } of run.discovery?.previews ?? []) {
      if (frame) captureFiles.add("/" + frame.capture.file);
      if (frame?.fullCapture) captureFiles.add("/" + frame.fullCapture.file);
    }
    const enriched = await supplementScreenFlow(run);
    const inventory = run.routeInventory;
    const scope = inventory?.paths.length && run.session ? {
      key: JSON.stringify([run.projectPath, run.viewport, inventory.paths, inventory.hash]),
      routes: routeCoverage(run.screens, inventory),
    } : undefined;
    return { id: String(index + 1), session: run.session, sessionRole: run.sessionRole, directory, captureFiles, scope, manifest: JSON.stringify(enriched) };
  }
  const [index, results] = await Promise.all([
    readFile(join(webDirectory, "index.html"), "utf8"), Promise.all(directories.map(load)),
  ]);
  const resultsById = new Map(results.map((result) => [result.id, result]));
  // 세션별 캡처는 분리해 두고, 같은 프로젝트·뷰포트·경로 목록에서 준비된 경로만 한 번씩 센다.
  const runList = () => JSON.stringify(results.map(({ id, session, sessionRole, scope }) => {
    const group = scope && results.filter(item => item.scope?.key === scope.key);
    if (!scope || !group?.some(item => item.session !== session || item.sessionRole !== sessionRole)) return { id, session, sessionRole };
    const { total } = scope.routes;
    const remaining = scope.routes.remaining.filter(path => group.every(item => item.scope?.routes.remaining.includes(path)));
    return { id, session, sessionRole, combined: { total, done: total - remaining.length, remaining } };
  }));
  const additional = analysis && analysisRequests(analysis, () => results[0].directory, async (directory, separate) => {
    const entry = await load(directory, separate ? 1 : 0);
    results[Number(entry.id) - 1] = entry;
    resultsById.set(entry.id, entry);
    return entry.id;
  });
  const host = "127.0.0.1";
  const server = createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'");
    const address = server.address();
    if (typeof address !== "object" || !address || request.headers.host !== `${host}:${address.port}`) {
      response.writeHead(403).end();
      return;
    }
    if (additional) response.setHeader("Cache-Control", "no-store");
    if (additional && request.url === "/additional") {
      await additional.handle(request, response, "http://" + request.headers.host);
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }

    const pathname = request.url?.split("?")[0] ?? "";
    const scoped = /^\/runs\/(\d+)(\/.*)$/.exec(pathname);
    const result = scoped ? resultsById.get(scoped[1]) : results[0];
    const resultPath = scoped?.[2] ?? pathname;
    let contentType: string;
    let body: Buffer | string;
    try {
      if (pathname === "/") {
        contentType = "text/html; charset=utf-8";
        body = results[0].sourceBoard ? index.replace("<html ", '<html data-source-board="1" ') :
          additional ? index.replace("<html ", `<html data-additional="${additional.revision()}" `) : index;
      } else if (pathname === "/runs.json") {
        contentType = "application/json; charset=utf-8";
        body = runList();
      } else if (result && resultPath === "/result.json") {
        contentType = "application/json; charset=utf-8";
        body = result.manifest;
      } else if (result?.captureFiles.has(resultPath)) {
        contentType = "image/png";
        const file = join(await realpath(result.directory), resultPath.slice(1));
        if (result.sourceBoard && await realpath(file) !== file) throw new Error("Invalid source board image.");
        body = await readFile(file);
      } else if (/^\/assets\/[\w.-]+\.(js|css)$/.test(pathname)) {
        contentType = assetTypes[extname(pathname)];
        body = await readFile(join(webDirectory, pathname.slice(1)));
      } else {
        response.writeHead(404).end();
        return;
      }
    } catch {
      response.writeHead(404).end();
      return;
    }

    response.writeHead(200, { "Content-Type": contentType });
    response.end(request.method === "HEAD" ? undefined : body);
  });

  onListen?.();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Viewer did not obtain a local TCP port.");
  return { url: `http://${host}:${address.port}`, server };
}
