/**
 * 개발 도구 → 데이터 흐름. 현재 화면의 의존성과 선언 계층을 별도로 탐색한다.
 * focusId는 의존성·샘플·요소·컴포넌트 ID, instance는 현재 DOM 노드 또는 0부터 시작하는 표시 순번이다.
 */
function showDataFlow(focusId, instance) {
  if (mode !== 'focus') {
    mode = 'focus'
    draw()
  }
  const root = devPanel('flow', '데이터 흐름')
  const mount = cardMap.get(current?.id)?.querySelector('.mount')
  const { instances, owners } = layerBindings(mount)
  const repeated = [...(mount?.querySelectorAll('[data-repeat]') || [])]
  const components = descendants(page.componentRef)
  const referencesByElement = new Set(data.elements.map(e => e.componentRef))
  // layerBindings와 같은 규칙으로 하나의 선언만 가리키는 루트만 역방향 탐색에 쓴다.
  const uniqueRoots = new Map()
  for (const c of data.components) {
    if (c.rootRef) uniqueRoots.set(c.rootRef, uniqueRoots.has(c.rootRef) ? null : c.id)
  }
  for (const id of instances.keys()) components.add(id)
  const sampleIds = new Set(repeated.map(el => el.dataset.repeat))
  const deps = new Set([...sampleIds].map(id => get(id).dependencyRef))
  const downstream = new Map()
  for (const d of data.dependencies) {
    if (d.componentRefs.some(id => components.has(id))) deps.add(d.id)
    for (const upstream of d.upstreamRefs || []) {
      if (!downstream.has(upstream)) downstream.set(upstream, [])
      downstream.get(upstream).push(d.id)
    }
  }
  // Set 순회에 새로 찾은 상위 의존성을 추가한다. 같은 ID는 한 번만 확장한다.
  for (const id of deps) for (const upstream of get(id).upstreamRefs || []) deps.add(upstream)

  const toolbar = add(root, 'div', undefined, 'flowTools')
  const search = add(toolbar, 'input')
  search.type = 'search'
  search.placeholder = '이름 · 필드 · 파일 검색'
  search.setAttribute('aria-label', '데이터 흐름 검색')
  const fold = button(toolbar, '접기', () => {
    const open = !branches.some(b => b.open)
    for (const b of branches) b.open = open
    updateFold()
  })
  let zoom = 100
  button(toolbar, '−', () => scale(-10)).setAttribute('aria-label', '그래프 축소')
  const reset = button(toolbar, '100%', () => scale(100 - zoom))
  button(toolbar, '+', () => scale(10)).setAttribute('aria-label', '그래프 확대')
  const graph = add(root, 'div')
  graph.id = 'flowGraph'
  const details = add(root, 'section')
  details.id = 'flowDetails'
  details.setAttribute('aria-live', 'polite')
  const branches = [], nodes = []
  function scale(delta) {
    zoom = Math.min(180, Math.max(70, zoom + delta))
    graph.style.zoom = zoom / 100
    reset.textContent = zoom + '%'
  }
  function updateFold() {
    fold.textContent = branches.some(b => b.open) ? '접기' : '펼치기'
  }

  function descendants(start) {
    const ids = new Set([start])
    for (const id of ids) for (const child of get(id).children || []) ids.add(child)
    return ids
  }

  // 선언에 적힌 종류를 표시한다. 같은 파일을 참조하거나 이름이 비슷해도 간선을 추가하지 않는다.
  function category(kind) {
    if (/store|zustand|redux|스토어/i.test(kind)) return 'Store'
    if (/hook|훅/i.test(kind)) return 'Hook'
    if (/api|graphql|rest\b|http/i.test(kind)) return 'API'
    return '데이터'
  }

  function node(parent, record, kind, title, edge, el) {
    const group = add(parent, 'div', undefined, 'flowNode')
    if (edge) add(group, 'small', edge, 'flowEdge')
    const line = add(group, 'div', undefined, 'flowLine')
    const choose = button(line, '', () => inspect(item))
    choose.dataset.flowId = record.id
    choose.dataset.kind = kind
    add(choose, 'span', kind)
    add(choose, 'b', title)
    const item = { record, el, group, choose }
    nodes.push(item)
    return item
  }

  function branch(item) {
    const block = add(item.group, 'details', undefined, 'flowChildren')
    const toggle = add(block, 'summary')
    toggle.setAttribute('aria-label', item.record.name + ' 하위 연결')
    block.open = true
    branches.push(block)
    block.ontoggle = updateFold
    return block
  }

  function componentNode(parent, id, edge) {
    const c = get(id), elements = instances.get(id) || []
    const item = node(parent, c, '컴포넌트', c.name, edge, elements[0])
    const missing = c.rootRef || referencesByElement.has(id) ? '현재 미렌더' : '미연결'
    add(item.choose, 'small', elements.length ? '렌더 ' + elements.length : missing)
    return item
  }

  function rowNode(parent, el, edge) {
    const record = get(el.dataset.key)
    const owner = get(owners.get(el))
    const title = (owner?.name || '<' + record.tag + '>') + ' · ' + (el.textContent.trim().replace(/\s+/g, ' ').slice(0, 40) || record.id)
    const item = node(parent, record, '행', title, edge, el)
    item.choose.dataset.instance = (instances.get(owner?.id) || repeated).indexOf(el)
    item.choose.dataset.row = el.dataset.row
    item.choose.dataset.sample = el.dataset.repeat
  }

  const expandedDeps = new Set()
  function dependency(parent, id, edge, depth = 0) {
    const d = get(id)
    const item = node(parent, d, category(d.kind), d.name, edge)
    if (d.status) add(item.choose, 'small', statuses[d.status])
    if (expandedDeps.has(id)) return
    expandedDeps.add(id)
    const children = branch(item)
    // 1.1의 명시적 상위 참조만 이어 그린다. 긴 경로의 나머지는 별개 루트로 계속 표시한다.
    if (depth < 24) for (const child of downstream.get(id) || []) {
      if (!deps.has(child)) continue
      const step = get(child)
      const status = [d.status, step.status]
      const label = status.includes('unknown') ? '미확인' : status.includes('inferred') ? 'AI 추론' : '상위 의존성'
      dependency(children, child, label, depth + 1)
    }
    for (const sample of data.samples.filter(s => s.dependencyRef === id)) {
      const rows = repeated.filter(el => el.dataset.repeat === sample.id)
      const sampleItem = node(children, sample, '예시', sample.name, '예시 데이터')
      add(sampleItem.choose, 'small', '렌더 ' + rows.length)
      if (rows.length) {
        const list = branch(sampleItem)
        for (const el of rows) rowNode(list, el, '반복 ' + (Number(el.dataset.row) + 1))
      }
    }
    for (const ref of d.componentRefs) if (components.has(ref)) componentNode(children, ref, '사용')
  }
  add(graph, 'h4', '데이터 출처 · ' + deps.size)
  if (!deps.size) add(graph, 'p', '이 화면에 연결된 데이터 의존성이 없습니다.')
  for (const id of deps) if (!get(id).upstreamRefs?.length) dependency(graph, id)
  for (const id of deps) if (!expandedDeps.has(id)) dependency(graph, id)

  add(graph, 'h4', '컴포넌트 계층 · ' + components.size)
  const seen = new Set()
  function tree(parent, id, depth = 0) {
    const item = componentNode(parent, id, depth ? '하위' : '')
    if (seen.has(id)) return
    seen.add(id)
    const children = depth < 24 ? (get(id).children || []).filter(child => components.has(child)) : []
    const elements = instances.get(id) || []
    if (!children.length && elements.length < 2) return
    const list = branch(item)
    if (elements.length > 1) elements.forEach((el, i) => {
      const row = node(list, get(id), '인스턴스', el.textContent.trim().slice(0, 36) || el.dataset.key, '렌더 ' + (i + 1), el)
      row.choose.dataset.instance = i
    })
    for (const child of children) tree(list, child, depth + 1)
  }
  for (const id of components) if (!seen.has(id)) tree(graph, id)
  const empty = add(graph, 'p', '일치하는 항목이 없습니다.')
  empty.hidden = true
  search.oninput = () => {
    const q = search.value.trim().toLowerCase()
    for (const { choose, group, record } of nodes) {
      const text = [choose.textContent, record.id, record.kind, ...(record.fields || []), ...(record.props instanceof Array ? record.props : []),
        ...record.sourceRefs.map(id => get(id).file)]
      group.hidden = !text.join(' ').toLowerCase().includes(q)
    }
    if (q) for (const { group } of nodes) if (!group.hidden) reveal(group)
    empty.hidden = nodes.some(n => !n.group.hidden)
  }
  function reveal(group) {
    for (let p = group; p !== graph; p = p.parentElement) {
      p.hidden = false
      if (p.tagName === 'DETAILS') p.open = true
    }
  }

  // 사용 화면은 선언 트리와 각 상태의 실제 요소 참조를 따로 확인한다.
  function usage(record) {
    const ids = new Set(record.componentRefs || [record.id])
    // 현재 그래프 밖에 있는 소비처도 의존성의 명시된 하위 참조로만 찾는다.
    const consumers = new Set(record.componentRefs ? [record.id] : [])
    for (const id of consumers) {
      for (const child of downstream.get(id) || []) consumers.add(child)
      for (const component of get(id).componentRefs) ids.add(component)
    }
    const links = add(details, 'details')
    const title = add(links, 'summary')
    let count = 0
    for (const screen of data.screens) {
      const declares = [...descendants(screen.componentRef)].some(id => ids.has(id))
      const state = screen.states.map(get).find(s => {
        const elements = new Set([s.rootRef, s.overlayRef, get(screen.layoutRef)?.rootRef].filter(Boolean))
        for (const id of elements) {
          const e = get(id)
          if (ids.has(e.componentRef) || ids.has(uniqueRoots.get(id)) || record.id === e.repeatRef ||
            id === record.id || consumers.has(get(e.repeatRef)?.dependencyRef)) return true
          for (const child of e.children || []) elements.add(child)
        }
      })
      if (!declares && !state) continue
      count++
      button(links, titleOf(screen) + ' · ' + pathOf(screen), () => {
        select(screen, state || get(screen.defaultStateRef))
        showDataFlow(record.id)
      }).dataset.flowPage = screen.id
    }
    title.textContent = '사용 화면 · ' + count
  }

  function inspect(item, clicked) {
    const { record, el, choose, group } = item
    for (const b of graph.querySelectorAll('[aria-current],.flowRelated')) {
      b.removeAttribute('aria-current')
      b.classList.remove('flowRelated')
    }
    if (choose) {
      choose.setAttribute('aria-current', 'true')
      reveal(group)
      choose.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    // 의존성은 직접 사용하는 컴포넌트와 명시된 예시 행만 함께 강조한다.
    // markLayer의 첫 호출에서만 이전 선택을 지우고 나머지 영역은 같은 선택에 더한다.
    const targets = new Set(el ? [el] : [])
    if (record.componentRefs || record.dependencyRef) {
      for (const id of record.componentRefs || []) for (const node of instances.get(id) || []) targets.add(node)
      for (const row of repeated) {
        const sample = get(row.dataset.repeat)
        if (sample.id === record.id || sample.dependencyRef === record.id) targets.add(row)
      }
      for (const n of nodes) {
        if (targets.has(n.el) || n.record.dependencyRef === record.id || record.componentRefs?.includes(n.record.id))
          n.choose.classList.add('flowRelated')
      }
    }
    markLayer(mount)
    for (const target of targets) markLayer(null, target)
    mount?.querySelector('.layer-box')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    details.replaceChildren()
    details.scrollTop = 0
    const c = components.has(record.id) ? record : get(owners.get(el))
    if (c || el) {
      layerDetails(details, c, el, current, clicked)
      if (el) add(details, 'div', 'HTML · ' + el.dataset.key, 'code')
      usage(c || record)
      return
    }
    add(details, 'h3', record.name)
    add(details, 'small', '현재 렌더 영역 ' + targets.size + '개')
    if (record.kind) {
      add(details, 'small', [record.kind, statuses[record.status]].filter(Boolean).join(' · '))
      if (record.reason) add(details, 'p', record.reason)
      add(details, 'p', '필드 · ' + (record.fields.join(', ') || '기록 없음'))
    } else {
      add(details, 'div', JSON.stringify(record.data), 'code')
    }
    references(details, record.sourceRefs)
    usage(record)
  }

  root.addEventListener('flowpick', event => {
    const clicked = event.detail.closest('[data-key]')
    if (!clicked || !mount?.contains(clicked)) return
    search.value = ''
    search.oninput()
    for (let el = clicked; el !== mount; el = el.parentElement) {
      const item = nodes.find(n => n.el === el && n.choose.dataset.instance !== undefined) || nodes.find(n => n.el === el)
      if (item) return inspect(item, clicked)
    }
    inspect({ record: get(clicked.dataset.key), el: clicked }, clicked)
  })
  mount?.classList.add('layer-picking')
  centerSelected()
  const matches = nodes.filter(n => n.record.id === focusId)
  const selected = matches.find(n => instance !== undefined && (n.el === instance || n.choose.dataset.instance === String(instance)))
  inspect(selected || matches[0] || nodes.find(n => n.el?.dataset.repeat) || nodes.find(n => n.el) || nodes[0])
}

// 활성 패널로만 클릭을 전달해 화면 전이와 중복 실행되지 않게 한다.
document.addEventListener('click', event => {
  if (pane.hidden || pane.dataset.dev !== 'flow' || !event.target.closest('.chosen .mount')) return
  event.preventDefault()
  event.stopPropagation()
  facts.querySelector('.devPane').dispatchEvent(new CustomEvent('flowpick', { detail: event.target }))
}, true)
