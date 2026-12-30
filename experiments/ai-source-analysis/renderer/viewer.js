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
const { flows, previous, near, target } = createGraph(data)
const order = JSON.parse($('order').content.textContent).map((i) => data.screens[i])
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
const expanded = new Set(),
  cardMap = new Map(),
  pageButtons = new Map()
let mode = 'board',
  wires = true,
  frame = 0,
  timer
let boxes, bounds, groups, visible, selectedEdge, viewed, mapWindow
const compact = matchMedia('(max-width: 760px)')
const docked = matchMedia('(min-width: 1051px)')
let showMap = !compact.matches
const selectedId = () => current?.id || page.id
const owner = (id) => get(get(id)?.screenRef) || get(id)
const camera = createCamera($('viewport'), $('paper'), onCamera)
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
        select(example, get(example.defaultStateRef))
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
    const list = add(facts, 'details', undefined, 'states')
    add(list, 'summary', '화면 상태 ' + s.states.length + ' · ' + state.name)
    for (const id of s.states)
      button(list, (id === state.id ? '● ' : '○ ') + get(id).name, () => select(s, get(id)))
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
  select(get(state.screenRef), state)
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
    if (!backdropChild && clicks?.length) {
      choose(s, state)
      activate({ ...node, actionRefs: clicks }, state, active)
    } else {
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
  pageButtons.clear()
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
          select(s, get(s.defaultStateRef))
        },
        s === page ? 'active' : '',
      )
      if (s === page) b.setAttribute('aria-current', 'page')
      pageButtons.set(s.id, b)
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
// 명시적으로 선택한 화면과 화면 중앙에 보이는 페이지를 구분한다.
function syncSelection() {
  if (!pageButtons.has(page.id)) {
    $('find').value = ''
    sidebar()
  }
  for (const [id, b] of pageButtons) {
    b.classList.toggle('active', id === page.id)
    if (id === page.id) b.setAttribute('aria-current', 'page')
    else b.removeAttribute('aria-current')
  }
  const active = pageButtons.get(page.id)
  if (active) {
    const list = $('pages'),
      y = active.offsetTop
    if (y < list.scrollTop || y + active.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = y - (list.clientHeight - active.offsetHeight) / 2
  }
}

function choose(s, state) {
  if (page === s && current === state) return
  const old = boxes.get(state?.id || s.id)
  const transient = current && current.id !== page.defaultStateRef && !expanded.has(page.id)
  page = s
  current = state
  if (mode === 'linked' || transient) {
    draw()
    const next = boxes.get(selectedId())
    if (old) camera.panBy((old.x - next.x) * camera.scale, (old.y - next.y) * camera.scale)
  } else highlight()
}

function select(s, state) {
  page = s
  current = state
  draw()
  if (!state || !pane.hidden || (mode === 'focus' && docked.matches)) details(s, state)
  centerSelected()
}

function highlight() {
  selectedEdge = undefined
  syncSelection()
  for (const [id, el] of cardMap) el.classList.toggle('chosen', id === selectedId())
  for (const el of $('minimap').querySelectorAll('[data-id]'))
    el.classList.toggle('picked', el.dataset.id === selectedId())
  schedule()
}

function makeCard(s, id) {
  const state = s.id === id ? undefined : get(id)
  const card = add($('cards'), 'article', undefined, 'card')
  cardMap.set(id, card)
  card.dataset.id = id
  card.style.width = project.width + 'px'
  card.style.height = project.height + 96 + 'px'
  const head = button(
    card,
    undefined,
    () => {
      choose(s, state)
      if (mode === 'focus') details(s, state)
      else pane.hidden = true
    },
    'cardhead',
  )
  head.ondblclick = centerSelected
  add(head, 'span', String(ranked.indexOf(s) + 1).padStart(2, '0'), 'number')
  head.title = s.name + (state ? ' · ' + state.name : '')
  add(head, 'b', state && id !== s.defaultStateRef ? '↳ ' + state.name : s.name)
  add(head, 'span', label(s, state), state ? 'pill good' : 'pill')
  const inspect = () => {
    choose(s, state)
    details(s, state)
  }
  if (!state) {
    const note = button(card, pathOf(s), inspect, 'missing')
    add(note, 'p', s.reason)
    return card
  }
  const body = add(card, 'div', undefined, 'frame')
  body.style.height = project.height + 'px'
  renderScreen(body, s, state)
  const row = add(card, 'div', undefined, 'row')
  button(row, '동작 ' + flows(id).length + ' · 근거', inspect, 'inspect')
  if (s.states.length > 1) {
    const more = button(
      row,
      '',
      () => {
        if (mode === 'focus') {
          details(s, state)
          const list = facts.querySelector('.states')
          if (list) list.open = true
          return
        }
        const ids = groups.get(s.id)
        const opening = !expanded.has(s.id)
        if (opening) expanded.add(s.id)
        else expanded.delete(s.id)
        closePanel()
        // 펼치기로 연결 보기의 기준 페이지나 탐색 깊이가 바뀌지 않게 한다.
        if (mode === 'board') {
          page = s
          current = get(ids[0])
        }
        draw()
        const parentBox = boxes.get(ids[0])
        const childBox = opening && boxes.get(ids[1])
        const height = childBox ? childBox.y + childBox.height - parentBox.y : parentBox.height
        fitBox({ ...parentBox, height }, 24)
      },
      'more',
    )
    more.setAttribute('aria-label', s.name + ' 상태')
  }
  return card
}

// 접힌 상태는 대표 화면 한 장과 수량으로 남긴다. 연결 보기에서는 실제 깊이 안의 상태만 쓴다.
function visibleGroups() {
  if (mode === 'focus') return new Map([[page.id, [selectedId()]]])
  const subset = mode === 'linked' ? near(selectedId(), Number($('depth').value)) : null
  const grouped = new Map()
  for (const s of order) {
    const first = s.defaultStateRef || s.id
    const ids = [first, ...s.states.filter((id) => id !== first)].filter((id) => !subset || subset.has(id))
    if (ids.length) grouped.set(s.id, ids)
  }
  return grouped
}

// 첫 행부터 주 흐름을 읽을 수 있도록 기준 페이지의 바로 이웃을 가까이 배치한다.
// 전체 보기에서는 선택할 때마다 페이지들의 위치가 바뀌지 않는다.
function layoutGroups() {
  const root = mode === 'board' ? ranked[0] : page
  const from = mode === 'linked' ? selectedId() : root.defaultStateRef
  const next = new Set(flows(from).map((t) => owner(target(t))?.id))
  const previousPages = new Set(previous(from).map(({ from }) => owner(from).id))
  const adjacent = new Set(root.states.flatMap((id) => flows(id).map((t) => owner(target(t))?.id)))
  const weight = (id) => (next.has(id) ? 3 : adjacent.has(id) ? 2 : previousPages.has(id) ? 1 : 0)
  const list = [...groups.keys()].filter((id) => id !== root.id)
  list.sort((a, b) => weight(b) - weight(a))
  list.splice(mode === 'board' && list.length >= 2 ? 1 : 0, 0, root.id)
  visible = new Map()
  const rows = list.map((key) => {
    const ids = groups.get(key)
    const shown = expanded.has(key) ? ids : ids.filter((id, i) => !i || id === selectedId())
    for (const id of ids) visible.set(id, shown.includes(id) ? id : shown[0])
    return shown
  })
  const columns = Math.min(list.length, Math.max(3, Math.ceil(Math.sqrt(list.length * 1.7))))
  boxes =
    mode === 'linked' && rows.every((ids) => ids.length === 1)
      ? placeAround(
          rows.flat(),
          project.width,
          project.height + 96,
          Math.max(1, view.clientWidth) / Math.max(1, view.clientHeight),
        )
      : placeGroups(rows, project.width, project.height + 96, columns)
  bounds = { x: 0, y: 0, width: 0, height: 0 }
  for (const b of boxes.values()) {
    bounds.width = Math.max(bounds.width, b.x + b.width + gapX / 2)
    bounds.height = Math.max(bounds.height, b.y + b.height + gapY / 2)
  }
}

function draw() {
  groups = visibleGroups()
  layoutGroups()
  for (const [id, el] of cardMap)
    if (!boxes.has(id)) {
      el.remove()
      cardMap.delete(id)
    }
  for (const [id, b] of boxes) {
    const s = owner(id)
    const card = cardMap.get(id) || makeCard(s, id)
    card.style.left = b.x + 'px'
    card.style.top = b.y + 'px'
    const ids = groups.get(s.id)
    const child = ids[0] !== id
    card.classList.toggle('child', child)
    const more = card.querySelector('.more')
    if (!more) continue
    const open = expanded.has(s.id)
    more.hidden = mode !== 'focus' && (child || ids.length < 2)
    more.textContent = mode === 'focus' ? '상태 선택' : open ? '⌃ 상태 접기' : '⌄ 상태 ' + (ids.length - 1)
    more.setAttribute('aria-expanded', String(open))
  }
  $('paper').style.width = bounds.width + 'px'
  $('paper').style.height = bounds.height + 'px'
  for (const id of ['board', 'linked', 'focus']) $(id).setAttribute('aria-pressed', String(mode === id))
  $('depth').hidden = mode !== 'linked'
  $('wires').setAttribute('aria-pressed', String(wires))
  $('wires').hidden = $('expand').hidden = mode === 'focus'
  const folding = [...groups.keys()].some((id) => expanded.has(id))
  const label = folding ? '상태 접기' : '상태 펼치기'
  $('expand').querySelector('span').textContent = label
  $('expand').title = label
  $('expand').setAttribute('aria-label', label)
  $('expand').setAttribute('aria-pressed', String(folding))
  $('expand').disabled = ![...groups.values()].some((ids) => ids.length > 1)
  drawMap()
  highlight()
}

// 인스펙터가 열리거나 닫힌 직후 맞춘 화면에 ResizeObserver가 같은 폭 차이를 다시 적용하지 않게 한다.
let width, height
function fitBox(box, padding) {
  width = view.clientWidth
  height = view.clientHeight
  camera.fit(box, padding, 1.5)
}

function centerSelected() {
  const b = boxes.get(selectedId())
  fitBox(b, compact.matches ? 12 : mode === 'focus' ? 20 : 54)
}

function fit() {
  fitBox(bounds, compact.matches ? 6 : 16)
}

function svg(parent, tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  parent.append(node)
  return node
}

const mini = $('minimap')
function drawMap() {
  const hidden = !showMap || mode === 'focus'
  const host = compact.matches ? $('stage') : $('index')
  if (mini.parentElement !== host) host.append(mini)
  mini.toggleAttribute('hidden', hidden)
  $('map').setAttribute('aria-pressed', String(!hidden))
  $('map').hidden = mode === 'focus'
  mini.replaceChildren()
  mapWindow = null
  if (hidden) return
  mini.setAttribute('viewBox', [0, 0, bounds.width, bounds.height].join(' '))
  for (const [id, b] of boxes)
    svg(mini, 'rect', { ...b, rx: 40, 'data-id': id, class: id === selectedId() ? 'picked' : '' })
  mapWindow = svg(mini, 'rect', { class: 'window' })
  onCamera()
}

function mapMove(e) {
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(mini.getScreenCTM().inverse())
  camera.center(Math.max(0, Math.min(bounds.width, p.x)), Math.max(0, Math.min(bounds.height, p.y)))
}
mini.onpointerdown = (e) => {
  mini.setPointerCapture(e.pointerId)
  mapMove(e)
}
mini.onpointermove = (e) => {
  if (mini.hasPointerCapture(e.pointerId)) mapMove(e)
}

// 이동 중에는 뷰포트 좌표와 미니맵만 갱신하고 실제 카드와 연결선은 같은 좌표계에서 유지한다.
function onCamera() {
  const { x, y, scale } = camera
  const w = view.clientWidth,
    h = view.clientHeight
  $('reset').textContent = Number((scale * 100).toFixed(scale < 0.1 ? 1 : 0)) + '%'
  if (mapWindow) {
    for (const [k, v] of Object.entries({
      x: -x / scale,
      y: -y / scale,
      width: w / scale,
      height: h / scale,
    }))
      mapWindow.setAttribute(k, v)
  }
  let next,
    dist = Infinity
  for (const [id, b] of boxes) {
    const cx = (b.x + b.width / 2) * scale + x - w / 2,
      cy = (b.y + b.height / 2) * scale + y - h / 2
    if (Math.abs(cx) * 2 > w + b.width * scale || Math.abs(cy) * 2 > h + b.height * scale) continue
    const d = cx * cx + cy * cy
    if (d < dist) {
      next = id
      dist = d
    }
  }
  if (viewed === next) return
  pageButtons.get(owner(viewed)?.id)?.classList.remove('viewed')
  viewed = next
  const s = owner(next)
  pageButtons.get(s?.id)?.classList.add('viewed')
  $('viewing').textContent = s
    ? s.name + (s.defaultStateRef && next !== s.defaultStateRef ? ' / ' + get(next).name : '')
    : '보드 밖'
  $('viewing').title = '현재 화면 중심 · ' + $('viewing').textContent
}

// 같은 두 카드 사이의 이동을 묶되 행, 조건, 출발 상태는 각각 검사할 수 있게 보관한다.
function connections() {
  const bundles = new Map()
  function include(from, t) {
    const src = visible.get(from),
      dest = visible.get(target(t))
    if (!src || !dest || src === dest) return
    const key = JSON.stringify([src, dest])
    if (!bundles.has(key)) bundles.set(key, { key, src, dest, items: [] })
    bundles.get(key).items.push({ from, t })
  }
  if (mode === 'linked') {
    // 같은 단계의 탭·되돌아가기 순환은 생략한다. 첫 단계는 양방향을 유지하고
    // 이후 단계는 가장 먼저 도달한 상위 카드별로 묶어 한 경로씩만 대표한다.
    const anchor = selectedId()
    const parent = new Map([[anchor, null]])
    for (const id of near(anchor, Number($('depth').value))) {
      for (const entry of [...flows(id).map((t) => ({ from: id, t })), ...previous(id)]) {
        const { from, t } = entry
        const other = id === from ? target(t) : from
        if (!other || !visible.has(other) || other === id) continue
        if (!parent.has(other)) parent.set(other, id)
        if (parent.get(other) === id) include(from, t)
      }
    }
  } else {
    for (const t of flows(selectedId())) include(selectedId(), t)
  }
  return [...bundles.values()].sort((a, b) => priority(a) - priority(b))
}

function priority(edge) {
  return edge.src === selectedId() ? 0 : edge.dest === selectedId() ? 1 : 2
}

function inspectEdge(edge) {
  selectedEdge = edge.key
  const [{ t, from }] = edge.items
  inspectAction(t, get(from))
  if (edge.items.length > 1) {
    const choices = document.createElement('details')
    add(choices, 'summary', '묶인 이동 ' + edge.items.length + '개 · 조건과 근거 보기')
    for (const entry of edge.items) {
      const action = get(entry.t.actionRef)
      const b = button(choices, action.label, () => inspectAction(entry.t, get(entry.from)))
      add(
        b,
        'small',
        [get(entry.from).name + ' → ' + destLabel(entry.t), entry.t.condition || action.condition]
          .filter(Boolean)
          .join(' · '),
      )
    }
    facts.prepend(choices)
  }
  schedule()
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
    // 첫 프레임에는 content-visibility로 카드 껍데기만 적중할 수 있다.
    if (hit && hit.closest('.frame') && !hit.contains(button) && !button.contains(hit)) return
  }
  return { left, right, top, bottom }
}

function ports(edge) {
  const card = cardMap.get(edge.src)
  const keys = new Map()
  for (const el of card.querySelectorAll('[data-act]')) {
    const key = el.dataset.key
    if (!keys.has(key)) keys.set(key, [])
    keys.get(key).push(el)
  }
  const origins = new Set()
  for (const { from, t } of edge.items) {
    if (from !== edge.src) continue
    const a = get(t.actionRef)
    for (const el of keys.get(a.elementRef) || []) if (bound(t, el)) origins.add(el)
  }
  const rect = card.getBoundingClientRect()
  const box = boxes.get(edge.src)
  // 변환된 DOM에서 실제 행의 중심을 얻어 보드 좌표로 환산한다. 화면 밖 요소는
  // 버튼 위치로 추정하지 않고 카드의 동작·상태 영역에서만 연결한다.
  for (const el of origins) {
    const b = visibleRect(el, rect)
    if (!b) continue
    const y = Math.round((((b.top + b.bottom) / 2 - rect.top) * box.height * 10) / rect.height) / 10
    if (y >= 40 && y < box.height - 56) return { y, origins }
  }
  return { y: box.height - 27, origins }
}

function schedule() {
  if (!frame) frame = requestAnimationFrame(drawEdges)
}

// 버튼에 마우스를 올릴 때도 대응하는 선만 강조한다. 실제 버튼은 카드 안에 그대로 둔다.
let linkedElements = new WeakMap()
function traceButton(e) {
  const el = e.target.closest('[data-act]')
  if (!el || (e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) return
  for (const group of linkedElements.get(el) || [])
    group.classList.toggle('tracing', e.type === 'pointerover')
}
$('cards').addEventListener('pointerover', traceButton)
$('cards').addEventListener('pointerout', traceButton)

function drawEdges() {
  frame = 0
  linkedElements = new WeakMap()
  const layer = $('edges')
  layer.replaceChildren()
  for (const el of $('cards').querySelectorAll('.origin,.related')) el.classList.remove('origin', 'related')
  if (!wires || mode === 'focus') return
  const used = []
  const edges = connections().map((edge) => ({ ...edge, ...ports(edge) }))
  for (const edge of edges) {
    const { key, src, dest, items } = edge
    const { from, t } = items[0]
    const a = boxes.get(src),
      b = boxes.get(dest)
    const { y, origins } = edge
    const rank = priority(edge)
    const selected = key === selectedEdge
    const kind = !t.to ? 'routeOnly' : t.status
    const color = { source: '#0874c4', unknown: '#78888c', inferred: '#b66815', routeOnly: '#336ea2' }[kind]
    // 같은 화면으로 복귀하는 이동은 접근 방향별로 도착점을 공유한다.
    const endY =
      target(t) !== dest
        ? b.height - 27
        : a.y > b.y
          ? b.height - 72
          : a.y === b.y && Math.abs(a.x - b.x) <= a.width + gapX
            ? y
            : 60
    const points = connector(a, b, y, endY, used)
    const d = rounded(points)
    const label =
      get(from).name +
      ' → ' +
      destLabel(t) +
      ' · ' +
      get(t.actionRef).label +
      (items.length > 1 ? ' 외 ' + (items.length - 1) + '건' : '')
    const group = svg(layer, 'g', {
      class: 'edge rank' + rank + (selected ? ' picked' : ''),
      role: 'button',
      tabindex: 0,
      'aria-label': label,
    })
    svg(group, 'title', {}).textContent = label
    svg(group, 'path', {
      d,
      fill: 'none',
      stroke: color,
      'data-transition': t.id,
      'stroke-dasharray': { inferred: '8 5', unknown: '3 6', routeOnly: '2 4' }[kind] || 'none',
    })
    svg(group, 'path', { d, stroke: 'transparent', class: 'hit', fill: 'none' })
    const [x0, y0] = points[0],
      [x1, y1] = points.at(-1)
    const dir = Math.sign(x1 - points.at(-2)[0])
    svg(group, 'circle', { cx: x0, cy: y0, r: 5, fill: color })
    svg(group, 'polygon', {
      points: [
        [x1 + dir * 5, y1],
        [x1 - dir * 7, y1 - 6],
        [x1 - dir * 7, y1 + 6],
      ].join(' '),
      fill: color,
    })
    if (items.length > 1) {
      const x = x0 + Math.sign(points[1][0] - x0) * 18
      svg(group, 'circle', { cx: x, cy: y0, r: 12, fill: color })
      svg(group, 'text', { x, y: y0 + 4, 'text-anchor': 'middle', fill: 'white' }).textContent = items.length
    }
    for (const el of origins) {
      if (!linkedElements.has(el)) linkedElements.set(el, [])
      linkedElements.get(el).push(group)
    }
    const mark = (active) => {
      for (const el of origins) el.classList.toggle('origin', active)
      cardMap.get(dest)?.classList.toggle('related', active)
    }
    group.onpointerenter = group.onfocus = () => mark(true)
    group.onpointerleave = group.onblur = () => mark(selected)
    if (selected) mark(true)
    group.onclick = () => inspectEdge(edge)
    group.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        inspectEdge(edge)
      }
    }
  }
  const picked = layer.querySelector('.picked')
  if (picked) layer.append(picked)
}

function closePanel() {
  pane.hidden = true
  selectedEdge = undefined
  schedule()
}
$('close').onclick = closePanel
$('info').onclick = info
$('menu').onclick = () => {
  closePanel()
  $('index').classList.toggle('open')
  syncSelection()
}
view.addEventListener('pointerdown', () => $('index').classList.remove('open'))
for (const id of ['board', 'linked', 'focus'])
  $(id).onclick = () => {
    mode = id
    closePanel()
    select(page, current)
    if (id === 'linked') fit()
  }
$('depth').onchange = () => {
  draw()
  fit()
}
$('expand').onclick = () => {
  closePanel()
  const folding = [...groups.keys()].some((id) => expanded.has(id))
  for (const [key, ids] of groups) {
    if (folding) expanded.delete(key)
    else if (ids.length > 1) expanded.add(key)
  }
  if (folding && mode === 'board') current = get(page.defaultStateRef)
  draw()
  centerSelected()
}
$('wires').onclick = () => {
  wires = !wires
  $('wires').setAttribute('aria-pressed', String(wires))
  schedule()
}
$('map').onclick = () => {
  showMap = !showMap
  drawMap()
}
$('fit').onclick = fit
$('center').onclick = centerSelected
$('minus').onclick = () => camera.zoomTo(camera.scale / 1.2)
$('plus').onclick = () => camera.zoomTo(camera.scale * 1.2)
$('reset').onclick = () => camera.zoomTo(1)
$('find').oninput = () => {
  sidebar()
  pageButtons.get(owner(viewed)?.id)?.classList.add('viewed')
}
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest('input,textarea,select')) return
  const id = { '+': 'plus', '=': 'plus', '-': 'minus', 0: 'reset', 1: 'fit', 2: 'center' }[e.key]
  if (id) {
    e.preventDefault()
    $(id).click()
  }
})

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
    closePanel()
    $('index').classList.remove('open')
  }
})
function updateOrigin(e) {
  if (mode === 'linked' || e.target.closest('.chosen')) schedule()
}
$('cards').addEventListener('scroll', updateOrigin, true)
$('cards').addEventListener('load', updateOrigin, true)
document.title = project.name + ' · 소스 스토리보드'
$('title').textContent = project.name
$('count').textContent = ranked.length
sidebar()
draw()
centerSelected()
new ResizeObserver(() => {
  const dw = view.clientWidth - width,
    dh = view.clientHeight - height
  width += dw
  height += dh
  if (dh || dw) {
    if (mode === 'focus') centerSelected()
    else camera.panBy(dw / 2, dh / 2)
  }
}).observe(view)
docked.addEventListener('change', () => {
  if (!docked.matches && mode === 'focus') closePanel()
})
compact.addEventListener('change', () => {
  showMap = !compact.matches
  drawMap()
  centerSelected()
})
