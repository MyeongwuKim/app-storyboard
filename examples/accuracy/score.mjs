// 하나의 동작에서 기대한 결과와 기록한 결과를 집합으로 비교한다. null은 전환이 없는 음성 사례다.
const ratio = (n, d) => d ? n / d : null;
export function score(pairs) {
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (const { truth, predicted } of pairs) {
    if (truth === predicted) {
      if (truth === null) tn++;
      else tp++;
    } else {
      if (predicted !== null) fp++;
      if (truth !== null) fn++;
    }
  }
  return { positives: tp + fn, tp, fp, fn, tn, precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn), f1: ratio(2 * tp, 2 * tp + fp + fn) };
}

// 화면은 출발 대비 별개 도착 상태, 동작은 해당 요소에서 그 상태로 가는 연결을 센다.
// 같은 주소의 상태는 앱별 독립 DOM 단언을 통과한 직후의 관측으로만 평가한다.
export function summarize(rows) {
  const checked = rows.filter(r => r.status === "checked");
  const metric = (truth, predicted) => score(checked.map(r => ({ truth: truth(r), predicted: predicted(r) })));
  const destination = r => r.change === false ? null : r.to;
  const collected = checked.filter(r => r.element).length;
  return {
    cases: rows.length, checked: checked.length,
    unexecuted: rows.filter(r => r.status === "unexecuted").length,
    indeterminate: rows.filter(r => r.status === "indeterminate").length,
    collected, collectionRate: ratio(collected, rows.length),
    screen: metric(destination, r => r.distinct ? r.address : null),
    source: metric(r => r.file + ":" + r.line + ":" + r.column, r => r.source),
    action: metric(destination, r => r.distinct && r.element ? r.address : null),
  };
}
