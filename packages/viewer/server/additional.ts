import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

/** 분석 대상은 CLI가 저장 결과에서 확인한다. 브라우저는 파일 경로나 실행 명령을 전달하지 않는다. */
export type AdditionalAnalysis = {
  hints: (directory: string) => Promise<Record<string, string>>;
  execute: (directory: string, key: string) => Promise<{
    directory?: string; separate?: boolean; message: string; next?: string;
  }>;
};

/** 같은 뷰어에서 읽은 최신 버전에 대한 한 건만 처리한다. 다른 탭의 동시 병합은 거절한다. */
export function analysisRequests(service: AdditionalAnalysis,
  current: () => string, publish: (directory: string, separate: boolean) => Promise<string>) {
  let revision = randomUUID();
  let busy = false;
  async function handle(request: IncomingMessage, response: ServerResponse, origin: string) {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Type", "application/json");
    const send = (status: number, data: unknown = {}) => response.writeHead(status).end(JSON.stringify(data));
    try {
      if (request.method === "GET") return send(200, {revision, hints: await service.hints(current())});
      if (request.method !== "POST" || request.headers.origin !== origin ||
        request.headers["content-type"] !== "application/json" || request.headers["x-storyboard-action"] !== "select")
        return send(403);
      let body = "";
      for await (const chunk of request) {
        if (body.length + chunk.length > 8192) return send(413);
        body += chunk.toString("latin1");
      }
      const data = JSON.parse(Buffer.from(body, "latin1").toString());
      if (!data || typeof data.key !== "string" || !data.key) return send(400);
      if (busy || data.revision !== revision) return send(409);
      busy = true;
      try {
        const result = await service.execute(current(), data.key);
        const id = result.directory ? await publish(result.directory, !!result.separate) : undefined;
        if (id) revision = randomUUID();
        return send(200, { revision, id, message: result.message, next: result.next });
      } finally { busy = false; }
    } catch {
      return send(422);
    }
  }
  return {handle, revision: () => revision};
}
