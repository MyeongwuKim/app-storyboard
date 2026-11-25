import { useState } from "react";
import type { ScreenElement, SourceLocation } from "@app-storyboard/core/result";

function CodeExcerpt({ heading, location }: { heading: string; location?: SourceLocation }) {
  if (!location) return <p>{heading}: Unconfirmed</p>;
  return (
    <section aria-label={heading}>
      <h4>{heading}</h4>
      <p className="capture-url">{location.file}:{location.line}</p>
      <pre>{location.snippet}</pre>
    </section>
  );
}

/** 현재 캡처의 요소를 선택하고 검증된 JSX와 이벤트 핸들러 원본을 보여준다. */
export function ElementDetails({ elements }: { elements: ScreenElement[] }) {
  const [selectedId, setSelectedId] = useState<string>();
  const selected = elements.find((element) => element.id === selectedId);
  if (!elements.length) return null;
  return (
    <section className="element-details" aria-label="Screen elements">
      <h3>Screen elements</h3>
      <ul className="instance-list">
        {elements.map((element) => (
          <li key={element.id}>
            <button type="button" aria-pressed={selectedId === element.id} onClick={() => setSelectedId(element.id)}>{element.name}</button>
          </li>
        ))}
      </ul>
      {selected && (
        <>
          {selected.reason && <p>{selected.reason}</p>}
          <CodeExcerpt heading="JSX" location={selected.source} />
          <CodeExcerpt heading="Event handler" location={selected.handler} />
        </>
      )}
    </section>
  );
}
