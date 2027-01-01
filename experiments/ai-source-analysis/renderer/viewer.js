'use strict'
// 원본 소스나 핸들러에는 접근하지 않는다. 검증된 JSON을 읽어 문서 안에서만 상태를 전환한다.
const $ = (id) => document.getElementById(id)
const bytes = Uint8Array.from(atob($('input').content.textContent), (s) => s.charCodeAt(0))
const data = JSON.parse(new TextDecoder().decode(bytes))
// 뷰어 창의 너비와 재구성 대상의 기기 크기는 독립적이다. 원본 데이터는 변경하지 않는다.
const project = {...data.project}
const devices = project.devices
const deviceNames = {mobile:'모바일',desktop:'데스크톱'}
const deviceMenu = $('device')
function setDevice(key) {
  Object.assign(project, devices.viewports[key])
  for (const e of data.elements)
    if (e.variants) index.set(e.id, {...e, ...e.variants[key]})
}
const index = new Map(
  Object.values(data)
    .filter(Array.isArray)
    .flat()
    .map((x) => [x.id, x]),
)
const get = (id) => index.get(id)
if (devices && deviceMenu) {
  for (const key of Object.keys(deviceNames)) {
    const size = devices.viewports[key]
    const label = deviceNames[key] + (devices.supported.includes(key) && devices.confidence !== 'low' ? '' : ' · 미확인')
    deviceMenu.add(new Option(label,key))
    deviceMenu.lastChild.title = size.width + ' × ' + size.height
  }
  deviceMenu.hidden = false
  deviceMenu.value = devices.default
  deviceMenu.title = devices.evidence.join('\n')
  setDevice(devices.default)
  deviceMenu.onchange = () => {
    setDevice(deviceMenu.value)
    for (const card of cardMap.values()) card.remove()
    cardMap.clear()
    closePanel()
    select(page, current, true)
    if (mode === 'structure') fit()
    if (!devices.supported.includes(deviceMenu.value) || devices.confidence === 'low')
      notify('이 화면 폭에서 원본 레이아웃은 미확인입니다.')
  }
}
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
const { flows, target, levels, kind: flowKind } = createGraph(data)
const arrangement = JSON.parse($('order').content.textContent)
const order = arrangement.order.map((i) => data.screens[i])
const titles = screenTitles(data)
const titleOf = (s) => titles.get(s.id)
const componentOf = (s) => get(s.componentRef)?.name || s.name
const subtitle = (s) =>
  [pathOf(s), componentOf(s) !== titleOf(s) ? componentOf(s) : ''].filter(Boolean).join(' · ')
const categories = {
  page: '페이지 이동',
  nav: '공통 메뉴·탭',
  popup: '팝업·모달·시트',
  state: '내부 상태',
  back: '뒤로·닫기',
  other: '미확인·기타',
}
const primary = ['page', 'popup', 'state']
const filters = { board: new Set(Object.keys(categories)), linked: new Set(primary) }
let distances

// 경로 근거는 도착 화면의 재구성 진행 여부와 독립적이다.
const routePage = (t) => owner(target(t))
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
  .replace(/(^|\/)\[(\[)?(\.\.\.)?([\w-]+)\](\])?(?=\/|$)/g, (literal, slash, optional, spread, name, closing) => {
    if (!!optional !== !!closing) return literal
    if (!Object.hasOwn(t.params || {}, name)) return optional && t.params ? '' : literal
    const value = bind(t.params[name]).toWellFormed()
    return slash + (spread ? value.split('/').map(encodeURIComponent).join('/') : encodeURIComponent(value))
  })
  const query = new URLSearchParams()
  for (const [name, value] of Object.entries(t.query || {})) query.set(name, bind(value))
  return (path || '/') + (query.size ? '?' + query : '') + (t.preserveQuery ? ' · 기존 쿼리 유지' : '')
}
const destLabel = (t) => destination(t)?.name || pathLabel(t) || '미확인'
function report(parent, r) {
  const progress = data.metadata.progress?.find((x) => x.routeRef === r.id)
  if (!progress) return
  const stages = {
    pending: '분석 대기',
    source: '소스 확인',
    visualized: 'HTML 구성 · QA 대기',
    blocked: '추가 확인 필요',
  }
  const d = add(parent, 'details')
  add(
    d,
    'summary',
    stages[progress.stage] + (progress.issues.length ? ' · 확인 필요 ' + progress.issues.length + '건' : ''),
  )
  for (const issue of progress.issues) add(d, 'div', issueCategory(issue) + ' · ' + issue, 'code')
}
const ranked = order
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
const hierarchy = projectTree()
let separateStates = false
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
  pane.removeAttribute("data-dev")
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
  if (devices) {
    const types = {hybrid:'하이브리드',responsive:'반응형','mobile-web':'모바일 웹','desktop-web':'데스크톱 웹',unknown:'유형 미확인'}
    add(facts,'p',types[devices.type]+' · 기본 '+deviceNames[devices.default]+' · 확신도 '+({low:'낮음',medium:'중간',high:'높음'})[devices.confidence])
    if (devices.environment) add(facts,'p',devices.environment)
    for (const why of [...devices.evidence,...(devices.differences || [])]) add(facts,'p',why)
    for (const ref of devices.references || []) add(facts,'code',ref.file+' · '+ref.line)
    for (const issue of devices.unknowns || []) add(facts,'p','미확인 · '+issue)
  }
  showCoverage()
  const notes = add(facts, 'details')
  add(notes, 'summary', '분석 당시 메모 · 리소스 갱신 전 기록 포함')
  add(notes, 'p', project.notes)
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
  const notices = new Set(data.assets.map((a) => a.notice).filter(Boolean))
  if (notices.size) {
    const block = add(facts, 'details')
    add(block, 'summary', '디자인 리소스 라이선스')
    for (const notice of notices) add(block, 'div', notice, 'code')
  }
  const missing = data.elements.filter((e) => e.computed?.issue)
  if (missing.length) {
    const block = add(facts, 'details')
    add(block, 'summary', '디자인 미확인 ' + missing.length + '건')
    for (const e of missing)
      add(block, 'div', [e.id, e.visual?.icon, e.computed.issue].filter(Boolean).join(' · '), 'code')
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
function inactive(element) {
  return element?.disabled === true || element?.visual?.disabled === true
}
function inspectAction(t, where) {
  const a = get(t.actionRef)
  panel(a.label)
  add(facts, 'h4', statuses[t.status] + ' · ' + categories[flowKind(t, where.id)] + ' · ' + a.kind)
  add(facts, 'p', where.name + ' → ' + destLabel(t))
  add(facts, 'div', [a.trigger, a.handler].join(' · '), 'code')
  add(facts, 'p', [a.condition, t.condition, t.change, t.reason].filter(Boolean).join('\n'))
  if (t.navigation) add(facts, 'p', [t.navigation.mode, t.navigation.state].filter(Boolean).join(' · '))
  if (pathLabel(t)) add(facts, 'div', pathLabel(t), 'code')
  if (inactive(get(a.elementRef))) add(facts,'p','비활성화된 요소 · 동작 미지원')
  if (t.binding) add(facts, 'p', '예시 행 · ' + t.binding.key + ' = ' + t.binding.value)
  if (t.destinationRouteRef && !destination(t)) {
    add(facts, 'p', '경로 근거만 있음 · 해당 조건의 화면 상태 미구성')
    const example = routePage(t)
    if (!inactive(get(a.elementRef)) && example?.defaultStateRef) button(facts, '대상 페이지의 기본 예시 보기', () => openExample(t, where))
    routeFact(facts, get(t.destinationRouteRef))
  }
  if (!inactive(get(a.elementRef)) && destination(t) && t.status !== 'unknown') button(facts, '상태 시뮬레이션  →', () => simulate(t), 'jump')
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
  panel(titleOf(s))
  add(facts, 'div', subtitle(s), 'code')
  const n = hierarchy.pages.get(s.id)
  add(facts, 'p', [n.entry && '진입점', n.menu && '공통 메뉴', n.layout?.name].filter(Boolean).join(' · '))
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
    for (const id of s.states) {
      const item = get(id)
      const type = id === s.defaultStateRef ? '대표 화면' : item.overlayRef ? '팝업·시트' : '내부 상태'
      const choice = button(list, (id === state.id ? '● ' : '○ ') + item.name, () => select(s, item))
      add(choice, 'small', type + ' · ' + label(s, item))
    }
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
// 경로만 확인된 전환은 기본 예시임을 표시하고 원래 상태로 복귀할 수 있게 한다.
const journey = $('journey')
function clearJourney() {
  journey.hidden = true
  journey.replaceChildren()
}
function routePrompt(t, from, preview = false) {
  clearJourney()
  pane.hidden = true
  const example = routePage(t)
  const message = add(
    journey,
    'span',
    preview ? '기본 예시 · 조건 미반영' : '경로만 확인 · ' + (example ? titleOf(example) : pathLabel(t)),
  )
  message.title = [pathLabel(t), t.condition, t.reason].filter(Boolean).join(' · ')
  if (preview) {
    const origin = get(from.screenRef)
    button(
      journey,
      '← ' + titleOf(origin),
      () => {
        pane.hidden = true
        select(origin, from)
      },
      'return',
    )
  } else if (example?.defaultStateRef)
    button(journey, '기본 예시 보기', () => openExample(t, from), 'example')
  button(journey, '근거', () => inspectAction(t, from))
  button(journey, '✕', clearJourney).setAttribute('aria-label', '안내 닫기')
  journey.hidden = false
  // 안내가 차지하는 높이까지 반영한 후 모바일 카드의 제목과 하단 조작부를 맞춘다.
  if (compact.matches || preview) centerSelected()
}
function openExample(t, from) {
  const s = routePage(t)
  pane.hidden = true
  select(s, get(s.defaultStateRef))
  routePrompt(t, from, true)
}
// 같은 문서의 앵커는 실제 id나 href를 DOM에 복사하지 않고 목적지 카드 내부에서만 찾는다.
function revealFragment(action, state) {
  const href = get(action.elementRef)?.props?.href
  if (!href?.startsWith('#') || href.startsWith('#/')) return !['anchor', 'fragment'].includes(action.kind)
  const mount = cardMap.get(state.id)?.querySelector('.mount')
  if (!mount || href.length === 1) return false
  const hits = [...mount.querySelectorAll('[data-key]')].filter(
    (node) => get(node.dataset.key)?.props?.id === href.slice(1),
  )
  if (hits.length !== 1 || !hits[0].getClientRects().length) return false
  const node = hits[0]
  // 카메라는 다음 프레임에 반영되므로 지금 측정한 DOM과 같은 배율을 사용한다.
  const scale = mount.getBoundingClientRect().height / project.height
  if (!(scale > 0)) return false
  // scrollIntoView가 바깥 캔버스까지 이동시키지 않도록 실제 내부 스크롤 영역에만 적용한다.
  for (let p = node.parentElement; p; p = p.parentElement) {
    if (p.scrollHeight > p.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(p).overflowY))
      p.scrollTop += (node.getBoundingClientRect().top - p.getBoundingClientRect().top) / scale
    if (p === mount) break
  }
  const rect = node.getBoundingClientRect()
  let top = rect.top,
    bottom = rect.bottom
  for (let p = node.parentElement; p; p = p.parentElement) {
    if (p === mount || getComputedStyle(p).overflowY !== 'visible') {
      const box = p.getBoundingClientRect()
      top = Math.max(top, box.top)
      bottom = Math.min(bottom, box.bottom)
    }
    if (p === mount) break
  }
  return bottom > top
}

// Only a push observed in this simulation establishes a known return state.
let lastPush
function simulate(t, origin) {
  if (inactive(get(get(t.actionRef).elementRef)) || t.status === 'unknown') return
  const state = destination(t)
  if (!state) return
  if (pane.dataset.dev !== 'sim') {
    pane.hidden = true
    facts.replaceChildren()
  }
  // 보드가 기존 카드를 재사용해도 도착 상태에는 임시 편집값이 남지 않는다.
  const mounted = cardMap.get(state.id)?.querySelector('.mount')
  if (mounted) for (const field of mounted.querySelectorAll('input,textarea')) {
    if (!field.readOnly && field.type !== 'checkbox' && field.type !== 'radio') field.value = field.defaultValue
  }
  const previous = doubleTrigger(t.actionRef) && cardMap.get(selectedId())?.querySelector('.mount')
  select(get(state.screenRef), state)
  if (origin && t.navigation?.mode === 'push') lastPush = { from: origin.id, to: state.id }
  if (previous) focusEditor(t, previous, cardMap.get(state.id)?.querySelector('.mount'))
  if (!revealFragment(get(t.actionRef), state)) {
    notify('상태 예시 · 문서 안의 정확한 위치는 미확인')
    return
  }
  simulated.add(t.id)
  notify(
    (t.status === 'inferred' ? '추론 시뮬레이션 · ' : '시뮬레이션 · ') +
      get(t.actionRef).label +
      ' → ' +
      state.name +
      (t.binding || t.query || t.preserveQuery ? ' · ' + pathLabel(t) : ''),
  )
}
function activate(e, state, el) {
  if (inactive(e)) return
  const options = flows(state.id).filter((t) => e.actionRefs.includes(t.actionRef) && bound(t, el))
  // Guards are not executable expressions. Only use the explicitly typed, validated examples.
  if (options.length && options.every(t => t.navigation?.when === 'previous-state')) {
    const match = options.filter(t => lastPush?.to === state.id && lastPush.from === t.to)
    if (match.length === 1) return simulate(match[0], state)
  }
  if (options.length === 1) {
    const t = options[0]
    const when = t.navigation?.when
    const confirmed = when === 'bound-row' || when === 'query-only' ||
      (!when && t.status === 'source' && !t.condition && !get(t.actionRef).condition)
    if (confirmed && destination(t)) simulate(t, state)
    else if (!t.to && t.destinationRouteRef && t.status !== 'unknown') {
      const action = get(t.actionRef)
      const route = get(t.destinationRouteRef)
      const sharedGuard = !route.condition || get(get(state.screenRef).routeRef).condition === route.condition
      const direct =
        sharedGuard &&
        !t.preserveQuery &&
        !el.closest('[data-repeat]') &&
        t.status === 'source' &&
        !t.condition &&
        !action.condition &&
        !t.params &&
        !t.query &&
        !t.binding &&
        routePage(t)?.defaultStateRef &&
        !/[:*?\[]/.test(route.path) &&
        (flowKind(t, state.id) === 'nav' ||
          /^(navigation|navigate|route|link|interaction)$/i.test(action.kind))
      if (direct) openExample(t, state)
      else routePrompt(t, state)
    } else inspectAction(t, state)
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

// 검증된 SVG 도형만 새 DOM으로 만든다. 원본 마크업이나 앱 이벤트를 삽입하지 않는다.
let clipSequence = 0
function iconNode(parent, e, asset) {
  const node = asset.vector,
    v = e.visual || {}
  const el = svg(parent, 'svg', {
    ...node.attrs,
    viewBox: node.viewBox,
    'aria-hidden': 'true',
    width: '1em',
    height: '1em',
  })
  if (v.strokeWidth !== undefined) el.setAttribute('stroke-width', String(v.strokeWidth))
  if (v.stroke) el.setAttribute('stroke', v.stroke)
  if (v.fill) el.setAttribute('fill', v.fill)
  function paint(root, items) {
    for (const item of items) {
      let attrs = item.attrs
      if (attrs['clip-path']) {
        // CSS path()의 기준 상자는 SVG userSpaceOnUse와 다르다. 검증한 도형만
        // 복사하고 원본 문서의 URL이나 ID는 사용하지 않는다.
        const id = 'board-clip-' + ++clipSequence
        const clip = svg(el, 'clipPath', { id, clipPathUnits: 'userSpaceOnUse' })
        svg(clip, 'path', { d: attrs['clip-path'].slice(6, -2) })
        attrs = { ...attrs, 'clip-path': 'url(#' + id + ')' }
      }
      const child = svg(root, item.tag, attrs)
      if (item.children) paint(child, item.children)
    }
  }
  paint(el, node.children)
  return el
}
const fonts = new Map()
// 문서 전역에는 원본 이름을 등록하지 않는다. 같은 글꼴의 굵기와 유니코드 범위만 공유한다.
const families = new Map()
function bindFaces(el, refs) {
  const names = new Map()
  for (const face of data.design?.fonts || []) {
    if (!refs.includes(face.assetRef)) continue
    const key = face.family.toLowerCase()
    if (!families.has(key)) families.set(key, 'BoardLocal' + families.size)
    const family = families.get(key)
    names.set(key, family)
    if (fonts.has(face)) continue
    const local = new FontFace(family, 'url("' + get(face.assetRef).data + '")', {
      weight: face.weight,
      style: face.style,
      ...(face.range ? { unicodeRange: face.range } : {}),
    })
    fonts.set(face, family)
    document.fonts.add(local)
    local.load().then(schedule, () => notify('포함된 글꼴을 로드할 수 없습니다.'))
  }
  const original = el.style.fontFamily
  if (original)
    el.style.fontFamily = original
      .split(',')
      .map(
        (part) =>
          names.get(
            part
              .trim()
              .replace(/^["']|["']$/g, '')
              .toLowerCase(),
          ) || part,
      )
      .join(', ')
}
function decorate(el, pseudo, first) {
  if (!pseudo) return
  const node = add(el, 'board-decoration', pseudo.text)
  node.setAttribute('aria-hidden', 'true')
  Object.assign(node.style, pseudo.style, { pointerEvents: 'none' })
  if (pseudo.backgroundRef) node.style.backgroundImage = 'url("' + get(pseudo.backgroundRef).data + '")'
  if (pseudo.frameFixed) node.style.position = 'fixed'
  if (first) el.prepend(node)
}
function design(el, e) {
  if (e.computed?.style) Object.assign(el.style, e.computed.style)
  if (e.computed?.frameFixed) el.style.position = 'fixed'
  if (e.backgroundRef) el.style.backgroundImage = 'url("' + get(e.backgroundRef).data + '")'
  if (e.fontRef) {
    const resource = get(e.fontRef)
    if (!fonts.has(e.fontRef)) {
      const family = 'BoardFont' + fonts.size
      const face = new FontFace(family, 'url("' + resource.data + '")')
      fonts.set(e.fontRef, family)
      document.fonts.add(face)
      face.load().then(schedule, () => notify('포함된 글꼴을 로드할 수 없습니다.'))
    }
    el.style.fontFamily = fonts.get(e.fontRef) + ', sans-serif'
  }
  if (e.computed?.issue) el.title = e.computed.issue
}
// 제목 자체나 상위 요소의 고정 행간이 글자보다 작으면 뷰어의 여백 초기화 때문에 다음 줄을 침범할 수 있다.
// 원본이 지정한 여백은 유지하고 누락된 블록 여백만 브라우저의 제목 기본값으로 돌린다.
function preserveHeadingSpace(el) {
  const style = el.style
  if (!style.fontSize.endsWith('px')) return
  for (let p = el; p && !p.classList.contains('mount'); p = p.parentElement) {
    const line = p.style.lineHeight
    if (!line) continue
    if (line.endsWith('px') && parseFloat(line) < parseFloat(style.fontSize)) {
      if (!style.marginTop && !style.marginBlockStart) style.marginBlockStart = 'revert'
      if (!style.marginBottom && !style.marginBlockEnd) style.marginBlockEnd = 'revert'
    }
    break
  }
}
// 원본에서 실측 기반 최단 열 배치가 확인된 경우에만, 줌 배율과 무관한 CSS 픽셀로 행을 잡는다.
function measureColumns(grid) {
  const cards = [...grid.children]
  const observer = new ResizeObserver(() => {
    const css = getComputedStyle(grid)
    if (!grid.isConnected || css.display !== 'grid' || css.gridAutoRows !== '1px') return
    const columns = css.gridTemplateColumns.split(' ').length
    const heights = Array(columns).fill(0)
    const gap = parseFloat(css.columnGap) || 0
    const spans = cards.map(card => Math.max(1, Math.ceil(card.offsetHeight + gap)))
    cards.forEach((card, i) => {
      const col = heights.indexOf(Math.min(...heights))
      card.style.gridColumnStart = String(col + 1)
      card.style.gridRow = (heights[col] + 1) + ' / span ' + spans[i]
      heights[col] += spans[i]
    })
    schedule()
  })
  for (const card of cards) observer.observe(card)
}
// 슬롯 안에서 호출 위치의 데이터만 전달한다. 문자열은 텍스트 노드와 허용된 속성에만 쓴다.
function mount(parent, id, state, slot, row = {}) {
  const e = get(id)
  if (e.tag === 'slot') return mount(parent, slot, state, null, row)
  for (const values of e.repeatRef ? get(e.repeatRef).data : [row]) {
    const when = e.visual?.visibleWhen
    if (when && values[when.field] !== when.equals) continue
    const bind = (s) =>
      s.replace(/\{\{([\w.-]+)\}\}/g, (_, k) => (Object.hasOwn(values, k) ? String(values[k]) : '미확인'))
    const vector = get(e.assetRef)?.vector
    const el = vector
      ? iconNode(parent, e, get(e.assetRef))
      : add(parent, e.tag, e.text !== undefined ? bind(e.text) : undefined)
    el.dataset.key = id
    if (e.repeatRef) {
      el.dataset.repeat = e.repeatRef
      el.dataset.row = get(e.repeatRef).data.indexOf(values)
    }
    for (const s of e.styleRefs || []) Object.assign(el.style, get(s).css)
    design(el, e)
    if (e.style) Object.assign(el.style, e.style)
    if (/^h[1-4]$/.test(e.tag)) preserveHeadingSpace(el)
    // 한 축만 지정한 삽화는 viewBox의 종횡비를 사용한다.
    if (vector && el.style.width && !el.style.height) el.removeAttribute('height')
    if (vector && el.style.height && !el.style.width) el.removeAttribute('width')
    if (e.computed?.fontRefs?.length && !e.fontRef) bindFaces(el, e.computed.fontRefs)
    for (const [k, v] of Object.entries(e.attrs || {})) el.setAttribute(k, bind(v))
    if (!vector && e.tag === 'img') {
      if (e.assetRef) el.src = get(e.assetRef).data
      else el.title = ['이미지 미확인', el.title, el.alt].filter(Boolean).join(' · ')
    }
    if (inactive(e) && ['button','input','select','textarea'].includes(e.tag)) el.disabled = true
    if (e.tag === 'button') el.type = 'button'
    if (e.actionRefs?.length) {
      el.dataset.act = e.actionRefs.join(' ')
      el.setAttribute('title', e.actionRefs.map((a) => get(a).label).join(' · '))
      el.style.cursor = inactive(e) ? 'not-allowed' : 'pointer'
    }
    decorate(el, e.computed?.before, true)
    for (const c of e.children || []) mount(el, c, state, slot, values)
    if (el.matches(fieldSelector)) prepareField(el, e, bind)
    decorate(el, e.computed?.after, false)
    if (e.visual?.masonry) measureColumns(el)
    // 외부 아이콘 폰트가 없는 빈 버튼은 저장된 동작명만 표시한다. 실제 도형이나 자산을 만들지 않는다.
    if (e.tag === 'button' && e.actionRefs?.length === 1 && /^\s*\d*\s*$/.test(el.textContent) &&
        !e.backgroundRef && !el.querySelector('img, svg')) {
      const glyph = el.querySelector(':scope > i:empty')
      const icon = glyph && get(glyph.dataset.key)
      const label = el.getAttribute('aria-label') || e.attrs?.title || get(e.actionRefs[0]).label
      if (icon?.visual?.classes && !icon.backgroundRef && !glyph.style.backgroundImage && label) {
        glyph.dataset.missingLabel = label
        glyph.title = '아이콘 미확인 · ' + label
        if (!el.hasAttribute('aria-label')) el.setAttribute('aria-label', label)
      }
    }
  }
}
function renderScreen(parent, s, state) {
  const root = add(parent, 'div', undefined, 'mount')
  if (data.design) root.style.contain = 'layout paint style'
  root.style.width = project.width + 'px'
  root.style.height = project.height + 'px'
  if (devices && state.availableOn && !state.availableOn.includes(deviceMenu.value)) {
    add(root, 'p', deviceNames[deviceMenu.value] + '에서 지원하지 않는 상태 · ' + (state.reason || state.name))
    return
  }
  // 문서 폭과 배경은 카드 내부에서만 적용한다. 컨테이너 너비를 프레임 크기로 쓰지 않는다.
  const id = s.layoutRef ? get(s.layoutRef).rootRef : state.rootRef
  const { visual, computed } = get(id)
  const bodyStyle = computed?.bodyStyle
  // 기존 분석본은 전역 글꼴을 클래스 없는 루트에 합쳐 저장한다. 패키지 본문과 유틸리티 리셋은 유지한다.
  if (!bodyStyle && visual?.sheets?.length && !visual.classes && computed?.style?.fontFamily &&
      !computed.issue && !project.stack.some(name => /tailwind/i.test(name))) root.classList.add('source-document')
  let container = root
  if (bodyStyle) {
    container = add(root, 'div', undefined, 'source-body')
    Object.assign(container.style, bodyStyle)
    for (const key of ['background', 'backgroundColor']) if (bodyStyle[key]) root.style[key] = bodyStyle[key]
  }
  mount(container, id, state, s.layoutRef ? state.rootRef : null)
  if (state.overlayRef) {
    const background = [...root.children]
    mount(root, state.overlayRef, state)
    // 화면의 고정 헤더가 별도 오버레이 위로 올라오지 않게 배경 내부의 쌓임 순서만 격리한다.
    const overlay = root.lastElementChild
    if (overlay?.dataset.key === state.overlayRef && !overlay.style.zIndex &&
        ['absolute', 'fixed'].includes(overlay.style.position)) {
      for (const layer of background) layer.style.isolation = 'isolate'
    }
  }
  wireFields(root, s, state)
  root.onclick = (ev) => {
    const label = ev.target.closest('label')
    const picking = mode === 'focus' && pickingLayers && pane.dataset.dev !== 'sim'
    if (!picking && label?.control && !label.dataset.act && !ev.target.closest(fieldSelector)) return
    ev.preventDefault()
    if (picking) return pickLayer(ev.target.closest('[data-key]') || ev.target)
    // 배경 자체의 동작을 패널 안쪽 클릭에 적용하지 않는다. 키보드 동작은 별도로 처리한다.
    const active = ev.target.closest('[data-act]')
    if (active?.disabled) return
    const node = active && get(active.dataset.key)
    const explicitOnly = active?.matches(fieldSelector) && (active.readOnly || !/^(checkbox|radio)$/.test(active.type))
    if (node?.actionRefs.some(doubleTrigger) && !node.actionRefs.some(id => /^(on)?click$/i.test(get(id).trigger))) return
    const backdropChild =
      active !== ev.target &&
      node?.tag === 'div' &&
      (node.id === state.overlayRef ||
        node.actionRefs.some((id) => /backdrop|outside click/i.test(get(id).trigger)))
    const clicks = node?.actionRefs.filter((id) =>
      explicitOnly ? /^(click|mousedown)$/.test(triggerOf(id)) :
      /\b(?:on)?(click|mousedown|submit|change|input|focus|select|backdrop)\b|클릭|선택|입력/i.test(
        get(id).trigger,
      ),
    )
    if (explicitOnly && !clicks.length) return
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
  const q = $('find').value.trim().toLowerCase()
  treeSidebar(out, q)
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
  for (const el of $('pages').querySelectorAll('[data-state-id]')) {
    if (el.dataset.stateId === selectedId()) el.setAttribute('aria-current', 'true')
    else el.removeAttribute('aria-current')
  }
  if (active) {
    for (let p = active.parentElement; p && p !== $('pages'); p = p.parentElement)
      if (p.tagName === 'DETAILS') p.open = true
    const list = $('pages'),
      y = active.offsetTop
    if (y < list.scrollTop || y + active.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = y - (list.clientHeight - active.offsetHeight) / 2
  }
}

function choose(s, state) {
  if (page === s && current === state) return
  lastPush = undefined
  clearJourney()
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

function select(s, state, keepJourney = false) {
  lastPush = undefined
  const sim = !pane.hidden && pane.dataset.dev === 'sim'
  const previous = current
  if (!keepJourney) clearJourney()
  page = s
  current = state
  if (mode === 'structure') foldedLayouts.delete(hierarchy.pages.get(s.id).group)
  draw()
  if (sim) showSimulator(previous)
  else if (mode === 'focus') showLayers(s, state)
  else if (!state || !pane.hidden) details(s, state)
  centerSelected()
}

function highlight() {
  $('selection').textContent =
    titleOf(page) + (current && selectedId() !== page.defaultStateRef ? ' / ' + current.name : '')
  $('selection').title = '선택 항목 상세 · ' + subtitle(page)
  updateFilters()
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
      if (mode === 'focus') showLayers(s, state)
      else if (docked.matches) details(s, state)
      else pane.hidden = true
    },
    'cardhead',
  )
  head.ondblclick = centerSelected
  add(head, 'span', String(ranked.indexOf(s) + 1).padStart(2, '0'), 'number')
  head.title = [titleOf(s), state?.name, subtitle(s)].filter(Boolean).join(' · ')
  const caption = add(head, 'span', undefined, 'caption')
  add(caption, 'b', state && id !== s.defaultStateRef ? '↳ ' + state.name : titleOf(s))
  add(caption, 'small', subtitle(s))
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
          if (page !== s || current?.id !== ids[0]) clearJourney()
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
    more.setAttribute('aria-label', titleOf(s) + ' 상태')
  }
  return card
}

// 접힌 상태는 대표 화면 한 장과 수량으로 남긴다. 연결 보기에서는 실제 깊이 안의 상태만 쓴다.
function visibleGroups() {
  if (mode === 'focus') return new Map([[page.id, [selectedId()]]])
  distances = mode === 'linked' ? levels(selectedId(), Number($('depth').value), filters.linked) : null
  const subset = distances
  const grouped = new Map()
  for (const s of order) {
    const first = s.defaultStateRef || s.id
    const ids = [first, ...s.states.filter((id) => id !== first)].filter((id) => !subset || subset.has(id))
    if (ids.length) grouped.set(s.id, ids)
  }
  return grouped
}

// 같은 페이지의 접힌 상태는 대표 카드에 모으고, 명시적으로 선택한 상태는 접지 않는다.
function layoutGroups() {
  visible = new Map()
  const rows = new Map()
  for (const [key, ids] of groups) {
    const show = expanded.has(key) || (mode === 'linked' && separateStates)
    const shown = show ? ids : ids.filter((id, i) => !i || id === selectedId())
    for (const id of ids) visible.set(id, show || id === selectedId() ? id : shown[0])
    rows.set(key, shown)
  }
  if (mode === 'structure') {
    placeStructure(rows)
    return
  }
  const w = project.width,
    h = project.height + 96
  if (mode === 'linked') {
    const layers = new Map(),
      seen = new Set()
    for (const [id, level] of distances) {
      const key = owner(id).id
      if (seen.has(key)) continue
      seen.add(key)
      if (!layers.has(level)) layers.set(level, [])
      layers.get(level).push(rows.get(key))
    }
    boxes = placeLayers(layers, w, h, !compact.matches)
  } else if (
    mode === 'board' &&
    arrangement.columns.length &&
    [...rows.values()].every((row) => row.length === 1)
  ) {
    boxes = new Map()
    // 긴 하위 메뉴 하나가 전체 맞춤 배율을 결정하지 않도록 페이지 묶음을 옆 열에 이어 놓는다.
    const maxRows = Math.max(2, Math.ceil(Math.sqrt(rows.size / (compact.matches ? 1 : 2.5))))
    let left = 0
    for (const family of arrangement.columns) {
      const span = Math.ceil(family.length / maxRows)
      family.forEach((i, j) => {
        const col = left + (j % span),
          row = Math.floor(j / span)
        boxes.set(rows.get(data.screens[i].id)[0], {
          x: gapX / 2 + col * (w + gapX),
          y: gapY / 2 + row * (h + gapY),
          width: w,
          height: h,
        })
      })
      left += span
    }
  } else {
    const columns = Math.min(rows.size, Math.max(3, Math.ceil(Math.sqrt(rows.size * 1.7))))
    boxes = placeGroups([...rows.values()], w, h, columns)
  }
  bounds = { x: 0, y: 0, width: 0, height: 0 }
  for (const b of boxes.values()) {
    bounds.width = Math.max(bounds.width, b.x + b.width + gapX / 2)
    bounds.height = Math.max(bounds.height, b.y + b.height + gapY / 2)
  }
}

function draw() {
  // 카드 집합은 즉시 바뀌지만 새 선은 다음 프레임에 측정한다. 사라진 카드로 가는 선도 함께 걷어낸다.
  $('edges').replaceChildren()
  for (const el of $('cards').querySelectorAll('.layout-band')) el.remove()
  groups = visibleGroups()
  layoutGroups()
  for (const [id, el] of cardMap)
    if (!boxes.has(id) || (mode === 'structure') !== el.classList.contains('site-tile')) {
      el.remove()
      cardMap.delete(id)
    }
  for (const [id, b] of boxes) {
    const s = owner(id)
    const card = cardMap.get(id) || (mode === 'structure' ? structureCard(s, id) : makeCard(s, id))
    card.style.left = b.x + 'px'
    card.style.top = b.y + 'px'
    if (mode === 'structure') {
      const toggle = card.querySelector('.site-links [aria-expanded]')
      if (toggle) {
        const open = expanded.has(s.id)
        toggle.textContent = open ? '상태 접기' : '상태 ' + (s.states.length - 1)
        toggle.setAttribute('aria-expanded', String(open))
      }
      continue
    }
    const ids = groups.get(s.id)
    const child = ids[0] !== id
    card.classList.toggle('child', child)
    const more = card.querySelector('.more')
    if (!more) continue
    const open = expanded.has(s.id)
    more.hidden = mode !== 'focus' && (child || ids.length < 2 || (mode === 'linked' && separateStates))
    if (!more.hidden) {
      const overlays = ids.filter((key) => get(key)?.overlayRef).length
      more.title = '팝업·시트 ' + overlays + ' · 기타 상태 ' + (ids.length - overlays)
    }
    more.textContent = mode === 'focus' ? '상태 선택' : open ? '⌃ 상태 접기' : '⌄ 상태 ' + (ids.length - 1)
    more.setAttribute('aria-expanded', String(open))
  }
  $('paper').style.width = bounds.width + 'px'
  $('paper').style.height = bounds.height + 'px'
  for (const id of ['structure', 'board', 'linked', 'focus'])
    $(id).setAttribute('aria-pressed', String(mode === id))
  $('depth').hidden = mode !== 'linked'
  $('wires').setAttribute('aria-pressed', String(wires))
  $('wires').hidden = $('keys').hidden = mode === 'focus' || mode === 'structure'
  $('stateOnly').hidden = mode !== 'linked'
  $('stateOnly').setAttribute('aria-pressed', String(separateStates))
  $('scope').textContent =
    mode === 'structure' ? '레이아웃 · URL 계층' : project.width + ' × ' + project.height + ' · HTML 재구성'
  $('expand').hidden = mode === 'focus' || (mode === 'linked' && separateStates)
  const folding = allExpanded()
  const label = folding ? '모두 접기' : '모두 펼치기'
  $('expand').querySelector('span').textContent = label
  $('expand').title = '상태 ' + label
  $('expand').setAttribute('aria-label', '상태 ' + label)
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
  if (!b) return fit()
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
    ? '중심 · ' + titleOf(s) + (s.defaultStateRef && next !== s.defaultStateRef ? ' / ' + get(next).name : '')
    : '보드 밖'
  $('viewing').title = '현재 화면 중심 · ' + $('viewing').textContent
}

// 같은 두 카드 사이의 이동을 묶되 행, 조건, 출발 상태는 각각 검사할 수 있게 보관한다.
function connections() {
  const bundles = new Map()
  function include(from, t) {
    if (!filters[mode].has(flowKind(t, from))) return
    const src = visible.get(from),
      dest = visible.get(target(t))
    if (!src || !dest || src === dest) return
    // 출발지와 목적지가 같아도 상태 시뮬레이션과 경로 예시의 근거는 섞지 않는다.
    const key = edgeKey(src, dest, t)
    if (!bundles.has(key)) bundles.set(key, { key, src, dest, items: [] })
    bundles.get(key).items.push({ from, t })
  }
  if (mode === 'linked') {
    // 주요 흐름에서는 같은 단계의 이웃 사이를 잇는 우회선만 덜어낸다.
    // '모두'를 선택하면 해당 깊이 안의 순환·형제 연결도 각각 조회할 수 있다.
    const all = filters.linked.size === Object.keys(categories).length
    for (const [id, level] of distances)
      for (const t of flows(id)) {
        const dest = target(t)
        if (
          !all &&
          id !== selectedId() &&
          dest !== selectedId() &&
          Math.abs(level) === Math.abs(distances.get(dest)) &&
          owner(id) !== owner(dest)
        )
          continue
        include(id, t)
      }
  } else {
    for (const t of flows(selectedId())) include(selectedId(), t)
  }
  return [...bundles.values()].sort((a, b) => priority(a) - priority(b))
}

function edgeKey(src, dest, t) {
  return JSON.stringify([src, dest, t.status, Boolean(t.to)])
}

function priority(edge) {
  return edge.src === selectedId() ? 0 : edge.dest === selectedId() ? 1 : 2
}

function inspectEdge(edge, entry = edge.items[0]) {
  selectedEdge = edge.key
  const { t, from } = entry
  inspectAction(t, get(from))
  if (edge.items.length > 1) {
    const choices = document.createElement('details')
    add(choices, 'summary', '묶인 이동 ' + edge.items.length + '개 · 조건과 근거 보기')
    for (const entry of edge.items) {
      const action = get(entry.t.actionRef)
      const b = button(choices, action.label, () => inspectEdge(edge, entry))
      add(
        b,
        'small',
        [
          get(entry.from).name + ' → ' + destLabel(entry.t),
          categories[flowKind(entry.t, entry.from)],
          statuses[entry.t.status],
          entry.t.condition || action.condition,
        ]
          .filter(Boolean)
          .join(' · '),
      )
    }
    choices.open = true
    facts.prepend(choices)
  }
  // 연결 깊이와 탐색 기준을 유지한 채 선택한 동작의 실제 출발·도착 카드를 드러낸다.
  const dest = target(t)
  for (const [id, card, label] of [[from, edge.src, '출발'], [dest, edge.dest, '도착']]) {
    if (id === card) continue
    const reveal = button(facts, '접힌 ' + label + ' 상태 보기 · ' + get(id).name, () => {
      if (!visible.has(from) || !visible.has(dest)) return notify('현재 연결 깊이 밖의 이동입니다.')
      closePanel()
      expanded.add(owner(id).id)
      draw()
      selectedEdge = edgeKey(visible.get(from), visible.get(dest), t)
      fitBox(boxes.get(id), compact.matches ? 12 : 54)
    })
    reveal.dataset.revealState = id
    facts.prepend(reveal)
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

function ports(edge, cache) {
  const card = cardMap.get(edge.src)
  const keys = cache.get(card) || new Map()
  if (!cache.has(card))
    for (const el of card.querySelectorAll('[data-act]')) {
      const key = el.dataset.key
      if (!keys.has(key)) keys.set(key, [])
      keys.get(key).push(el)
    }
  cache.set(card, keys)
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
  if (!wires || mode === 'focus' || mode === 'structure') return
  const used = []
  const cache = new Map()
  const edges = connections().map((edge) => ({ ...edge, ...ports(edge, cache) }))
  for (const edge of edges) {
    const { key, src, dest, items } = edge
    const { from, t } = items[0]
    const a = boxes.get(src),
      b = boxes.get(dest)
    const { y, origins } = edge
    const rank = priority(edge)
    const selected = key === selectedEdge
    const kind = !t.to && t.status !== 'unknown' ? 'routeOnly' : t.status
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
      (from !== src ? '접힌 출발 상태 · ' : '') +
      get(from).name +
      ' → ' +
      (target(t) !== dest ? '접힌 도착 상태 · ' : '') +
      destLabel(t) +
      ' · ' +
      get(t.actionRef).label +
      (items.length > 1 ? ' 외 ' + (items.length - 1) + '건' : '')
    const group = svg(layer, 'g', {
      class: 'edge rank' + rank + (selected ? ' picked' : ''),
      role: 'button',
      tabindex: 0,
      'aria-label': label,
      'data-kind': flowKind(t, from),
      'data-src': src,
      'data-dest': dest,
      'data-from': from,
      'data-to': t.to || '',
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
  pane.removeAttribute('data-dev')
  pane.hidden = true
  selectedEdge = undefined
  schedule()
}
// 전체 보기와 연결 보기는 서로 다른 필터 선택을 유지한다. 목적지가 없는 기록은 목록으로 확인한다.
const menu = $('filterMenu')
function toggleMenu(open) {
  menu.hidden = !open
  $('filters').setAttribute('aria-expanded', String(open))
}
function setFilters(types) {
  filters[mode] = new Set(types)
  closePanel()
  if (mode === 'linked') {
    const before = boxes
    draw()
    if (
      before.size !== boxes.size ||
      [...boxes].some(([id, b]) => before.get(id)?.x !== b.x || before.get(id).y !== b.y)
    )
      fit()
  } else updateFilters()
}
function updateFilters() {
  $('filters').hidden = mode === 'focus' || mode === 'structure'
  if ($('filters').hidden) return
  const types = filters[mode]
  for (const el of $('types').querySelectorAll('input')) el.checked = types.has(el.value)
  const active = types.size !== Object.keys(categories).length
  $('filters').setAttribute('aria-pressed', String(active))
  $('filters').querySelector('span').textContent = active ? '연결 필터 · ' + types.size : '연결 필터'
  const unresolved = flows(selectedId()).filter(
    (t) => types.has(flowKind(t, selectedId())) && (!target(t) || target(t) === selectedId()),
  )
  $('unresolved').hidden = !unresolved.length
  $('unresolved').textContent = '제자리·목적지 없음 ' + unresolved.length + '개'
  $('unresolved').onclick = () => {
    toggleMenu(false)
    panel('제자리·목적지 없는 동작')
    for (const t of unresolved)
      button(facts, get(t.actionRef).label + ' · ' + (target(t) ? '제자리' : '목적지 없음'), () =>
        inspectAction(t, current),
      )
  }
}
for (const [type, name] of Object.entries(categories)) {
  const label = add($('types'), 'label')
  const check = add(label, 'input')
  check.type = 'checkbox'
  check.value = type
  add(label, 'span', name)
  check.onchange = () => setFilters([...$('types').querySelectorAll('input:checked')].map((el) => el.value))
}
$('filters').setAttribute('aria-controls', 'filterMenu')
toggleMenu(false)
$('filters').onclick = () => toggleMenu(menu.hidden)
$('mainFlows').onclick = () => setFilters(primary)
$('allFlows').onclick = () => setFilters(Object.keys(categories))
$('applyFilters').onclick = () => {
  toggleMenu(false)
  $('filters').focus()
}
document.addEventListener('pointerdown', (e) => {
  if (!menu.hidden && !e.target.closest('#filters,#filterMenu')) toggleMenu(false)
})
$('close').onclick = closePanel
$('info').onclick = info
$('menu').onclick = () => {
  closePanel()
  $('index').classList.toggle('open')
  syncSelection()
}
view.addEventListener('pointerdown', () => $('index').classList.remove('open'))
for (const id of ['structure', 'board', 'linked', 'focus'])
  $(id).onclick = () => {
    toggleMenu(false)
    mode = id
    closePanel()
    select(page, current, true)
    if (id === 'linked' || id === 'structure') fit()
  }
$('selection').onclick = () => {
  if (mode === 'focus') showLayers(page, current)
  else details(page, current)
  centerSelected()
}
$('stateOnly').onclick = () => {
  separateStates = !separateStates
  draw()
  fit()
}
$('depth').onchange = () => {
  draw()
  fit()
}
function allExpanded() {
  const expandable = [...groups].filter(([, ids]) => ids.length > 1)
  return expandable.length > 0 && expandable.every(([key]) => expanded.has(key))
}
$('expand').onclick = () => {
  closePanel()
  const folding = allExpanded()
  for (const [key, ids] of groups) {
    if (folding) expanded.delete(key)
    else if (ids.length > 1) expanded.add(key)
  }
  if (folding && (mode === 'board' || mode === 'structure') && current?.id !== page.defaultStateRef) {
    clearJourney()
    current = get(page.defaultStateRef)
  }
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
  if (document.querySelector('dialog[open]')) return
  if (e.key === 'Escape') {
    if (!menu.hidden) return toggleMenu(false)
    if (!journey.hidden && pane.hidden) return clearJourney()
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
setupWorkbench()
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
    camera.panBy(dw / 2, dh / 2)
  }
}).observe(view)
docked.addEventListener('change', () => {
  if (mode === 'focus') centerSelected()
})
compact.addEventListener('change', () => {
  showMap = !compact.matches
  drawMap()
  centerSelected()
})
