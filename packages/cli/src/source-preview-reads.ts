import ts from "typescript";
import type { Plugin } from "vite";
import { fingerprint } from "./inventory.js";
import { sampleReadData } from "./source-preview-data.js";

export type PreviewRead = {
  file: string; signature: string; start: number; end: number; name: string; id: string; full: unknown; empty?: unknown;
};

/** 조회 함수 자체를 실행하지 않고 페이지가 소비하는 반환 타입과 실제 호출 지점을 묶는다. */
export function previewReads(checker: ts.TypeChecker, fn: ts.FunctionLikeDeclaration) {
  const source = fn.getSourceFile();
  const reads: PreviewRead[] = [];
  const sensitive = /auth|login|session|permission|admin|mutation|token|secret|credential|password|role/i;
  function visit(n: ts.Node) {
    if (ts.isFunctionLike(n)) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const name = n.expression.text;
      if (/^use[A-Z]/.test(name) && !sensitive.test(n.getText()) &&
          !/^use(State|Ref|Memo|Callback|Reducer|Effect|Context)$/.test(name)) {
        const sample = sampleReadData(checker, n, fn);
        if (sample) {
          const start = n.getStart(source);
          reads.push({file: source.fileName, signature: fingerprint(source.text), start, end: n.end, name,
            id: fingerprint(source.fileName + ":" + start), ...sample});
          return;
        }
      }
    }
    ts.forEachChild(n, visit);
  }
  if (fn.body) visit(fn.body);
  return reads;
}

/** 메모리에서 원본 확인 후 지정한 호출만 치환한다. 같은 컴포넌트의 다른 프리뷰에는 영향을 주지 않는다. */
export function previewReadPlugin(reads: PreviewRead[]): Plugin {
  const files = new Map<string, Map<number, PreviewRead>>();
  for (const r of reads) {
    const sites = files.get(r.file) ?? new Map<number, PreviewRead>();
    sites.set(r.start, r);
    files.set(r.file, sites);
  }
  return {
    name: "app-storyboard:typed-preview",
    enforce: "pre",
    transform: { order: "pre", handler(code, id) {
      const sites = files.get(id);
      if (!sites) return;
      const signature = fingerprint(code);
      let last = code.length;
      for (const r of [...sites.values()].sort((a, b) => b.start - a.start)) {
        if (signature !== r.signature || r.end > last) throw new Error("Preview read source changed.");
        const original = code.slice(r.start, r.end);
        code = code.slice(0, r.start) + '(globalThis.__storyboardRead?.["' + r.id + '"] ?? ' + original + ')' + code.slice(r.end);
        last = r.start;
      }
      return {code, map: null};
    }},
  };
}
