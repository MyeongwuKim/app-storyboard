import fs from 'node:fs'
import dagre from '@dagrejs/dagre'
import { createGraph } from './graph.js'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { validate } from '../runner/check.mjs'
import { json } from '../runner/files.mjs'

// 주 이동만 Dagre 순서에 반영한다. 진입점과 공통 메뉴를 먼저 두고 하위 경로를 같은 열에 둔다.
function pageOrder(board) {
  const g = new dagre.graphlib.Graph().setGraph({ rankdir: 'LR', ranker: 'longest-path' })
  const owner = new Map()
  const { target, kind, flows } = createGraph(board)
  board.screens.forEach((s, i) => {
    g.setNode(String(i), { width: board.project.width, height: board.project.height })
    for (const id of s.states.length ? s.states : [s.id]) owner.set(id, String(i))
  })
  for (const t of board.transitions) {
    const to = owner.get(target(t))
    if (to === undefined) continue
    for (const id of [t.from].flat()) {
      const from = owner.get(id)
      if (kind(t, id) === 'page' && from !== undefined && from !== to && !g.hasEdge(from, to))
        g.setEdge(from, to, {})
    }
  }
  dagre.layout(g)
  const ordered = g
    .nodes()
    .sort((a, b) => g.node(a).x - g.node(b).x || g.node(a).y - g.node(b).y)
    .map(Number)
  const paths = board.screens.map((s) => board.routes.find((r) => r.id === s.routeRef).path)
  const home = board.routes.find((r) => r.path === '/')
  const entry = paths.indexOf(home?.redirect || '/')
  const first =
    entry < 0
      ? Math.max(
          0,
          board.screens.findIndex((s) => s.defaultStateRef),
        )
      : entry
  const main = new Set([first])
  const start = board.screens[first]?.defaultStateRef
  for (const t of flows(start)) {
    const to = owner.get(target(t))
    if (to !== undefined && kind(t, start) === 'nav') main.add(Number(to))
  }
  // 공통 탭이 없어도 다른 등록 경로의 상위 페이지인 메뉴와 상세 페이지를 함께 둔다.
  const count = Math.ceil(Math.sqrt(ordered.length * 1.35))
  for (const i of ordered) {
    if (main.size >= count) break
    if (
      paths.some((p) => p.startsWith(paths[i] + '/')) &&
      ![...main].some((k) => paths[i].startsWith(paths[k] + '/'))
    )
      main.add(i)
  }
  const roots = [...main],
    columns = roots.map((i) => [i])
  const other = []
  for (const i of ordered) {
    if (main.has(i)) continue
    const parent = roots
      .filter((k) => paths[i].startsWith(paths[k] + '/'))
      .sort((a, b) => paths[b].length - paths[a].length)[0]
    const parents = roots.filter((k) => g.hasEdge(String(k), String(i)))
    const onlyParent =
      parents.length === 1 && columns[roots.indexOf(parents[0])].length < Math.ceil(ordered.length / count)
    const key = parent ?? (onlyParent ? parents[0] : undefined)
    if (key !== undefined) columns[roots.indexOf(key)].push(i)
    else other.push(i)
  }
  if (roots.length === 1) return { order: [first, ...ordered.filter((i) => i !== first)], columns: [] }

  for (const i of other) {
    if (columns.length < count) columns.push([i])
    else columns.reduce((a, b) => (a.length <= b.length ? a : b)).push(i)
  }
  return { order: columns.flat(), columns }
}

const icons = {
  structure: 'M9 3h6v5H9z M12 8v4 M5 16v-4h14v4 M2 16h6v5H2z M16 16h6v5h-6z',
  board: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  linked: 'M3 3h7v6H3z M14 15h7v6h-7z M6 9v6q0 3 3 3h5 M10 6h5q3 0 3 3v6',
  focus: 'M4 4h16v16H4z M14 4v16',
  filters: 'M3 6h5m4 0h9M3 12h11m4 0h3M3 18h3m4 0h11M8 4v4h4V4zM14 10v4h4v-4zM6 16v4h4v-4z',
  expand: 'M12 2 2 7l10 5 10-5z M2 12l10 5 10-5 M2 17l10 5 10-5',
  wires: 'M4 16h5v5H4z M15 3h5v5h-5z M6.5 16v-2q0-3 3-3h5q3 0 3-3',
  fit: 'M8 3H3v5 M16 3h5v5 M8 21H3v-5 M16 21h5v-5',
  center:
    'M12 1v5 M12 18v5 M1 12h5 M18 12h5 M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0 M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  map: 'M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3z M9 3v15 M15 6v15',
  menu: 'M3 5h18v14H3z M10 5v14',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 11v5 M12 8v.3',
  find: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6',
}
const icon = (key) =>
  `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[key]}"/></svg>`
const tool = (id, title, label = '') =>
  `<button id="${id}" title="${title}" aria-label="${title}">${icon(id)}${label && '<span>' + label + '</span>'}</button>`

// 검증된 데이터는 비실행 영역에만 삽입하고 정해진 뷰어 코드 한 개만 허용한다.
export function render(input, explorer = {}) {
  const context = Buffer.from(JSON.stringify(explorer)).toString('base64')
  const payload = Buffer.from(JSON.stringify(validate(input))).toString('base64')
  const read = (name) => fs.readFileSync(new URL(name, import.meta.url), 'utf8')
  const app = ['graph.js', 'labels.js', 'camera.js', 'explorer.js', 'layers.js', 'data-flow.js', 'simulator.js', 'questions.js', 'assistant.js', 'workbench.js', 'interaction.js', 'viewer.js',
    ...(explorer.comparisonFrame ? ['frame.js'] : [])]
    .map(read)
    .join('\n;\n')
  const signature = createHash('sha256').update(app).digest('base64')
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; connect-src 'none'; form-action 'none'; script-src 'sha256-${signature}'; style-src 'unsafe-inline'; font-src data:; img-src data:">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Source storyboard</title>
<style>${read('board.css')}\n${read('explorer.css')}\n${read('layers.css')}\n${read('data-flow.css')}\n${read('simulator.css')}\n${read('assistant.css')}\n${read('workbench.css')}</style></head>
<body>
<header id="bar">${tool('menu', '페이지 목록')}
<svg width="30" height="30" viewBox="0 0 32 32" fill="none"><rect width="32" height="32" rx="9" fill="#165c54"/><path d="M8 9h6v14H8zm10 0h6v6h-6zm0 9h6v5h-6z" fill="#d8ffba"/></svg>
<strong id="title"></strong><div class="spacer"></div>
<nav class="seg" aria-label="탐색 모드">${tool('structure', '프로젝트 구조', '프로젝트 구조')}${tool('board', '스토리보드', '스토리보드')}${tool('linked', '사용자 흐름', '사용자 흐름')}${tool('focus', '컴포넌트', '컴포넌트')}</nav>
<div class="spacer"></div><button id="develop" aria-haspopup="true" aria-expanded="false" aria-controls="devMenu">개발 도구 <span>⌄</span></button>${tool('info', '분석 정보', '분석 정보')}</header>
<main id="workspace"><aside id="index"><div class="section"><b>프로젝트</b><span id="count"></span></div>
<label class="search">${icon('find')}<input id="find" type="search" aria-label="페이지 찾기" placeholder="페이지, 컴포넌트, 경로 검색"></label><div id="pages"></div></aside>
<section id="desk"><header id="tools">
<button id="selection" title="선택한 페이지의 상세 정보"></button>
<select id="device" aria-label="표시 디바이스" hidden></select>
<span id="scope">HTML 재구성</span>
<button id="stateOnly" aria-pressed="false" hidden title="현재 연결 깊이에서 도착 상태를 묶지 않고 개별 화면으로 표시">상태별</button>
<select id="depth" aria-label="연결 깊이" hidden><option value="1">1단계</option><option value="2">2단계</option><option value="3">3단계</option></select>
${tool('filters', '연결 종류', '연결 필터')}
<div class="spacer"></div>${tool('expand', '상태 펼치기', '상태 펼치기')}${tool('wires', '연결선', '연결선')}${tool('map', '미니맵')}
</header>
<section id="filterMenu" hidden aria-label="연결 종류"><header><b>연결 종류</b><button id="mainFlows">주요 흐름</button><button id="allFlows">모두</button></header><div id="types"></div><button id="unresolved" hidden></button><button id="applyFilters">닫기</button></section>
<div id="journey" role="status" hidden></div>
<div id="stage">
<div id="viewport" tabindex="0" aria-label="스토리보드 캔버스"><div id="paper"><svg id="edges" aria-label="동작 연결선"></svg><div id="cards"></div></div></div>
<svg id="minimap" aria-label="미니맵 · 누르거나 드래그하여 이동" hidden></svg>
</div>
<footer id="legend"><span id="viewing"></span><div class="spacer"></div>
<div id="keys"><span class="solid">소스</span><span class="dash">추론</span><span class="dot">미확인</span><span class="routeOnly">경로만</span></div>
<div class="scale">${tool('center', '선택 화면 맞춤 (2)')}${tool('fit', '전체 맞춤 (1)')}<button id="minus" aria-label="축소">−</button><button id="reset" title="100% 복원 (0)" aria-label="100% 복원"></button><button id="plus" aria-label="확대">+</button></div>
</footer></section>
<aside id="detail" hidden><header><b id="heading"></b><div class="spacer"></div><button id="close" aria-label="상세 닫기">✕</button></header><div id="facts"></div></aside>
</main><div id="notice" role="status" hidden></div>
<nav id="devMenu" hidden aria-label="개발 도구"></nav><template id="context">${context}</template><template id="input">${payload}</template><template id="order">${JSON.stringify(pageOrder(input))}</template><script type="module">${app}</script></body></html>`
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [src, dst] = process.argv.slice(2)
  fs.writeFileSync(dst, render(json(src)))
}
