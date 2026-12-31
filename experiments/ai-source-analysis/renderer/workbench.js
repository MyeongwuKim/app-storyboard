// 추가 도구는 현재 페이지와 캔버스를 공유한다. 보드 자체를 바꾸지 않고 결과만 표시한다.
function explorerContext() {
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob($('context').content.textContent), s => s.charCodeAt(0))))
}

function devPanel(id, title) {
  panel(title)
  pane.dataset.dev = id
  const root = add(facts, 'section', undefined, 'devPane')
  add(root, 'small', titleOf(page) + '  /  ' + pathOf(page), 'devPath')
  return root
}

function showChanges() {
  const root = devPanel('updates', '변경 및 갱신')
  const plan = explorerContext().plan
  const units = data.metadata.units || []
  add(root, 'h4', plan ? '최근 갱신' : '저장된 분석본')
  add(root, 'p', new Date(plan?.updated || data.metadata.finished).toLocaleString('ko-KR'))
  if (plan?.commit) add(root, 'div', (plan.branch || '분리된 HEAD') + ' · ' + plan.commit.slice(0, 10), 'code')
  if (!plan) add(root, 'p', '이 분석본에는 변경 이력이 없습니다. direct --watch로 다음 변경부터 추적할 수 있습니다.')
  if (plan) {
    const metrics = add(root, 'div', undefined, 'devCounts')
    for (const [key, label] of [['changes','파일 변경'],['affected','분석 단위'],['reuse','재사용']]) {
      const cell = add(metrics, 'div')
      add(cell, 'strong', plan[key].length)
      add(cell, 'small', label)
    }
    const kinds = {added:'추가', removed:'삭제', modified:'수정', renamed:'이름 변경'}
    for (const file of plan.changes)
      add(root, 'div', [kinds[file.kind], file.previous, file.file, file.design ? '디자인' : ''].filter(Boolean).join(' · '), 'code')
    add(root, 'h4', '영향 화면 ' + plan.pages.length)
    for (const id of plan.pages) {
      const screen = data.screens.find(s => s.id === id)
      if (screen) button(root, titleOf(screen), () => select(screen, get(screen.defaultStateRef)))
      else add(root, 'p', id + ' · 이전 분석본에만 있음')
    }
  }
  add(root, 'h4', '분석 단위 · ' + units.length)
  for (const unit of units) {
    const row = add(root, 'details')
    add(row, 'summary', unit.id + ' · ' + (plan ? plan.reuse.includes(unit.id) ? '재사용' : '반영' : '저장됨'))
    for (const file of unit.files) add(row, 'div', file, 'code')
  }
}

// 목적과 묶음은 AI의 해석이다. 이동은 분석본에 남은 전환 ID와 실제 도착 상태만 따라간다.
function showServiceMap() {
  const root = devPanel('map', '서비스 구조와 여정')
  const map = explorerContext().map
  const list = value => Array.isArray(value) ? value : []
  const screens = new Map(order.map(s => [s.id, s]))
  const moves = new Map(data.transitions.map(t => [t.id, t]))
  const membership = new Map()
  const sections = []
  function section(name, pages, type) {
    if (!pages.length) return
    const entry = { name, pages, type, links: new Map() }
    sections.push(entry)
    for (const s of pages) {
      if (!membership.has(s.id)) membership.set(s.id, [])
      membership.get(s.id).push(entry)
    }
  }
  for (const g of list(map?.groups)) {
    if (typeof g?.name !== 'string') continue
    section(g.name, [...new Set(list(g.screenRefs))].map(id => screens.get(id)).filter(Boolean), 'AI 분류')
  }
  // 일부 화면만 분류된 결과에서도 나머지 화면을 기존 사이트맵의 소속으로 남긴다.
  for (const group of hierarchy.groups)
    section(group.title, group.nodes.map(n => n.s).filter(s => !membership.has(s.id)), '구조')
  for (const t of data.transitions) {
    const dest = routePage(t)
    if (!dest || t.status === 'unknown') continue
    for (const id of [t.from].flat()) {
      const src = owner(id)
      if (src === dest) continue
      for (const start of membership.get(src.id) || [])
        for (const end of membership.get(dest.id) || []) {
          if (start === end) continue
          if (!start.links.has(end)) start.links.set(end, new Map())
          const links = start.links.get(end)
          if (!links.has(t)) links.set(t, [])
          links.get(t).push(id)
        }
    }
  }
  function open(s, state, view = 'board') {
    closePanel()
    mode = view
    select(s, state)
    if (view === 'linked') fit()
  }
  // 전환이 여러 상태에서 출발하면 특정 조건을 임의로 선택하지 않는다.
  function step(parent, t, from) {
    const card = add(parent, 'div', undefined, 'serviceStep')
    const label = get(t.actionRef).label
    const dest = routePage(t)
    add(card, 'strong', label + ' → ' + (dest ? titleOf(dest) : destLabel(t)))
    add(card, 'small', [statuses[t.status], !t.to && t.destinationRouteRef && '경로만 확인',
      t.condition || get(t.actionRef).condition, t.reason].filter(Boolean).join(' · '))
    const field = from.length > 1 ? add(card, 'select') : null
    if (field) {
      field.setAttribute('aria-label', label + ' 출발 상태')
      for (const id of from) add(field,'option',titleOf(owner(id)) + ' · ' + get(id).name).value = id
    } else add(card, 'small', '출발 · ' + titleOf(owner(from[0])) + ' / ' + get(from[0]).name)
    const source = () => get(field ? field.value : from[0])
    const tools = add(card, 'div', undefined, 'serviceTools')
    button(tools, '출발', () => open(owner(source().id), source()))
    if (dest && t.status !== 'unknown') {
      if (t.to) button(tools, destination(t).name, () => open(dest, destination(t)), 'stepTarget')
      else if (dest.defaultStateRef) button(tools, '기본 예시', () => {
        const state = source()
        open(owner(state.id), state)
        openExample(t, state)
      }, 'stepTarget')
    }
    button(tools, '근거', () => {
      const state = source()
      open(owner(state.id), state)
      inspectAction(t, state)
    }, 'stepEvidence')
  }
  function fold(parent, cls, label, expand) {
    const item = add(parent, 'details', undefined, cls)
    add(item, 'summary', label)
    item.ontoggle = () => {
      if (!item.open) return
      item.ontoggle = null
      expand(item)
    }
    return item
  }
  if (typeof map?.purpose === 'string') add(root, 'p', 'AI 해석 · ' + map.purpose, 'servicePurpose')
  add(root, 'h4', '사용자 여정 · AI 해석')
  const journeys = list(map?.journeys).filter(j => typeof j?.goal === 'string')
  if (!journeys.length) add(root, 'p', '목적별 여정이 기록되지 않았습니다. 화면별 흐름에서 기존 전환을 확인하세요.')
  for (const j of journeys) fold(root, 'serviceJourney', j.goal, item => {
    let previous
    if (!list(j.transitionRefs).length) add(item, 'p', '미연결 · 단계 기록 없음')
    for (const id of list(j.transitionRefs)) {
      const t = moves.get(id)
      if (!t) add(item, 'p', '미연결 · 전환 기록 없음')
      else {
        const starts = [t.from].flat()
        const linked = previous?.to && previous.status !== 'unknown' && starts.includes(previous.to)
        if (previous && !linked) add(item, 'p', '앞 단계와의 연결 미확인')
        step(item, t, linked ? [previous.to] : starts)
      }
      previous = t
    }
  })
  add(root, 'h4', '기능과 화면 · ' + screens.size)
  for (const g of sections) {
    const box = add(root, 'details', undefined, 'serviceGroup')
    box.open = g.pages.includes(page)
    const head = add(box, 'summary', g.name)
    add(head, 'small', g.type + ' · ' + g.pages.length)
    for (const s of g.pages) {
      const state = s === page ? current : get(s.defaultStateRef)
      const row = add(box, 'div', undefined, 'serviceRow')
      const jump = button(row, titleOf(s), () => open(s,state),'servicePage')
      if (s === page) jump.setAttribute('aria-current','page')
      add(jump, 'small', pathOf(s))
      const tools = add(row, 'div', undefined, 'serviceTools')
      button(tools, '흐름', () => open(s,state,'linked'))
      button(tools, '컴포넌트', () => open(s,state,'focus'))
      button(tools, '데이터', () => {open(s,state,'focus');showDataFlow()})
      fold(row, 'serviceSource', '소스', el => references(el, s.sourceRefs))
    }
    for (const [dest, links] of g.links)
      fold(box, 'serviceEdge', '→ ' + dest.name + ' · 전환 ' + links.size, item => {
        for (const [t, from] of links) step(item,t,from)
      })
  }
}

function setupWorkbench() {
  const trigger = $('develop'), list = $('devMenu')
  function toggle(open) {
    list.hidden = !open
    trigger.setAttribute('aria-expanded', String(open))
  }
  for (const [id, label, run] of [
    ['map', '서비스 구조와 여정', showServiceMap],
    ['flow', '데이터 흐름', () => showDataFlow()],
    ['sim', '상태 시뮬레이터', () => showSimulator()],
    ['ask', '프로젝트 질문', () => showQuestions()],
    ['updates', '변경 및 갱신', showChanges],
  ]) {
    button(list, label, () => {toggle(false);run()}).id = 'dev-' + id
  }
  trigger.onclick = () => toggle(list.hidden)
  document.addEventListener('pointerdown', e => {
    if (!e.target.closest('#develop,#devMenu')) toggle(false)
  })
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !list.hidden) {toggle(false);trigger.focus()}
  })
  const grip = add(pane, 'div', undefined, 'devGrip')
  grip.setAttribute('role','separator')
  grip.setAttribute('aria-label', '상세 패널 너비')
  grip.setAttribute('aria-orientation','vertical')
  grip.onpointerdown = e => grip.setPointerCapture(e.pointerId)
  grip.onpointermove = e => {
    if (grip.hasPointerCapture(e.pointerId))
      pane.style.setProperty('--tool-width', Math.max(290, Math.min(innerWidth * .58, innerWidth - e.clientX)) + 'px')
  }
}
