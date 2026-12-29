import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { validate } from '../runner/check.mjs'
import { json } from '../runner/files.mjs'

// 검증된 데이터는 비실행 영역에만 삽입하고 정해진 뷰어 코드 한 개만 허용한다.
export function render(input) {
  const payload = Buffer.from(JSON.stringify(validate(input))).toString('base64')
  const read = (name) => fs.readFileSync(new URL(name, import.meta.url), 'utf8')
  const app = read('viewer.js')
  const signature = createHash('sha256').update(app).digest('base64')
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; connect-src 'none'; form-action 'none'; script-src 'sha256-${signature}'; style-src 'unsafe-inline'; img-src data:">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Source storyboard</title>
<style>${read('board.css')}</style></head>
<body>
<header id="bar"><button id="menu" aria-label="페이지 목록">☰</button>
<svg width="32" height="32" viewBox="0 0 32 32" fill="none"><rect width="32" height="32" rx="9" fill="#275c54"/><path d="M8 10h6v12H8zm10 0h6v6h-6zm0 9h6v3h-6z" fill="#f2ffce"/></svg>
<strong id="title"></strong><span class="subtitle">소스 스토리보드</span><div class="spacer"></div>
<span id="scope">HTML 재구성 · 동작 시뮬레이션</span>
<button id="info">분석 정보</button></header>
<main id="workspace"><aside id="index"><div class="section"><b>페이지</b><span id="count"></span></div>
<input id="find" aria-label="페이지 찾기" placeholder="이름 또는 경로 검색"><div id="pages"></div></aside>
<section id="desk"><header id="tools"><div class="seg"><button id="board" aria-pressed="true">전체 보드</button><button id="focus">화면 상세</button></div>
<button id="expand">상태 펼치기</button><button id="wires" aria-pressed="true">연결선</button>
<div class="spacer"></div>
<div class="scale"><button id="minus" aria-label="축소">−</button><button id="reset" title="기본 배율"></button><button id="plus" aria-label="확대">+</button></div></header>
<div id="viewport"><div id="paper"><svg id="edges" aria-hidden="true"></svg><div id="cards"></div></div></div>
<footer id="legend"><span class="solid">소스 근거</span><span class="dash">추론</span><span class="dot">미확인</span><span class="routeOnly">경로만</span><div class="spacer"></div><span id="help">화면을 선택하면 해당 화면의 흐름이 표시됩니다</span></footer></section>
<aside id="detail" hidden><header><b id="heading"></b><div class="spacer"></div><button id="close" aria-label="상세 닫기">✕</button></header><div id="facts"></div></aside>
</main><div id="notice" role="status" hidden></div>
<template id="input">${payload}</template><script>${app}</script></body></html>`
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [src, dst] = process.argv.slice(2)
  fs.writeFileSync(dst, render(json(src)))
}
