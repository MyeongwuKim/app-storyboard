import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { encodeSourceId, sourceFingerprint } from "../packages/core/dist/source-id.js";
import { frameReady } from "@app-storyboard/core/exploration-stats";

// 실행 결과와 독립적으로 실제 JSX에 작성된 버튼·링크를 센다. 한 선언에서 생성한 여러 행은 한 번만 센다.
export function clickSites(file, text) {
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  if (ast.parseDiagnostics.length) throw Error("Cannot parse " + file);
  const hash = sourceFingerprint(text);
  const sites = [];
  function walk(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(ast);
      const names = node.attributes.properties.filter(ts.isJsxAttribute).map(a => a.name.getText(ast));
      if ((tag === "button" || tag === "a") && (names.includes("onClick") || tag === "a" && names.includes("href"))) {
        const offset = node.getStart(ast);
        const { line, character } = ast.getLineAndCharacterOfPosition(offset);
        sites.push({ id: encodeSourceId(file, offset, hash), file, line: line + 1, column: character + 1, tag });
      }
    }
    ts.forEachChild(node, walk);
  }
  walk(ast);
  return sites;
}

const key = e => JSON.stringify([e.screenId, e.instanceId, e.stateId]);

/** 파일 지문과 JSX 위치가 같은 요소만 연결한다. 관찰만 한 버튼과 도착 화면까지 있는 버튼을 구별한다. */
export function auditSites(sites, runs) {
  const seen = new Map(), clicked = new Map();
  for (const [index, run] of runs.entries()) {
    // 뷰어의 실행 번호와 같은 순서로 근거를 남긴다. 다른 실행에 있는 역방향 이동은 연결하지 않는다.
    const number = index + 1;
    const causes = new Map((run.exploration?.events ?? []).map(event =>
      [JSON.stringify([key(event.from), event.elementId]), event.cause ?? event.status]));
    const frames = new Map();
    for (const s of run.screens) for (const i of s.instances) for (const f of i.states) {
      if (!frameReady(f)) continue;
      const elements = new Map();
      const from = { screenId: s.id, instanceId: i.id, stateId: f.id };
      frames.set(key(from), elements);
      for (const el of f.elements ?? []) {
        const id = el.sourceSelector?.match(/data-app-storyboard-source="([\w-]+)"/)?.[1];
        if (id && el.source) {
          if (!seen.has(id)) seen.set(id, { run: number, from, elementId: el.id,
            cause: causes.get(JSON.stringify([key(from), el.id])) });
          elements.set(el.id, id);
        }
      }
    }
    const matched = [];
    const directions = new Set();
    for (const t of run.transitions) {
      const a = key(t.from), b = key(t.to);
      if (a !== b && frames.has(b) && ["element-click", "scenario-click"].includes(t.trigger)) {
        const id = frames.get(a)?.get(t.elementId);
        if (id) {
          matched.push({ id, t, a, b });
          directions.add(JSON.stringify([a, b]));
        }
      }
    }
    for (const { id, t, a, b } of matched) {
      if (!clicked.has(id)) clicked.set(id, { run: number, from: t.from, elementId: t.elementId,
        to: t.to, trigger: t.trigger, reverseCandidate: directions.has(JSON.stringify([b, a])) });
    }
  }
  const rows = sites.map(({id, ...site}) => ({ ...site, status: clicked.has(id) ? "clicked" : seen.has(id) ? "seen" : "unmatched",
    evidence: clicked.get(id) ?? seen.get(id) }));
  const counts = { clicked: 0, seen: 0, unmatched: 0 };
  for (const row of rows) counts[row.status]++;
  return { total: rows.length, counts, rows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , root, src, ...dirs] = process.argv;
  const runs = dirs.map(dir => JSON.parse(readFileSync(join(dir, "result.json"), "utf8")));
  if (!runs.length || runs.some(r => r.projectPath !== root)) throw Error("Expected absolute project root, relative source path and matching captures");
  const sites = readdirSync(join(root, src), {recursive:true, withFileTypes:true}).filter(f => f.isFile() &&
    /\.[jt]sx$/.test(f.name) && !/\.(test|spec|stories)\./.test(f.name) && !f.parentPath.includes("/__tests__"))
    .flatMap(f => {
      const path = join(f.parentPath, f.name);
      return clickSites(path.slice(root.length + 1), readFileSync(path, "utf8"));
    });
  console.log(JSON.stringify(auditSites(sites, runs), null, 2));
}
