import { basename } from "node:path";
import ts from "typescript";
import { componentGraph } from "./component-graph.js";
import { sourceGoals } from "./source-goals.js";
import { sourceLocation } from "./project-code.js";
import { jsxValue, renderFunction, type RenderEntry } from "./wireframe-routes.js";
import { collectBoardRelations } from "./source-board-relations.js";
import type { BoardPage, BoardPoint, SourceBoard } from "./board-model.js";

type Fn = ts.FunctionLikeDeclaration;
const point = ({ file, line, column }: BoardPoint) => ({ file, line, column });

/** 같은 TS 프로그램에서 라우터별 진입 선언과 공통 레이아웃을 분리하고 조건부 하위 호출을 보존한다. */
export function buildSourceBoard(root: string, app: string, snapshot?: ReadonlyMap<string, string>): SourceBoard {
  const pages = new Map<string, BoardPage>();
  const labels = new Map<string, string>();
  const { project, model, routes } = sourceGoals(root, app, [], true, {
    snapshot,
    redirect(path, source, tag) {
      const to = jsxValue(tag, "to");
      const redirect = to && ts.isStringLiteralLike(to) && /^\/(?!\/)[\w./:-]*$/.test(to.text) ? to.text : undefined;
      pages.set(path, {
        id: path, path, name: "Navigate", roots: [], layouts: [], source: point(source),
        redirect, reason: redirect ? undefined : "동적으로 계산하는 리디렉션 목적지"
      });
    },
    event(goal, item) {
      const label = item.label ?? item.children.find(c => c.kind === "text" && c.label)?.label;
      if (label) labels.set(goal.id, label);
    }
  });
  const local = new Set(project.sources);
  const seeds = new Map<string, Fn[]>();
  const location = (node: ts.Node) => point(sourceLocation(root, node));
  function register(fn: Fn) {
    const p = location(fn);
    const id = [p.file, p.line, p.column].join(":");
    return id;
  }
  function components(entry: RenderEntry) {
    const found: Fn[] = [];
    const wrappers: Fn[] = [];
    function walk(node: ts.Node) {
      const target = ts.isJsxElement(node) ? node.openingElement.tagName :
        ts.isJsxSelfClosingElement(node) ? node.tagName : entry.component && entry.node === node ? node : undefined;
      if (target) {
        const fn = renderFunction(project.checker, target, true);
        if (fn && local.has(fn.getSourceFile())) {
          const children = ts.isJsxElement(node) && node.children.some(child =>
            ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child));
          if (children && ts.isJsxElement(node) && /\bchildren\b/.test(fn.getText())) {
            wrappers.push(fn);
            node.children.forEach(walk);
          } else found.push(fn);
          return;
        }
      }
      if (ts.isJsxElement(node) || ts.isJsxFragment(node)) node.children.forEach(walk);
      else if (!ts.isJsxSelfClosingElement(node) && !ts.isFunctionLike(node)) ts.forEachChild(node, walk);
    }
    walk(entry.node);
    return { roots: [...new Set(found)], wrappers };
  }
  for (const { path, entries, source } of routes.values()) {
    if (pages.get(path)?.redirect) continue;
    const views = entries.map(components);
    const leaf = views.pop();
    const roots = leaf?.roots ?? [];
    const layouts = [...new Set([...views.flatMap(v => [...v.wrappers, ...v.roots]), ...leaf?.wrappers ?? []])];
    seeds.set(path, [...layouts, ...roots]);
    pages.set(path, {
      id: path, path, source: point(source), roots: roots.map(register), layouts: layouts.map(register),
      name: path, reason: roots.length ? undefined : "라우트 원본의 렌더 함수 선언을 확인하지 못했습니다."
    });
  }
  const graph = componentGraph(root, project, [], new Map(), seeds);
  const all = new Map(graph.components.map(c => [c.id, c]));
  for (const page of pages.values()) {
    page.roots = page.roots.filter(id => all.has(id));
    page.layouts = page.layouts.filter(id => all.has(id));
    const name = all.get(page.roots[0])?.name;
    if (name && name !== "default") page.name = name;
  }
  const board: SourceBoard = {
    version: 1, name: basename(root), pages: [...pages.values()], graph,
    actions: [], facts: [], images: [], insights: [], notes: []
  };
  if (!routes.size) board.notes.push("등록 화면이나 React 렌더 시작점을 확인하지 못했습니다.");
  if (graph.truncated || model.truncated) board.notes.push("정적 분석 한도에 도달해 일부 하위 호출이 빠질 수 있습니다.");
  collectBoardRelations(board, root, project, model.goals, labels, location);
  return board;
}
