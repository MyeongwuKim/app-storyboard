import { MarkerType } from "@xyflow/react";
import type { Edge } from "@xyflow/react";
import type { AnalysisRun, ObservedTransition } from "@app-storyboard/core/result";

export type TransitionEndpoint = ObservedTransition["to"];
export type TransitionEdge = Edge<{ destination: TransitionEndpoint }>;

/**
 * 연결된 화면을 앞에, 연결 없는 시작 화면을 별도 줄에 배치한다.
 * 양방향 전이는 서로 다른 포트를 사용해 각각 선택할 수 있게 한다.
 */
export function buildFlowGraph(run: AnalysisRun, open: (destination: TransitionEndpoint) => void) {
  const screens = new Map(run.screens.map((screen) => [screen.id, screen]));
  const transitions = run.transitions.filter(({ from, to }) => from.screenId !== to.screenId);
  const connected = new Set(transitions.flatMap(({ from, to }) => [from.screenId, to.screenId]));
  const ordered = [...run.screens.filter(({ id }) => connected.has(id)), ...run.screens.filter(({ id }) => !connected.has(id))];
  const columns = Math.min(2, ordered.length);
  const looseStart = Math.ceil(connected.size / columns) * columns;
  const positions = new Map(ordered.map(({ id }, index) => {
    const cell = index < connected.size ? index : looseStart + index - connected.size;
    return [id, { x: (cell % columns) * 416, y: Math.floor(cell / columns) * 300 }];
  }));

  const edges: TransitionEdge[] = transitions.map(({ from, to, trigger }, index) => {
    const origin = positions.get(from.screenId)!;
    const target = positions.get(to.screenId)!;
    const horizontal = origin.y === target.y;
    const forward = horizontal ? origin.x < target.x : origin.y < target.y;
    const sourceSide = horizontal ? (forward ? "right" : "left") : (forward ? "bottom" : "top");
    const targetSide = horizontal ? (forward ? "left" : "right") : (forward ? "top" : "bottom");
    const label = trigger === "direct-url" ? "Direct URL visit" : "Element click";
    return {
      id: `transition-${index}`,
      source: from.screenId,
      target: to.screenId,
      sourceHandle: sourceSide + "-out",
      targetHandle: targetSide + "-in",
      markerEnd: { type: MarkerType.ArrowClosed, width: 19, height: 19, color: "#3f6550" },
      style: { stroke: "#3f6550", strokeWidth: 2 },
      label,
      labelStyle: { fill: "#2c513d", fontSize: 13 },
      labelBgStyle: { fill: "#eef1e9" },
      ariaLabel: `${screens.get(from.screenId)!.title} → ${screens.get(to.screenId)!.title} (${label})`,
      ariaRole: "button",
      data: { destination: to },
      domAttributes: {
        onKeyDown: (event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          open(to);
        },
      },
    };
  });
  return { positions, edges };
}
