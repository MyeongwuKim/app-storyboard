import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analysisRunSchema } from "@app-storyboard/core/result";

const webDirectory = fileURLToPath(new URL("../web/", import.meta.url));
const assetTypes: Readonly<Record<string, string>> = {
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

async function readRun(directory: string) {
  const file = join(directory, "result.json");
  try {
    return analysisRunSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    throw new Error(`Could not open saved result ${file}: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
}

/** 저장된 분석 결과와 뷰어 빌드를 대상 앱과 독립된 루프백 주소에서 제공한다. */
export async function serveStoryboard(directory: string) {
  const run = await readRun(directory);
  const index = await readFile(join(webDirectory, "index.html"), "utf8");
  const captureFiles = new Set(run.screens.flatMap((screen) =>
    screen.instances.flatMap((instance) => instance.states.flatMap((state) =>
      ["/" + state.capture.file, ...(state.fullCapture ? ["/" + state.fullCapture.file] : [])]))
  ));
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
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }

    const pathname = request.url?.split("?")[0] ?? "";
    let contentType: string;
    let body: Buffer | string;
    try {
      if (pathname === "/") {
        contentType = "text/html; charset=utf-8";
        body = index;
      } else if (pathname === "/result.json") {
        contentType = "application/json; charset=utf-8";
        body = JSON.stringify(run);
      } else if (captureFiles.has(pathname)) {
        contentType = "image/png";
        body = await readFile(join(directory, pathname.slice(1)));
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
