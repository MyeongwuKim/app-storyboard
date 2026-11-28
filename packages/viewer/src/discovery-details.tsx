import type { AnalysisRun } from "@app-storyboard/core/result";
import { frameId } from "./flow-graph.js";

const states = { captured: "Captured", incomplete: "Incomplete", blocked: "Blocked", unattempted: "Not attempted" };
const kinds = { route: "Page", overlay: "Overlay", state: "Conditional state", component: "Component" };

function failureCategory(reason?: string) {
  if (!reason) return "Needs verification";
  if (/test preview/i.test(reason)) return "Test preview";
  if (/authentication session|login gate/i.test(reason)) return "Authentication";
  if (/entry screen was incomplete/i.test(reason)) return "Entry screen incomplete";
  if (/no executable entry|not been verified/i.test(reason)) return "Scenario or entry missing";
  if (/locator\.|supported control|unknown attribute/i.test(reason)) return "Selector or action mismatch";
  if (/failed to fetch|required .*read|HTTP \d{3}|api|sdk/i.test(reason)) return "Data or SDK unavailable";
  return "Readiness condition unmet";
}

/** 소스 검토 범위와 계획 후보를 보여준다. 관찰된 프레임이 있으면 해당 상세로 이동한다. */
export function DiscoveryDetails({ discovery, open }: { discovery: NonNullable<AnalysisRun["discovery"]>; open: (id: string) => void }) {
  const { analyzed, unanalyzed, excluded } = discovery.inventory;
  const coverage = unanalyzed ? "Partial source review" : analyzed ? "Source review complete" : "No eligible files reviewed";
  const relationships = discovery.structure?.relationshipAnalysis;
  if (discovery.wireframes) return <details className="run-diagnostics" aria-label="Source discovery">
    <summary>Source discovery</summary>
    <ul><li><strong>{coverage}</strong><p>{analyzed} files analyzed · {unanalyzed} unanalyzed · {excluded} excluded</p></li>
      {relationships && <li><strong>Feature relationships · {relationships.status}</strong>
        <p>{relationships.reviewed.length} entries reviewed · {relationships.pending.length} pending</p></li>}
      <li>{discovery.wireframes.filter(({ elements }) => elements.length).length} screens with JSX</li>
      {discovery.diagnostics.map((message, index) => <li key={index}>{message}</li>)}
    </ul>
  </details>;
  const transitions = discovery.structure?.transitions.filter(({ surface, execution }) => surface === "screen" && execution) ?? [];
  const captured = discovery.targets.filter((item) => item.status === "captured").length;
  const missing = discovery.targets.filter(({ status }) => status !== "captured");
  const classification = Object.entries(kinds).map(([kind, label]) => `${label} ${missing.filter((item) => item.kind === kind).length}`);
  const failures = new Map<string, number>();
  for (const target of missing) {
    const category = failureCategory(target.reason);
    failures.set(category, (failures.get(category) ?? 0) + 1);
  }
  return <details className="run-diagnostics" aria-label="Source discovery">
    <summary>Source discovery</summary>
    <ul>
      <li><strong>{coverage}</strong><p>{analyzed} files analyzed · {unanalyzed} unanalyzed · {excluded} excluded</p></li>
      {relationships && <li><strong>Feature relationships · {relationships.status}</strong>
        <p>{relationships.reviewed.length} entries reviewed · {relationships.pending.length} pending</p></li>}
      {transitions.map(({ id, label, execution }) => <li key={id}>
        <strong>{label} · {execution?.status}</strong>
        {execution?.reason && <p>{execution.reason}</p>}
      </li>)}
      <li><strong>{captured} of {discovery.targets.length} discovered targets captured</strong></li>
      <li><strong>Unverified targets</strong><p>{classification.join(" · ")}</p></li>
      <li><strong>Capture gaps</strong><p>{[...failures].sort((a, b) => b[1] - a[1]).map(([name, count]) => `${name} ${count}`).join(" · ")}</p></li>
      {discovery.diagnostics.map((message, index) => <li key={index}>{message}</li>)}
      {discovery.targets.map((target) => {
        const structure = discovery.structure?.screens[target.id];
        return <li key={target.id}>
        <details className="source-target">
          <summary><strong>{target.title}</strong> · {kinds[target.kind]} · {states[target.status]}</summary>
          {structure?.preview && <p>Test preview</p>}
          {structure?.duplicateOf && <p>Same screen as {structure.duplicateOf}</p>}
          {target.reason && <p>{target.reason}</p>}
          {target.group && <p>{target.group}</p>}
          {target.preconditions.map((condition, index) => <p key={index}>{condition}</p>)}
          {target.evidence.map(({ file, line, quote }, index) => <p key={index}><code>{file}:{line}</code> · {quote}</p>)}
          {target.endpoint && <button type="button" onClick={() => open(frameId(target.endpoint!))}>Open capture</button>}
          {!target.endpoint && target.kind !== "component" && !structure?.duplicateOf && <button type="button" onClick={() => open("discovery:" + target.id)}>Open source candidate</button>}
        </details>
      </li>;
      })}
    </ul>
  </details>;
}
