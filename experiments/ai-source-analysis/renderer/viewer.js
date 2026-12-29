'use strict'
// 원본 소스나 핸들러에는 접근하지 않는다. 검증된 JSON을 읽어 문서 안에서만 상태를 전환한다.
const $ = (id) => document.getElementById(id)
const bytes = Uint8Array.from(atob($('input').content.textContent), (s) => s.charCodeAt(0))
const data = JSON.parse(new TextDecoder().decode(bytes))
const project = data.project
const index = new Map(
  Object.values(data)
    .filter(Array.isArray)
    .flat()
    .map((x) => [x.id, x]),
)
const get = (id) => index.get(id)
const statuses = {
  sample: '예시 데이터',
  reconstructed: 'HTML 재구성',
  partial: '부분 재구성',
  structure: '구조만',
  unknown: '미확인',
  original: '원본 렌더링',
  source: '소스 근거',
  inferred: 'AI 추론',
}
const pathOf = (s) => get(s.routeRef).path
const flows = (id) => data.transitions.filter((t) => [t.from].flat().includes(id))
// 경로 근거는 도착 화면의 재구성 진행 여부와 독립적이다.
const routePage = (t) => data.screens.find((s) => s.routeRef === t.destinationRouteRef)
const destination = (t) => get(t.to)
function rowFor(t) {
  const b = t.binding
  if (b)
    return get(b.sampleRef).data.find((row) => Object.hasOwn(row, b.key) && String(row[b.key]) === b.value)
}
function bound(t, el) {
  if (!t.binding) return true
  for (let p = el; p; p = p.parentElement) {
    if (p.dataset?.repeat === t.binding.sampleRef)
      return get(t.binding.sampleRef).data[p.dataset.row] === rowFor(t)
  }
  return false
}
function pathLabel(t) {
  const route = get(t.destinationRouteRef) || get(get(destination(t)?.screenRef)?.routeRef)
  if (!route) return ''
  const row = rowFor(t)
  const bind = (s) => s.replace(/{{([^{}]+)}}/g, (_, key) => String(row[key]))
  const path = route.path.replace(/(^|\/):([A-Za-z0-9_]+)(\?)?/g, (literal, slash, name, optional) => {
    if (Object.hasOwn(t.params || {}, name))
      return slash + encodeURIComponent(bind(t.params[name]).toWellFormed())
    return optional && t.params ? '' : literal
  })
  const query = new URLSearchParams()
  for (const [name, value] of Object.entries(t.query || {})) query.set(name, bind(value))
  return path + (query.size ? '?' + query : '') + (t.preserveQuery ? ' · 기존 쿼리 유지' : '')
}
const destLabel = (t) => destination(t)?.name || pathLabel(t) || '미확인'
function report(parent, r) {
  const progress = data.metadata.progress?.find((x) => x.routeRef === r.id)
  if (!progress) return
  const stages = {
    pending: '분석 대기',
    source: '소스 확인',
    visualized: 'HTML 구성 · QA 대기',
    blocked: '미완료',
  }
  const d = add(parent, 'details')
  add(
    d,
    'summary',
    stages[progress.stage] + (progress.issues.length ? ' · 확인 필요 ' + progress.issues.length + '건' : ''),
  )
  for (const issue of progress.issues) add(d, 'div', issue, 'code')
}
const ranked = data.screens.slice().sort((a, b) => {
  const weight = (s) => (s.states.length ? 100 + flows(s.defaultStateRef).length + s.states.length : 0)
  return weight(b) - weight(a)
})
let page = ranked[0],
  current = get(page.defaultStateRef)
let expanded = new Set(),
  focus = false,
  zoom = 1,
  wires = true,
  frame = 0,
  timer
let cardMap = new Map()
function add(parent, tag, text, cls) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text !== undefined) n.textContent = text
  parent.append(n)
  return n
}
function button(parent, label, action, cls) {
  const b = add(parent, 'button', label, cls)
  b.onclick = action
  return b
}
const facts = $('facts'),
  pane = $('detail'),
  view = $('viewport')
function notify(text) {
  $('notice').textContent = text
  $('notice').hidden = false
  clearTimeout(timer)
  timer = setTimeout(() => ($('notice').hidden = true), 2600)
}
function panel(title) {
  $('heading').textContent = title
  pane.hidden = false
  facts.replaceChildren()
  facts.scrollTop = 0
  $('index').classList.remove('open')
}
function references(parent, refs) {
  for (const id of new Set(refs)) {
    const s = get(id)
    add(
      parent,
      'div',
      s.file + '  L' + s.line + (s.end ? '–' + s.end : '') + (s.symbol ? ' · ' + s.symbol : ''),
      'code',
    )
  }
}
function info() {
  panel('분석 정보')
  add(facts, 'h4', project.name + ' · ' + project.width + ' × ' + project.height)
  add(facts, 'p', project.notes)
  add(facts, 'p', project.stack.join(' · '))
  add(facts, 'h4', '분석 범위')
  add(
    facts,
    'p',
    data.routes.length +
      '개 등록 항목 · ' +
      data.screens.length +
      '개 페이지 · ' +
      data.states.length +
      '개 상태 · ' +
      data.transitions.length +
      '개 관계',
  )
  add(
    facts,
    'p',
    '버튼을 누르면 JSON에 기록된 결과로만 이동합니다. 입력, API와 실제 사용자 동작은 실행하지 않습니다.',
  )
  add(facts, 'h4', '분석 근거')
  add(facts, 'div', data.metadata.model + ' · ' + data.metadata.revision, 'code')
  add(facts, 'h4', '공통 레이아웃')
  for (const l of data.layouts) {
    add(facts, 'b', l.name)
    references(facts, l.sourceRefs)
  }
  add(facts, 'h4', '전체 경로')
  for (const r of data.routes) routeFact(facts, r)
}
function routeFact(parent, r) {
  const d = add(parent, 'details')
  add(d, 'summary', r.path + (r.redirect ? ' → ' + r.redirect : ''))
  add(d, 'p', [get(r.componentRef)?.name, r.condition, r.reason].filter(Boolean).join(' · '))
  report(d, r)
  references(d, r.sourceRefs)
}
function inspectAction(t, where) {
  const a = get(t.actionRef)
  panel(a.label)
  add(facts, 'h4', statuses[t.status] + ' · ' + a.kind)
  add(facts, 'p', where.name + ' → ' + destLabel(t))
  add(facts, 'div', [a.trigger, a.handler].join(' · '), 'code')
  add(facts, 'p', [a.condition, t.condition, t.change, t.reason].filter(Boolean).join('\n'))
  if (pathLabel(t)) add(facts, 'div', pathLabel(t), 'code')
  if (t.binding) add(facts, 'p', '예시 행 · ' + t.binding.key + ' = ' + t.binding.value)
  if (t.destinationRouteRef && !destination(t)) {
    add(facts, 'p', '경로 근거만 있음 · 해당 조건의 화면 상태 미구성')
    const example = routePage(t)
    if (example?.defaultStateRef)
      button(facts, '대상 페이지의 기본 예시 보기', () => {
        pane.hidden = true
        select(example, get(example.defaultStateRef), true)
        notify('기본 예시 · 선택한 조건은 반영되지 않았습니다')
      })
    routeFact(facts, get(t.destinationRouteRef))
  }
  if (destination(t) && t.status !== 'unknown') button(facts, '상태 시뮬레이션  →', () => simulate(t), 'jump')
  button(facts, '← 출발 화면의 모든 동작', () => details(get(where.screenRef), where))
  add(facts, 'h4', 'JSX · 이벤트 · 결과 근거')
  references(facts, [...get(a.elementRef).sourceRefs, ...a.sourceRefs, ...t.sourceRefs])
}
function label(s, state) {
  if (!state) return statuses[s.status]
  const text = statuses[state.status]
  return s.status === 'partial' && state.status === 'sample' ? '부분 · 예시 데이터' : text
}
function details(s, state) {
  panel(s.name)
  report(facts, get(s.routeRef))
  add(facts, 'h4', label(s, state) + ' · ' + pathOf(s))
  add(
    facts,
    'p',
    [get(s.routeRef).condition, state?.condition, s.reason, state?.reason].filter(Boolean).join('\n'),
  )
  if (state) {
    add(facts, 'h4', '화면 상태')
    for (const id of s.states)
      button(facts, (id === state.id ? '● ' : '○ ') + get(id).name, () => select(s, get(id), true))
    add(facts, 'h4', '동작과 이동 근거')
    const transitions = flows(state.id)
    if (!transitions.length) add(facts, 'p', '분석된 연결이 없습니다.')
    for (const t of transitions) {
      const a = get(t.actionRef)
      const b = button(facts, a.label + ' → ' + destLabel(t), () => inspectAction(t, state))
      add(
        b,
        'small',
        [statuses[t.status], t.condition || a.condition, a.kind, pathLabel(t)].filter(Boolean).join(' · '),
      )
    }
  }
  add(facts, 'h4', '페이지 · 레이아웃 근거')
  references(facts, [
    ...s.sourceRefs,
    ...get(s.routeRef).sourceRefs,
    ...(get(s.layoutRef)?.sourceRefs || []),
    ...(state?.sourceRefs || []),
  ])
  add(facts, 'h4', '컴포넌트 · Props · 데이터')
  const seen = new Set()
  function component(id, level = 0) {
    if (seen.has(id)) return
    seen.add(id)
    const c = get(id),
      d = add(facts, 'details')
    add(d, 'summary', (level ? '↳ ' : '') + c.name)
    if (c.props?.length) add(d, 'p', c.props.join(' · '))
    if (c.children?.length) add(d, 'p', '하위 구성 · ' + c.children.map((k) => get(k).name).join(', '))
    if (c.reason) add(d, 'p', c.reason)
    references(d, c.sourceRefs)
    for (const dep of data.dependencies.filter((x) => x.componentRefs.includes(id))) {
      add(d, 'b', dep.name + ' · ' + dep.kind)
      add(d, 'p', dep.fields.join(', '))
      references(d, dep.sourceRefs)
      for (const row of data.samples.filter((x) => x.dependencyRef === dep.id))
        add(d, 'div', '예시 · ' + row.name + ' ' + JSON.stringify(row.data), 'code')
    }
    for (const child of c.children || []) component(child, level + 1)
  }
  component(s.componentRef)
  const mounted = cardMap.get(state?.id)?.querySelectorAll('[data-key]') || []
  for (const el of mounted) {
    const ref = get(el.dataset.key).componentRef
    if (ref) component(ref)
  }
}
function simulate(t) {
  const state = destination(t)
  if (!state) return
  pane.hidden = true
  select(get(state.screenRef), state, true)
  notify(
    '시뮬레이션 · ' + get(t.actionRef).label + ' → ' + state.name + (t.binding ? ' · ' + pathLabel(t) : ''),
  )
}
function activate(e, state, el) {
  const options = flows(state.id).filter((t) => e.actionRefs.includes(t.actionRef) && bound(t, el))
  if (options.length === 1) {
    const t = options[0]
    if (t.status === 'source' && destination(t) && !t.condition && !get(t.actionRef).condition) simulate(t)
    else inspectAction(t, state)
  } else {
    panel('동작 결과')
    if (!options.length) add(facts, 'p', '이 상태의 대상이 확인되지 않았습니다.')
    for (const t of options)
      button(facts, get(t.actionRef).label + ' · ' + (t.condition || destLabel(t)), () =>
        inspectAction(t, state),
      )
    references(facts, e.sourceRefs)
  }
}

// 슬롯 안에서 호출 위치의 데이터만 전달한다. 문자열은 텍스트 노드와 허용된 속성에만 쓴다.
function mount(parent, id, state, slot, row = {}) {
  const e = get(id)
  if (e.tag === 'slot') return mount(parent, slot, state, null, row)
  for (const values of e.repeatRef ? get(e.repeatRef).data : [row]) {
    const bind = (s) =>
      s.replace(/\{\{([\w.-]+)\}\}/g, (_, k) => (Object.hasOwn(values, k) ? String(values[k]) : '미확인'))
    const el = add(parent, e.tag, e.text !== undefined ? bind(e.text) : undefined)
    el.dataset.key = id
    if (e.repeatRef) {
      el.dataset.repeat = e.repeatRef
      el.dataset.row = get(e.repeatRef).data.indexOf(values)
    }
    for (const s of e.styleRefs || []) Object.assign(el.style, get(s).css)
    if (e.style) Object.assign(el.style, e.style)
    for (const [k, v] of Object.entries(e.attrs || {})) el.setAttribute(k, bind(v))
    if (e.tag === 'img' && e.assetRef) el.src = get(e.assetRef).data
    if (e.tag === 'button') el.type = 'button'
    if (['input', 'textarea'].includes(e.tag)) {
      el.readOnly = true
      el.autocomplete = 'off'
    }
    if (e.actionRefs?.length) {
      el.dataset.act = e.actionRefs.join(' ')
      el.title = e.actionRefs.map((a) => get(a).label).join(' · ')
      el.style.cursor = 'pointer'
    }
    for (const c of e.children || []) mount(el, c, state, slot, values)
  }
}
function renderScreen(parent, s, state) {
  const root = add(parent, 'div', undefined, 'mount')
  root.style.width = project.width + 'px'
  root.style.height = project.height + 'px'
  if (s.layoutRef) mount(root, get(s.layoutRef).rootRef, state, state.rootRef)
  else mount(root, state.rootRef, state)
  if (state.overlayRef) mount(root, state.overlayRef, state)
  root.onclick = (ev) => {
    ev.preventDefault()
    // 배경 자체의 동작을 패널 안쪽 클릭에 적용하지 않는다. 키보드 동작은 별도로 처리한다.
    const active = ev.target.closest('[data-act]')
    const node = active && get(active.dataset.key)
    const backdropChild =
      active !== ev.target &&
      node?.tag === 'div' &&
      (node.id === state.overlayRef ||
        node.actionRefs.some((id) => /backdrop|outside click/i.test(get(id).trigger)))
    const clicks = node?.actionRefs.filter((id) =>
      /\b(?:on)?(click|mousedown|submit|change|input|focus|select|backdrop)\b|클릭|선택|입력/i.test(
        get(id).trigger,
      ),
    )
    if (!backdropChild && clicks?.length) activate({ ...node, actionRefs: clicks }, state, active)
    else {
      const n = ev.target.closest('[data-key]')
      choose(s, state)
      details(s, state)
      if (n) {
        const e = get(n.dataset.key),
          section = document.createElement('div')
        add(
          section,
          'h4',
          '선택한 요소 · ' + e.tag + (e.componentRef ? ' / ' + get(e.componentRef).name : ''),
        )
        if (e.condition) add(section, 'p', e.condition)
        if (e.props) add(section, 'p', JSON.stringify(e.props))
        references(section, e.sourceRefs)
        facts.prepend(section)
      }
    }
  }
}
function sidebar() {
  const out = $('pages')
  out.replaceChildren()
  const q = $('find').value.trim().toLowerCase()
  for (const present of [true, false]) {
    const subset = ranked.filter(
      (s) => !!s.states.length === present && (s.name + ' ' + pathOf(s)).toLowerCase().includes(q),
    )
    if (!subset.length) continue
    add(out, 'small', (present ? '화면 재구성' : '구조만 확인') + '  ' + subset.length)
    for (const s of subset) {
      const b = button(
        out,
        undefined,
        () => {
          $('index').classList.remove('open')
          pane.hidden = true
          select(s, get(s.defaultStateRef), true)
        },
        s === page ? 'active' : '',
      )
      b.dataset.page = s.id
      add(b, 'span', String(ranked.indexOf(s) + 1).padStart(2, '0'), 'number')
      const title = add(b, 'span')
      add(title, 'b', s.name)
      add(title, 'span', pathOf(s), 'route')
    }
  }
  const other = data.routes.filter(
    (r) => !data.screens.some((s) => s.routeRef === r.id) && r.path.toLowerCase().includes(q),
  )
  if (other.length) add(out, 'small', '기타 등록 경로  ' + other.length)
  for (const r of other)
    button(
      out,
      r.path + (r.redirect ? ' → ' + r.redirect : ''),
      () => {
        panel('등록 경로')
        routeFact(facts, r)
        facts.firstElementChild.open = true
      },
      'route',
    )
}
function choose(s, state) {
  page = s
  current = state
  for (const [id, el] of cardMap) el.classList.toggle('chosen', id === (state?.id || s.id))
  sidebar()
  schedule()
}
function select(s, state, scroll) {
  page = s
  current = state
  if (state && s.defaultStateRef !== state.id) expanded.add(s.id)
  draw()
  if (!state || !pane.hidden) details(s, state)
  if (scroll) reveal()
}
function reveal() {
  const card = cardMap.get(current?.id || page.id)
  if (card) view.scrollTo({ left: Math.max(0, card.offsetLeft - 30), top: Math.max(0, card.offsetTop - 16) })
}
function draw() {
  const out = $('cards')
  out.replaceChildren()
  cardMap = new Map()
  for (const s of focus ? [page] : ranked) {
    const ids = focus
      ? [current?.id]
      : expanded.has(s.id)
        ? [s.defaultStateRef, ...s.states.filter((x) => x !== s.defaultStateRef)]
        : [s.defaultStateRef]
    for (const id of ids) {
      const state = get(id),
        card = add(out, 'article', undefined, 'card')
      cardMap.set(id || s.id, card)
      card.dataset.id = id || s.id
      const head = button(
        card,
        undefined,
        () => {
          choose(s, state)
          details(s, state)
        },
        'cardhead',
      )
      add(head, 'span', String(ranked.indexOf(s) + 1).padStart(2, '0'), 'number')
      const sub = id !== s.defaultStateRef
      add(head, 'b', sub ? '↳ ' + state.name : s.name)
      add(head, 'span', label(s, state), state ? 'pill good' : 'pill')
      if (!state) {
        const note = button(
          card,
          pathOf(s),
          () => {
            choose(s)
            details(s)
          },
          'missing',
        )
        add(note, 'p', s.reason)
        continue
      }
      const frame = add(card, 'div', undefined, 'frame')
      renderScreen(frame, s, state)
      const row = add(card, 'div', undefined, 'row')
      button(
        row,
        '동작 ' + flows(id).length + ' · 근거',
        () => {
          choose(s, state)
          details(s, state)
        },
        'inspect',
      )
      if (s.states.length > 1) {
        if (focus) for (const k of s.states) button(row, get(k).name, () => select(s, get(k), true), 'more')
        else
          button(
            row,
            expanded.has(s.id) ? '상태 접기' : '상태 +' + (s.states.length - 1),
            () => {
              if (expanded.has(s.id)) expanded.delete(s.id)
              else expanded.add(s.id)
              select(s, get(s.defaultStateRef), true)
            },
            'more',
          )
      }
    }
  }
  $('wires').hidden = focus
  $('board').setAttribute('aria-pressed', String(!focus))
  $('focus').setAttribute('aria-pressed', String(focus))
  $('expand').hidden = focus
  $('expand').textContent = expanded.size ? '상태 접기' : '상태 펼치기'
  choose(page, current)
  layout()
}
function layout() {
  const gap = 64,
    pad = view.clientWidth < 550 ? 20 : 32
  const usable = view.clientWidth - 2 * pad
  const ideal = focus ? project.width : Math.min(310, project.width)
  const cols = focus ? 1 : Math.max(1, Math.round((usable + gap) / (ideal + gap)))
  const fit = Math.max(255, ((view.clientHeight - 138) * project.width) / project.height)
  const base = Math.min(ideal, focus ? ideal : fit, (usable - gap * (cols - 1)) / cols)
  const width = Math.round(Math.max(172, base * zoom))
  const factor = width / project.width
  const n = focus ? 1 : Math.max(1, Math.floor((usable + gap) / (width + gap)))
  const paperWidth = Math.max(view.clientWidth, n * (width + gap) - gap + pad * 2)
  $('paper').style.width = paperWidth + 'px'
  Object.assign($('cards').style, {
    gridTemplateColumns: 'repeat(' + n + ', ' + width + 'px)',
    gap: '35px ' + gap + 'px',
    padding: '20px ' + pad + 'px 80px',
    justifyContent: 'center',
  })
  for (const el of document.querySelectorAll('.mount')) {
    el.style.transform = 'scale(' + factor + ')'
    el.parentElement.style.height = Math.round(project.height * factor) + 'px'
  }
  $('reset').textContent = Math.round(100 * factor) + '%'
  schedule()
}
function schedule() {
  cancelAnimationFrame(frame)
  frame = requestAnimationFrame(drawEdges)
}
function vector(tag, attributes) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [k, v] of Object.entries(attributes)) node.setAttribute(k, v)
  $('edges').append(node)
  return node
}
function visibleRect(button, box) {
  const rect = button.getBoundingClientRect()
  let left = Math.max(rect.left, box.left),
    right = Math.min(rect.right, box.right)
  let top = Math.max(rect.top, box.top),
    bottom = Math.min(rect.bottom, box.bottom)
  for (let p = button.parentElement; p && !p.classList.contains('frame'); p = p.parentElement) {
    const css = getComputedStyle(p)
    if (css.overflowX !== 'visible' || css.overflowY !== 'visible') {
      const clip = p.getBoundingClientRect()
      if (css.overflowX !== 'visible') {
        left = Math.max(left, clip.left)
        right = Math.min(right, clip.right)
      }
      if (css.overflowY !== 'visible') {
        top = Math.max(top, clip.top)
        bottom = Math.min(bottom, clip.bottom)
      }
    }
  }
  if (right <= left || bottom <= top) return
  const x = (left + right) / 2,
    y = (top + bottom) / 2
  const vp = view.getBoundingClientRect()
  if (x > vp.left && x < vp.right && y > vp.top && y < vp.bottom) {
    const hit = document.elementFromPoint(x, y)
    if (hit && hit.closest('.frame') && !button.contains(hit)) return
  }
  return { left, right, top, bottom }
}
// 출발 버튼과 도착 화면의 실제 위치를 확대, 스크롤, 상태 변경 뒤에 다시 측정한다.
function drawEdges() {
  const svg = $('edges')
  svg.replaceChildren()
  svg.style.width = '100%'
  svg.style.height = '100%'
  if (!current || !wires || focus) return
  const paper = $('paper').getBoundingClientRect()
  const source = cardMap.get(current.id)
  const box = source.querySelector('.frame').getBoundingClientRect()
  // 개별 상태가 없는 같은 경로는 선 하나와 각 조작점으로 표시한다.
  const routeLines = new Set()
  let lane = 0
  for (const t of flows(current.id)) {
    const dest = cardMap.get(destination(t)?.id || routePage(t)?.defaultStateRef || routePage(t)?.id)
    const a = get(t.actionRef)
    const buttons = [...source.querySelectorAll('[data-key]')].filter(
      (el) => el.dataset.key === a.elementRef && bound(t, el),
    )
    for (const button of buttons) {
      const r = visibleRect(button, box)
      if (!r) continue
      const cy = (r.top + r.bottom) / 2
      const target = dest?.querySelector('.frame,.missing')?.getBoundingClientRect()
      const right = !target || target.left >= box.left - 1
      const x = (right ? Math.min(r.right, box.right) : Math.max(r.left, box.left)) - paper.left
      const y = cy - paper.top
      const color = t.status === 'source' ? '#036fbe' : t.status === 'inferred' ? '#a15f15' : '#859394'
      const hint = a.label + ' → ' + destLabel(t) + (t.destinationRouteRef && !t.to ? ' · 경로만 확인' : '')
      if (target && dest !== source && (t.to || !routeLines.has(t.destinationRouteRef))) {
        if (!t.to) routeLines.add(t.destinationRouteRef)
        const sign = right ? 1 : -1
        const same = Math.abs(target.left - box.left) < 2
        const adjacent =
          same || (Math.abs(target.top - box.top) < 5 && Math.abs(target.left - box.left) < box.width + 85)
        const end = (right && !same ? target.left : target.right) - paper.left
        const endY = target.top - paper.top + 24 + (lane % 6) * 13
        const gutter = (right ? box.right : box.left) - paper.left + sign * (11 + (lane % 5) * 5)
        const before = end - (same ? -1 : sign) * 20
        const rail = target.top - paper.top - 50 - (lane % 3) * 4
        vector('path', {
          d: 'M ' + x + ' ' + y + ' H ' + gutter,
          stroke: color,
          'stroke-width': 1.3,
          'stroke-opacity': 0.48,
          'stroke-dasharray': !t.to ? '2 5' : t.status === 'inferred' ? '5 4' : 'none',
        })
        const path =
          'M ' +
          gutter +
          ' ' +
          y +
          (adjacent ? ' V ' + endY : ' V ' + rail + ' H ' + before + ' V ' + endY) +
          ' H ' +
          end
        vector('path', {
          d: path,
          fill: 'none',
          stroke: color,
          'stroke-width': 1.6,
          'stroke-opacity': 0.76,
          'stroke-linejoin': 'round',
          'stroke-dasharray': !t.to ? '2 5' : t.status === 'inferred' ? '5 4' : 'none',
          'data-transition': t.id,
        })
        const dx = (same ? -1 : sign) * 7
        vector('path', { d: 'M ' + end + ' ' + endY + ' l ' + -dx + ' -4 v 8 Z', fill: color })
        lane++
      }
      const circle = vector('circle', {
        cx: x,
        cy: y,
        r: 4.5,
        fill: color,
        stroke: '#fff',
        'stroke-width': 1.5,
      })
      circle.setAttribute('aria-label', hint)
    }
  }
}
function toggleFocus(on) {
  focus = on
  pane.hidden = true
  zoom = 1
  draw()
  reveal()
}
$('menu').onclick = () => {
  $('index').classList.toggle('open')
  pane.hidden = true
}
$('close').onclick = () => {
  pane.hidden = true
  requestAnimationFrame(reveal)
}
$('info').onclick = info
$('board').onclick = () => toggleFocus(false)
$('focus').onclick = () => toggleFocus(true)
$('expand').onclick = () => {
  pane.hidden = true
  if (expanded.size) {
    expanded.clear()
    current = get(page.defaultStateRef)
  } else expanded = new Set(ranked.filter((s) => s.states.length > 1).map((s) => s.id))
  draw()
  reveal()
}
$('wires').onclick = () => {
  wires = !wires
  $('wires').setAttribute('aria-pressed', String(wires))
  schedule()
}
for (const [id, amount] of [
  ['plus', 1.2],
  ['minus', 1 / 1.2],
  ['reset', 0],
])
  $(id).onclick = () => {
    zoom = amount ? Math.min(2.5, Math.max(0.55, zoom * amount)) : 1
    layout()
    reveal()
  }
$('find').oninput = sidebar
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (pane.hidden && !$('index').classList.contains('open') && current?.overlayRef && !e.repeat) {
      const overlay = cardMap.get(current.id)?.querySelector('.mount')?.lastElementChild
      if (overlay) {
        for (const el of [overlay, ...overlay.querySelectorAll('[data-act]')]) {
          const node = get(el.dataset.key)
          const keys = node?.actionRefs?.filter(
            (id) =>
              /\bEscape\b/i.test(get(id).trigger) &&
              flows(current.id).some((t) => t.actionRef === id && bound(t, el)),
          )
          if (keys?.length) return activate({ ...node, actionRefs: keys }, current, el)
        }
      }
    }
    pane.hidden = true
    $('index').classList.remove('open')
  }
})
$('cards').addEventListener('scroll', schedule, true)
$('cards').addEventListener('load', schedule, true)
view.addEventListener('scroll', schedule)
new ResizeObserver(() => {
  layout()
  reveal()
}).observe(view)
document.title = project.name + ' · 소스 스토리보드'
$('title').textContent = project.name
$('count').textContent = ranked.length
draw()
