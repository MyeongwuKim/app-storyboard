import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// 감시 페이지에서만 상태를 조회한다. 저장된 HTML과 그 안의 오프라인 CSP는 그대로 둔다.
const script = `
const bar = document.querySelector("output"), frame = document.querySelector("iframe");
let current;
async function poll() {
  try {
    const response = await fetch("status", {cache: "no-store"});
    if (!response.ok) throw Error();
    const {state, hash, runs, limit, progress} = await response.json();
    const exhausted = runs >= limit && state !== "updating";
    const message = state === "failed" ? (hash ? "갱신 실패 · 이전 결과 표시" : "분석 실패")
      : state === "updating" ? "분석 중" : "스토리보드 갱신 완료";
    bar.textContent = message + " · " + runs + "/" + limit + (progress ? " · " + progress : "") + (exhausted ? " · 감시 한도 도달" : "");
    if (hash && hash !== current) {
      current = hash;
      frame.src = "storyboard.html";
    }
    if (exhausted) return;
  } catch {
    bar.textContent = "감시 서버 연결 끊김";
  }
  setTimeout(poll, 750);
}
poll();`;

const wrapper = `<!doctype html><html lang="ko"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>스토리보드 감시</title>
<style>body{display:flex;flex-direction:column;margin:0;height:100dvh;background:#f4f6f5}
output{padding:6px 12px;background:#165c54;color:white;font:13px/1.5 system-ui}
iframe{flex:1;min-height:0;border:0;width:100%}</style>
<output>감시 준비 중</output><iframe title="스토리보드" sandbox="allow-scripts"></iframe>
<script>${script}</script></html>`;

const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; ";
const wrapperPolicy = policy + "frame-ancestors 'none'; frame-src 'self'; connect-src 'self'; script-src 'sha256-" +
  createHash("sha256").update(script).digest("base64") + "'";

// 출력 경로의 링크와 특수 파일을 거부하고 검사한 파일 핸들에서만 읽는다.
function readArtifact(path: string, maxBytes: number) {
  if (realpathSync(path) !== path) throw Error("Invalid watch artifact path");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw Error("Invalid watch artifact");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

type DesignFile = { file: string; hash: string };
type Resource = (DesignFile & { status: "loaded"; dependencies?: DesignFile[] }) | { status: "failed"; file?: string };

// 해시 검사를 통과한 뷰어에 내장된 자료만 사용한다. 별도 JSON이나 원본 폴더에서 자산을 추측하지 않는다.
function binaryNames(html: Buffer, allowedName: (name: string) => boolean, approved: ReadonlyMap<string, string>) {
  const tag = '<template id="input">';
  const start = html.indexOf(tag);
  if (start < 0) return [];
  const offset = start + tag.length;
  const end = html.indexOf("</template>", offset);
  if (end < 0) throw Error("Invalid watch payload");
  const input = JSON.parse(Buffer.from(html.toString("ascii", offset, end), "base64").toString());
  const resources: Resource[] = input.design?.resources ?? [];
  const names = new Set<string>();
  let unresolved = false;
  for (const resource of resources) {
    // 읽기에 실패한 경로는 직전 보드에서 이미 감시하던 파일일 때만 복구를 기다린다.
    if (resource.status === "failed") {
      if (!resource.file) unresolved = true;
      else if (approved.has(resource.file)) names.add(resource.file);
      continue;
    }
    if (resource.status !== "loaded") continue;
    for (const { file, hash } of [resource, ...resource.dependencies ?? []]) {
      if (/^[a-f0-9]{64}$/.test(hash) && /\.(?:png|webp|jpe?g|woff2?)$/i.test(file) &&
          !/[:\0?#]/.test(file) && allowedName(file + ".css")) names.add(file);
    }
  }
  // 삭제 등으로 경로를 해석하지 못했다면 기존 경로 중 현재 파일을 확인할 수 없는 것만 유지한다.
  if (unresolved) for (const [name, stamp] of approved) if (!stamp) names.add(name);
  return [...names].sort();
}

// 파일 내용은 읽지 않는다. 상위 폴더가 링크로 바뀌면 그 아래 경로를 따라가지 않는다.
function binaryStamp(root: string, name: string) {
  const parts = name.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return "";
  }
  const file = lstatSync(join(root, name), { bigint: true, throwIfNoEntry: false });
  if (!file?.isFile() || file.nlink !== 1n || file.size > 2_200_000n) return "";
  return [file.ino, file.mtimeNs, file.size].join("/");
}

function snapshot(store: string, expected: string, allowedName: (name: string) => boolean, approved: ReadonlyMap<string, string>) {
  const pointer = join(store, "current");
  let directory = store;
  if (lstatSync(pointer, { throwIfNoEntry: false })) {
    const selected = readArtifact(pointer, 128).toString();
    if (!/^board-[\w-]+$/.test(selected)) throw Error("Invalid watch pointer");
    directory = join(store, selected);
  }
  const html = readArtifact(join(directory, "storyboard.html"), 128 * 1024 * 1024);
  const hash = createHash("sha256").update(html).digest("hex");
  if (expected !== hash) throw Error("Watch artifact changed after validation");
  const signature = html.subarray(0, 1024).toString().match(/script-src ('sha256-[A-Za-z0-9+/]{43}=')/);
  const csp = policy + "sandbox allow-scripts; frame-ancestors 'self'; img-src data:; font-src data:; script-src " +
    (signature?.[1] ?? "'none'");
  return { html, hash, csp, binaries: binaryNames(html, allowedName, approved) };
}

/**
 * 분석기의 허용 목록에서 변경을 감지하면 update를 직렬 실행한다. 최초 실행과 실패도 한도에 포함한다.
 * update가 반환한 HTML 해시와 일치하는 결과만 메모리에 교체하고 한도 도달 후에도 중지 신호까지 마지막 보드를 제공한다.
 */
export async function watchDirect(root: string, store: string, update: (publish: (message:string)=>void) => Promise<string>,
  { signal, port = 0, limit = 8 }: { signal?: AbortSignal; port?: number; limit?: number } = {}): Promise<void> {
  if (signal?.aborted) return;
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error("Expected a positive watch limit");
  const packaged = new URL("./direct/runner/files.mjs", import.meta.url);
  const reader = existsSync(packaged) ? packaged : new URL("../../../experiments/ai-source-analysis/runner/files.mjs", import.meta.url);
  const { list, allowedName }: { list(root: string): string[]; allowedName(name: string): boolean } = await import(reader.href);
  const sourceStamp = () => createHash("sha256").update(JSON.stringify(list(root).map(name => {
    const file = lstatSync(join(root, name), { bigint: true });
    return [name, String(file.ino), String(file.mtimeNs), String(file.size)];
  }))).digest("hex");

  const route = "/" + randomUUID() + "/";
  let board: ReturnType<typeof snapshot> | undefined;
  let host = "", state = "updating", runs = 0, progress = "";
  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const { origin, "sec-fetch-site": site } = req.headers;
    if (req.method !== "GET" || req.headers.host !== host ||
        (origin !== undefined && origin !== "http://" + host) ||
        (site !== undefined && site !== "none" && site !== "same-origin")) {
      res.writeHead(403).end();
    } else if (req.url === route) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": wrapperPolicy }).end(wrapper);
    } else if (req.url === route + "status") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ state, hash: board?.hash ?? null, runs, limit, progress }));
    } else if (board && req.url === route + "storyboard.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": board.csp }).end(board.html);
    } else {
      res.writeHead(req.url === "/favicon.ico" ? 204 : 404).end();
    }
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener("abort", stop, { once: true });
  if (!signal) {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  }
  try {
    if (signal?.aborted) return;
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Local watch unavailable");
    host = "127.0.0.1:" + address.port;
    console.error("Watch · http://" + host + route);
    let previous: string | undefined, pending: string | undefined;
    while (!controller.signal.aborted && runs < limit) {
      try {
        // 연속 저장 중에는 두 번 같은 파일 목록과 수정 시각을 볼 때까지 기다린다.
        if (realpathSync(root) !== root) throw Error("Invalid watch root");
        const source = sourceStamp();
        // 기존 자산은 분석 시작 시점을 유지하고, 새 보드에서 처음 등장한 자산만 완료 시점에 등록한다.
        const stamps = new Map<string, string>();
        const stamp = (names: string[]) => source + JSON.stringify(names.map(name => {
          if (!stamps.has(name)) stamps.set(name, binaryStamp(root, name));
          return [name, stamps.get(name)];
        }));
        const next = stamp(board?.binaries ?? []);
        if (!previous || (next !== previous && next === pending)) {
          previous = next;
          state = "updating";
          runs++;
          progress = "";
          const refreshed = snapshot(store, await update(message => { progress = message; }), allowedName, stamps);
          previous = stamp(refreshed.binaries);
          board = refreshed;
          state = "ready";
        }
        pending = next;
      } catch (error) {
        if (state !== "failed") console.error("Watch failed · " + (error instanceof Error ? error.message : String(error)));
        state = "failed";
      }
      await delay(500, undefined, { signal: controller.signal }).catch(() => {});
    }
    if (!controller.signal.aborted) await once(controller.signal, "abort");
  } finally {
    signal?.removeEventListener("abort", stop);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    server.close();
    server.closeAllConnections();
  }
}
