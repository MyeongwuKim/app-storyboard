import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { readBoard, runtimeFile } from "./direct-board.js";
import { explain } from "./direct-explain.js";

type RecordRef = {id:string; file:string; line:number};
type Fact = {label:string;status:string;sourceRefs:string[]};

export async function exploreCommand(args: string[], cwd: string) {
  const { values:v } = parseArgs({args,options:{board:{type:"string"},ai:{type:"boolean"},port:{type:"string"}}});
  const port = Number(v.port || 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error("Invalid port.");
  const board = await readBoard(cwd,v.board);
  const { render } = await import(runtimeFile("renderer/render.mjs"));
  const { answerBoard } = await import(runtimeFile("renderer/questions.js"));
  const html = render(board,{ai:!!v.ai});
  const route = "/" + randomUUID() + "/";
  let origin = "";
  if (v.ai) process.env.APP_STORYBOARD_MAX_AI_CALLS ??= "8";
  const server = createServer(async (req,res) => {
    res.setHeader("Cache-Control","no-store");
    res.setHeader("X-Frame-Options","DENY");
    res.setHeader("Referrer-Policy","no-referrer");
    const fail = (code:number) => res.writeHead(code).end();
    if (!origin || "http://" + req.headers.host !== origin || !["same-origin","none"].includes(req.headers["sec-fetch-site"] || "none"))
      return fail(403);
    if (req.method === "GET" && req.url === route) {
      const page = v.ai ? html.replace("connect-src 'none'", "connect-src " + origin + route + "explain") : html;
      return res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"}).end(page);
    }
    if (!v.ai || req.method !== "POST" || req.url !== route + "explain") return fail(404);
    if (req.headers.origin !== origin || req.headers["x-storyboard"] !== "explain" ||
        req.headers["content-type"] !== "application/json") return fail(403);
    try {
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 4096) return fail(413);
      }
      // 브라우저가 제공한 설명문은 받지 않고, 보드 안에서 확인된 대상의 근거만 다시 조회한다.
      const ctx = JSON.parse(raw);
      const groups = new Map([["screenRef","screens"],["stateRef","states"],["componentRef","components"],["actionRef","actions"]]);
      if (!ctx.screenRef || typeof ctx.question !== "string" || ctx.question.length > 500) return fail(400);
      for (const key of Object.keys(ctx)) {
        if (key === "question") continue;
        const group = groups.get(key);
        if (!group || !board[group].some((e:RecordRef)=>e.id === ctx[key])) return fail(400);
      }
      const facts = answerBoard(board,ctx,true).items.filter((item:Fact)=>item.sourceRefs.length).slice(0,8).map((item:Fact)=>{
        const ref = board.sources.find((s:RecordRef)=>item.sourceRefs[0] === s.id);
        return [item.status,item.label,ref.file + ":" + ref.line].join(" · ");
      });
      const result = await explain(ctx.question,facts);
      console.error(JSON.stringify({cached:result.cached,usage:result.usage}));
      res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify(result));
    } catch {
      fail(422);
    }
  });
  server.requestTimeout = 10000;
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("Loopback server unavailable.");
  origin = "http://127.0.0.1:" + addr.port;
  console.log(origin + route);
}
