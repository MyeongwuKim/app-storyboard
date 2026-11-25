import type { CallGraph } from "@app-storyboard/core/result";

/** 정적 호출의 방향, 호출부, 함수 원본과 경계를 함께 표시한다. */
export function CallRelations({ graph }: { graph: CallGraph }) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  return (
    <section aria-label="Static call graph">
      <h4>Static call graph</h4>
      <p>{nodes.get(graph.entryId)?.name}</p>
      <ul className="call-relations">
        {graph.edges.map(({ from, to, location, relation }, index) => {
          const target = nodes.get(to);
          return (
            <li key={index}>
              <details>
                <summary>{nodes.get(from)?.name} → {target?.name}</summary>
                <p>{relation === "returns-handler" ? "Returns handler · Hook" : target?.kind}</p>
                <p>Call site · {location.file}:{location.line}:{location.column}</p>
                <pre>{location.snippet}</pre>
                {target?.source && <><p>{target.source.file}:{target.source.line}:{target.source.column}</p><pre>{target.source.snippet}</pre></>}
                {target?.reason && <p>{target.reason}</p>}
              </details>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
