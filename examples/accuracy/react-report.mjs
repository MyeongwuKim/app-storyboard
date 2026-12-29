// 비교 결과를 팀이 공유할 때 원본 폴더 경로와 브라우저 저장소는 남기지 않는다.
const fmt = n => n == null ? "—" : (n*100).toFixed(1);
const labels = {
  screens:"도착 상태", source:"JSX 위치", actions:"자동 클릭 전환", effects:"소스에서 추론한 효과",
  props:"렌더링된 콜백 전달", reads:"모의 GET 응답",
};
const spread = x => [x.mean,x.min,x.sd].map(fmt).join(" / ") + " (" + x.n + ")";

export function markdown(reports) {
  const lines = ["# React 자동 탐색 벤치마크", "",
    "모든 수집은 루트 주소 하나와 로컬 모의 응답만 사용했다. 별도 브라우저에서 검증한 정답표는 자동 탐색에 전달하지 않았다.",
    "화면은 URL과 제목으로 구분했다. 클릭은 실제로 누른 요소의 원본 파일·줄·열과 도착 상태가 모두 일치해야 인정했다.",
    "같은 결과의 반복 관측은 한 번만 세고, 추가로 관측한 다른 도착은 오탐으로 셌다. 직접 주소 방문과 자동 클릭은 구분했다.",
    "효과는 호출 그래프의 상태 갱신·라우터 호출 추론이다. 모의 GET은 해당 화면에서 응답을 관측했는지만 확인한다. AI 예측과 운영 API는 평가하지 않았다.",
    reports[0].groups.independent
      ? "결과는 별도 검증 표본에 한정된다. 변화가 없는 조작에서 전환이 기록되지 않았다는 사실만으로 성공을 인정하지 않았다."
      : "결과는 두 표본 앱의 범위에 한정된다. 수동 검증용 조작과 별도로, 상태 변화가 없는 조작에서 전환이 기록되지 않았다는 사실만으로 성공을 인정하지 않았다.",
    ""];
  for(const {environment,groups} of reports){
    lines.push("## "+environment.phase, "", "Node "+environment.node+" · Chromium "+environment.chromium,
      "", "정답표 `"+environment.digest+"`", "", "엔진 `"+environment.engine+"`", "");
    for(const [group,{summary,runs}] of Object.entries(groups)){
      lines.push("### "+group+" · "+summary.completed+"/"+summary.planned+"회", "",
        "각 지표는 평균 / 최솟값 / 모집단 표준편차 (정의된 회차 수) 순이다. 단위는 %이며 표준편차는 %p로 표시했다.", "",
        "|항목|정밀도|재현율|F1|", "|---|---|---|---|");
      for(const [key,label] of Object.entries(labels)){
        const v=summary[key];
        if(v) lines.push("|"+[label,spread(v.precision),spread(v.recall),spread(v.f1)].join("|")+"|");
      }
      lines.push("", "회차별 전환 결과가 달라진 사례 "+summary.changed.length+"개", "");
      for(const [i,r] of runs.entries()){
        if(r.error){ lines.push("- "+(i+1)+"회 실패 · "+r.error); continue; }
        lines.push("- "+(i+1)+"회 · 요소 수집 "+r.collected+"/"+r.cases+" · 루트에서 연속 클릭으로 연결 "+
          r.connected+"/"+r.metrics.actions.positives+" · 미준비 프레임 "+r.notReady+" · 중복 상태 "+r.duplicates+" · 표본 밖 클릭 "+r.unknownClicks,
          "  - TP/FP/FN · "+Object.entries(r.metrics).map(([k,m])=>labels[k]+" "+m.tp+"/"+m.fp+"/"+m.fn).join(" · "));
        const causes = Object.groupBy(r.rows.filter(x=>x.missing),x=>x.missing);
        for(const [reason,rows] of Object.entries(causes))
          lines.push("  - "+reason+" · "+rows.map(x=>x.id).join(", "));
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}
