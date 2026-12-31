import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { render } from './render.mjs'
import { diffBoards } from './delta.mjs'

// 각 보드는 동일한 뷰어 코드와 독립된 폰트·스타일 문서를 갖는다. 파일명과 모든 사용자 텍스트는 비실행 영역에만 넣는다.
export function comparison(before,after,from,to,files) {
  const read = file=>fs.readFileSync(new URL(file,import.meta.url),'utf8')
  const encode = text=>Buffer.from(text).toString('base64')
  const frames = [before,after].map(board=>render(board,{comparisonFrame:true}))
  const meta = (board,ref)=>({
    ref, title:board.project.name, width:board.project.width,height:board.project.height,
    sources:board.sources.map(({id,file,line})=>({id,file,line})),
    screens:board.screens.map(({id,name,defaultStateRef,states})=>({id,name,defaultStateRef,states})),
    states:board.states.map(({id,name,rootRef,overlayRef})=>({id,name,rootRef,overlayRef})),
  })
  const result = diffBoards(before,after)
  if (files) result.files = files
  const summary = {pages:result.pages.length,affected:result.pages.filter(p=>p.kind!=='same').length,changes:result.changes.length,files:result.files.length}
  const packaged = [before,after].some(b=>b.design?.resources.some(r=>[r,...(r.dependencies||[])].some(d=>d.file?.split('/').includes('node_modules'))))
  const model = encode(JSON.stringify({...result,packaged,sides:[meta(before,from),meta(after,to)]}))
  const app = read('compare.js')
  const hashes = new Set([createHash('sha256').update(app).digest('base64'), ...frames.map(f=>f.match(/script-src 'sha256-([^']+)'/)[1])])
  const policy = [...hashes].map(hash=>"'sha256-"+hash+"'").join(' ')
  const html = `<!doctype html><html lang="ko"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src 'self'; base-uri 'none'; connect-src 'none'; form-action 'none'; script-src ${policy}; style-src 'unsafe-inline'; font-src data:; img-src data:">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>화면 변경 비교 · app-storyboard</title>
<style>${read('compare.css')}</style>
<header><b>화면 변경 비교</b><strong id="title"></strong><span id="summary"></span><button id="return" hidden>비교로 돌아가기</button></header>
<main><aside><h2>영향 화면</h2><input type="search" id="search" aria-label="화면 검색" placeholder="페이지 · 경로 검색">
<label><input type="checkbox" id="only" checked>변경된 화면만 보기</label><nav></nav><details><summary id="fileCount"></summary><section id="files"></section></details></aside>
<section id="pair">${['이전','이후'].map((title,i)=>`<article><div class="toolbar"><b>${title}</b><small></small><button class="open">보드 열기</button></div><select aria-label="${title} 상태"></select><iframe sandbox="allow-scripts" title="${title} 화면"></iframe><template>${encode(frames[i])}</template></article>`).join('')}</section>
<section id="diff"><div class="filters"><h2>변경 내역</h2><select id="scope" aria-label="비교 범위"><option value="page">선택 화면</option><option value="all">프로젝트 전체</option></select>
<select id="kind" aria-label="변경 종류"><option value="">모든 변경</option><option value="added">추가</option><option value="removed">삭제</option><option value="modified">수정</option></select></div>
<p id="size"></p><div id="changes"></div></section></main><template id="diffData">${model}</template><script type="module">${app}</script></html>`
  return {html,summary}
}
