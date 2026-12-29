import { InternalFlow, useImageStatus } from "./source-board-flow.js";
import { useEffect, useMemo, useState } from "react";
import { Background, Controls, ReactFlow, ViewportPortal, type Node, type NodeProps } from "@xyflow/react";
import type { BoardImage, BoardPage, SourceBoard } from "@app-storyboard/core/board-model";
import { arrangeGroup } from "./board-layout.js";
import { orthogonalPath, segments } from "./board-edge-routing.js";
import { destination, pageIndex, sharedLinks } from "./source-board-index.js";
import { useText } from "./language.js";

type PageNode = Node<{
  expand: (id: string) => void; page: BoardPage; image?: BoardImage; count: number; active: boolean; open: (page: BoardPage) => void;
}, "page">;
type Link = { from: string; to: string };
const width = 282, height = 118;
const types = { page: PageCard };

function PageCard({ data }: Pick<NodeProps<PageNode>, "data">) {
  const t = useText();
  const { page, image } = data;
  const status = useImageStatus(image);
  return <div className="sb-card"><button className="sb-node" type="button" data-selected={data.active}
    style={{ width, height }} title={page.name + " · " + page.path} onClick={() => data.open(page)}>
    {image?.file && <img src={"/" + image.file} alt="" />}
    <span>
      <strong>{image?.title || page.name}</strong>
      <code>{page.path}</code>
      <small>{status}
        {" · " + t("Actions", "동작") + " " + data.count}</small>
    </span>
  </button>
    <button type="button" className="sb-expand nodrag" title={page.name}
      onClick={() => data.expand(page.id)}>{t("Flows","흐름")} ↗</button>
  </div>;
}

/** 대표 경로만 배치하고 동일 페이지 쌍의 조건별 동작은 상세 보기에 유지한다. */
function arrange(board: SourceBoard) {
  const links = new Map<string, Link>();
  const counts = new Map<string, number>();
  function connect(from: string, path?: string) {
    const to = destination(board, path)?.id;
    if (to && to !== from) links.set(JSON.stringify([from, to]), { from, to });
  }
  const menu = new Set(sharedLinks(board).map(link => link.action.id));
  const pages = board.pages.filter(page => !page.redirect);
  for (const page of pages) {
    const { actions, shared } = pageIndex(board, page);
    counts.set(page.id, actions.length - shared.size);
    for (const action of actions) {
      if (action.kind === "navigate" && !shared.has(action.id) && !menu.has(action.id)) connect(page.id, action.target);
    }
  }
  const paths = [...links.values()];
  const { positions } = arrangeGroup({ kind: "root", title: board.name, id: "pages", ids: pages.map(page => page.id) },
    paths, width, () => height);
  // 캡처 보드의 긴 연결 라벨이 없으므로 카드 사이 여백도 줄인다.
  for (const point of positions.values()) {
    point.x *= .89;
    point.y *= .84;
  }
  const boxes = [...positions.values()].map(({x, y}) => ({ left: x - 16, top: y - 13, bottom: y + height + 13, right: x + width + 16 }));
  const used: ReturnType<typeof segments> = [];
  const lines = paths.flatMap(({from, to}) => {
    const start = positions.get(from), end = positions.get(to);
    if (!start || !end) return [];
    const a = { x: start.x + width, y: start.y + height / 2 };
    const b = { x: end.x, y: end.y + height / 2 };
    const points = orthogonalPath({ ...a, x: a.x + 16 }, { ...b, x: b.x - 16 }, boxes, used);
    if (!points) return [];
    used.push(...segments(points));
    return [{ from, to, d: "M " + [a, ...points, b].map(p => p.x + " " + p.y).join(" L ") }];
  });
  return { pages, positions, lines, counts, paths };
}

/** 공통 탭을 별도 메뉴로 두고 페이지 이동만 그린다. 캡처가 없으면 JSX 경로 카드를 사용한다. */
export function SourceMap({ board, selected, open }: {
  board: SourceBoard; selected: BoardPage; open: (page: BoardPage) => void;
}) {
  const t = useText();
  const media = useMemo(() => window.matchMedia("(max-width: 700px)"), []);
  const [mobile, setMobile] = useState(media.matches);
  const [expanded, expand] = useState<string>();
  const flow = expanded && <InternalFlow board={board} id={expanded} dismiss={() => expand(undefined)} />;
  const [hover, highlight] = useState<string>();
  useEffect(() => {
    const update = () => setMobile(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [media]);
  const { pages, positions, lines, counts, paths } = useMemo(() => arrange(board), [board]);
  const nodes: PageNode[] = pages.map(page => ({
    id: page.id, type: "page", position: positions.get(page.id)!, width, height,
    data: { page, open, expand, active: selected.id === page.id, count: counts.get(page.id) ?? 0,
      image: board.images.find(image => image.page === page.id && image.kind === "capture" && image.file)
        ?? board.images.find(image => image.page === page.id && image.file)
        ?? board.images.find(image => image.page === page.id) },
  }));
  // 작은 화면에서 전체 지도를 축소하면 글자를 읽기 어려워 각 카드 아래에 연결된 목적지를 나열한다.
  if (mobile) return <div className="sb-mobile-map">{nodes.map(node => <section key={node.id}>
    <PageCard data={node.data} />
    {paths.filter(link => link.from === node.id).map(({to}) => {
      const target = pages.find(page => page.id === to);
      return target && <button key={to} className="sb-direct" onClick={() => open(target)}>↳ {target.path}</button>;
    })}
  </section>)}{flow}</div>;
  return <div className="sb-map">
    <ReactFlow<PageNode> nodes={nodes} nodeTypes={types} nodesDraggable={false} nodesConnectable={false}
      onNodeMouseEnter={(_,node) => highlight(node.id)} onNodeMouseLeave={() => highlight(undefined)}
      elementsSelectable={false} nodesFocusable={false} minZoom={0.12} maxZoom={2} fitView fitViewOptions={{padding:.08, maxZoom:1}}>
      <Background color="#dcd8e8" gap={22} />
      <ViewportPortal>
        <svg className="sb-links" aria-hidden="true"><defs>
          <marker id="sb-tip" markerWidth="7" markerHeight="7" refX="6.5" refY="3.5" orient="auto">
            <path fill="#8273c8" d="M0,0 L7,3.5 L0,7 Z" />
          </marker></defs>
          {lines.map(({d, from, to}, i) => <path key={i} d={d} opacity={!hover || hover === from || hover === to ? 1 : .14}
            stroke="#8273c8" fill="none" strokeWidth="2" markerEnd="url(#sb-tip)" />)}
        </svg>
      </ViewportPortal>
      <Controls showInteractive={false} />
    </ReactFlow>
    {flow}
    <small>{t("Source routes · open a page to inspect", "소스 이동 경로 · 카드를 눌러 상세 보기")}</small>
  </div>;
}
