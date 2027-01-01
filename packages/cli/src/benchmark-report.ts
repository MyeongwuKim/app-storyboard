import type { compare, score } from "./benchmark-score.js";
type Report = {
  summary: {
    verdict: string;
    project: string;
    version: string;
    coverage: string;
    sourceChecked: boolean;
    skipped: string[];
  };
  scores: Record<string, ReturnType<typeof score>>;
  comparison?: ReturnType<typeof compare>;
  visual: { id: string; images: string[]; status: string; metrics: Record<string, number>; reason?: string }[];
  truth: unknown;
  runtimeActions: unknown;
  stages: unknown;
  unresolved: unknown;
  citations: unknown;
};
const esc = (input: unknown) =>
  String(input).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const detail = (name: string, data: unknown) =>
  `<details><summary>${esc(name)}</summary><pre>${esc(JSON.stringify(data, null, 2))}</pre></details>`;
const pct = (n: number | null) => (n === null ? "—" : (n * 100).toFixed(2) + "%");

// 로컬 보고서는 스크립트 없이 열리며 입력 데이터는 텍스트로만 출력한다.
export function reportHtml(r: Report) {
  const s = r.summary;
  return `<!doctype html><html lang="ko"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(s.project)} · Benchmark</title>
<style>body{font:15px/1.55 system-ui;background:#f4f6fb;color:#202f42;margin:auto;max-width:1140px;padding:4vw;overflow-wrap:anywhere}
small,a{color:#225bb3}h1{font-size:32px;margin:4px 0}article,section{background:white;border:1px solid #dce2ec;border-radius:15px;margin:16px 0;padding:18px;overflow:auto}
h2{font-size:19px;margin:0 0 12px}summary{cursor:pointer;padding:8px 0}pre{white-space:pre-wrap;max-height:400px;overflow:auto}
table{width:100%;border-collapse:collapse;text-align:left}td,th{padding:9px;border-bottom:1px solid #e3e8ef}
.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}img{width:100%;display:block;margin-top:8px}
.regression{color:#ac2626}.improved{color:#147957} @media(max-width:650px){.grid{grid-template-columns:1fr}}</style>
<small>APP STORYBOARD / BENCHMARK · ${esc(s.version)}</small><h1>${esc(s.project)}</h1>
${s.coverage === "sample" ? "지정 표본 평가" : "저장본 구조 검사 · 정답 미제공"} · ${s.sourceChecked ? "인용 파일 해시 일치" : "원본 대조 미확인"} · ${esc(s.verdict)}
<p><a href="board.html">재렌더링 보드</a>　<a href="report.json">JSON 원본</a></p>
${s.skipped.length ? "미검증 · " + esc(s.skipped.join(", ")) : ""}
<section><h2>평가 범위와 근거</h2>${detail("환경 · 수집량 · 비용", s)}${detail("정답 표본", r.truth)}${detail("페이지별 QA", r.stages)}${detail("미확인 전환 ID", r.unresolved)}${detail("인용 파일과 행", r.citations)}</section>
<section><h2>소스 관계 · 표본 밖 예측 제외</h2><table><tr><th>항목</th><th>TP / FP / FN</th><th>P</th><th>R</th><th>F1</th><th>표본 밖</th></tr>
${Object.entries(r.scores)
  .map(
    ([k, x]) =>
      `<tr><td>${detail(k, x)}</td><td>${x.tp} / ${x.fp} / ${x.fn}</td><td>${pct(x.precision)}</td><td>${pct(x.recall)}</td><td>${pct(x.f1)}</td><td>${x.outside}</td></tr>`,
  )
  .join("")}</table>
${detail("브라우저 동작 · 실행 불가와 미확인은 별도 집계", r.runtimeActions)}</section>
${
  r.comparison
    ? `<section><h2>기준선 대비 손실 변화</h2>${r.comparison.changes
        .filter((c) => c.status !== "stable")
        .map(
          (c) =>
            `<p class="${c.status}">${esc(c.name)} · ${esc(c.before ?? "—")} → ${esc(c.after ?? "—")} · ${c.status}</p>`,
        )
        .join("")}${detail("전체 지표", r.comparison)}</section>`
    : ""
}
<h2>시각 비교</h2>위치·크기 허용 1px · 채널 차이 12 초과 픽셀 비율 · 종합 점수 없음
${r.visual
  .map(
    (c) => `<article><h2>${esc(c.id)} · ${esc(c.status)}</h2>${esc(c.reason ?? "")}
<p>${Object.entries(c.metrics)
      .map(([k, n]) => esc(k) + " " + (k === "pixelRatio" ? pct(n) : n))
      .join(" · ")}</p>
<div class="grid">${c.images.map((file, i) => `<a href="${esc(file)}">${["원본 기준", "스토리보드", "차이"][i]}<img loading="lazy" src="${esc(file)}" alt="비교 자료"></a>`).join("")}</div>${detail("요소별 실측 · 동작 · 제외 사유", c)}</article>`,
  )
  .join("")}</html>`;
}
