const $ = id=>document.getElementById(id)
const decode = node=>new TextDecoder().decode(Uint8Array.from(atob(node.content.textContent),c=>c.charCodeAt(0)))
const report = JSON.parse(decode($('diffData')))
const names = {added:'추가',removed:'삭제',modified:'수정',renamed:'이름 변경',same:'유지',route:'경로',screen:'화면',component:'컴포넌트',props:'Props',data:'데이터',transition:'이동',action:'동작',state:'상태',layout:'레이아웃',element:'요소',design:'디자인',sample:'예시 값',dependency:'의존성'}
const nav = document.querySelector('nav')
const panes = [...document.querySelectorAll('article')].map((el,i)=>{
  const meta = report.sides[i]
  const frame = el.querySelector('iframe')
  const side = i ? 'after' : 'before'
  const ref = /^[\da-f]{40,64}$/.test(meta.ref) ? meta.ref.slice(0,10) : meta.ref
  const label = el.querySelector('small')
  label.textContent = ref + ' · ' + meta.width + ' × ' + meta.height
  label.title = meta.ref
  const select = el.querySelector('select')
  select.onchange = ()=>paint()
  const open = el.querySelector('.open')
  open.onclick = ()=>{
    document.body.classList.add('live')
    $('return').hidden = false
    el.classList.add('full')
    paint()
  }
  frame.onload = ()=>paint()
  frame.srcdoc = decode(el.querySelector('template'))
  return {el,frame,meta,select,side,open,sources:new Map(meta.sources.map(s=>[s.id,s]))}
})
$('return').onclick = ()=>{
  $('return').hidden = true
  document.body.classList.remove('live')
  for (const {el} of panes) el.classList.remove('full')
  paint()
}
function append(parent,tag,text,cls) {
  const el = document.createElement(tag)
  el.textContent = text
  if (cls) el.className = cls
  parent.append(el)
  return el
}
let selected, focused
function paint() {
  for (const {el,frame,side,select} of panes) {
    frame.contentWindow.postMessage({kind:'source-preview',screen:selected?.[side],state:select.value,
      marked:focused?.[side+'Elements'] || [],live:el.classList.contains('full')},'*')
  }
}
function displayChanges() {
  const all = $('scope').value === 'all'
  const changes = all ? report.changes : selected?.changes || []
  const rows = changes.filter(c=>!$('kind').value || c.kind === $('kind').value)
  focused = null
  const box = $('changes')
  box.replaceChildren()
  if (!rows.length) append(box,'p','이 범위에 해당하는 변경이 없습니다.')
  for (const c of rows) {
    const row = append(box,'button','')
    row.dataset.category = c.category
    row.dataset.kind = c.kind
    append(row,'strong',names[c.kind]+' · '+(names[c.category]||c.category))
    append(row,'span',c.label)
    row.onclick = ()=>{
      box.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed','false')
      row.setAttribute('aria-pressed','true')
      focused = c
      if (all) {
        const related = report.pages.filter(p=>p.changes.some(change=>JSON.stringify(change)===JSON.stringify(c)))
        if (related.length===1 && selected!==related[0]) {
          $('search').value=''
          $('only').checked=false
          choose(related[0],true)
        }
      }
      // 정확한 상태 루트가 하나뿐일 때만 해당 상태로 전환한다.
      if (c.category==='state') {
        for (const {meta,side,select} of panes) {
          const ids = new Set(c[side+'Elements'])
          const matches = meta.states.filter(s=>ids.has(s.overlayRef||s.rootRef) && [...select.options].some(o=>o.value===s.id))
          if (matches.length===1) select.value = matches[0].id
        }
      }
      paint()
    }
    for (const {side,sources} of panes) {
      const list = (c[side+'Refs'] || []).map(id=>sources.get(id)).filter(Boolean)
      if (list.length) append(row,'small',(side==='before'?'이전':'이후')+' · '+list.map(s=>s.file+':'+s.line).join(', '))
    }
  }
  paint()
}
function choose(p,keep=false) {
  selected = p
  for (const {meta,select,side,open} of panes) {
    const page = meta.screens.find(s=>s.id===p?.[side])
    select.replaceChildren()
    for (const id of page?.states || []) select.add(new Option(meta.states.find(s=>s.id===id)?.name || id,id))
    select.value = page?.defaultStateRef || page?.states[0] || ''
    if (!select.length) select.add(new Option(page ? '미구성' : '해당 화면 없음',''))
    select.disabled = select.length<2
    open.disabled = !page
  }
  list()
  if (!keep) displayChanges()
}
function list(refresh=false) {
  const needle = $('search').value.trim().toLowerCase()
  const visible = report.pages.filter(p=>(!$('only').checked||p.kind!=='same') && (p.name+' '+p.path).toLowerCase().includes(needle))
  if (refresh && !visible.includes(selected)) return choose(visible[0])
  nav.replaceChildren()
  for (const p of visible) {
    const row = append(nav,'button','')
    row.dataset.kind = p.kind
    row.setAttribute('aria-current',String(p===selected))
    append(row,'small',names[p.kind]+' · '+p.changes.length)
    append(row,'b',p.name)
    append(row,'span',p.path)
    row.onclick = ()=>choose(p)
  }
  if (!visible.length) append(nav,'p','해당 화면이 없습니다.')
}
$('search').oninput = $('only').onchange = ()=>list(true)
$('scope').onchange = $('kind').onchange = displayChanges
const affected = report.pages.filter(p=>p.kind!=='same')
$('only').checked = !!affected.length
$('title').textContent = report.sides[1].title
$('summary').textContent = '화면 '+report.pages.length+'개 중 '+affected.length+'개 변경'
$('fileCount').textContent = '변경 파일 '+report.files.length
for (const f of report.files) append($('files'),'p',[names[f.kind],f.previous,f.file].filter(Boolean).join(' · '))
$('size').textContent = '소스 재구성 · 예시 값은 별도 구분합니다. 항목을 누르면 현재 상태에 연결된 요소를 강조합니다.'
if(report.packaged) $('size').textContent += ' 설치 패키지의 자산은 Git 대조에서 제외했습니다.'
choose(affected.find(p=>p.before && p.after) || affected[0] || report.pages[0])
