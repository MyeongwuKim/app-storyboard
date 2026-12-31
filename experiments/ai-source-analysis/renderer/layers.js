// 선택 모드에서는 재구성한 화면의 이벤트를 실행하지 않고 해당 컴포넌트의 근거를 연다.
let pickingLayers = true

/** 현재 카드에서만 명시된 연결을 모은다. 같은 키를 반복 렌더링한 행도 DOM별로 구분한다. */
function layerBindings(mount) {
  const roots = new Map()
  for (const c of data.components) {
    if (!c.rootRef) continue
    if (!roots.has(c.rootRef)) roots.set(c.rootRef, [])
    roots.get(c.rootRef).push(c.id)
  }
  const instances = new Map(),
    owners = new Map()
  for (const el of mount?.querySelectorAll('[data-key]') || []) {
    const e = get(el.dataset.key)
    // 공용 루트 재사용은 특정 인스턴스와의 연결 근거가 되지 않는다.
    const candidates = roots.get(e.id) || []
    const ids = new Set([e.componentRef, candidates.length === 1 && candidates[0]].filter(Boolean))
    for (const id of ids) {
      if (!instances.has(id)) instances.set(id, [])
      instances.get(id).push(el)
    }
    // 한 루트에 여러 선언이 있는 경우 요소가 지정한 componentRef를 우선한다.
    if (e.componentRef || ids.size === 1) owners.set(el, e.componentRef || [...ids][0])
  }
  return { instances, owners }
}

/** 연결된 DOM에서만 강조를 갱신한다. display: contents는 자체 박스가 없어 자식 박스에 테두리를 그린다. */
function markLayer(mount, el) {
  for (const old of mount?.querySelectorAll('[data-layer-mark], .layer-box') || []) {
    old.removeAttribute('data-layer-mark')
    old.classList.remove('layer-box')
  }
  if (!el) return
  el.dataset.layerMark = el.dataset.key
  markLayerBox(el)
  function markLayerBox(node) {
    if (getComputedStyle(node).display === 'contents') {
      for (const child of node.children) markLayerBox(child)
    } else node.classList.add('layer-box')
  }
}

/** 화면에 표시할 근거와 전달값을 구분하고, 없는 값은 소스나 예시 데이터로 채우지 않는다. */
function layerDetails(parent, c, el, state, clicked) {
  parent.replaceChildren()
  const e = get(el?.dataset.key)
  const heading = add(parent, 'h3', c?.name || '연결되지 않은 요소')
  if (clicked && clicked !== el && c) {
    add(parent, 'p', '클릭한 요소에 직접 연결이 없어 가장 가까운 상위 컴포넌트를 선택했습니다.', 'layer-note')
    const hit = get(clicked.dataset.key)
    sources('선택한 <' + hit.tag + '> 근거', hit.sourceRefs)
  }
  if (!el) {
    const recorded = c && (c.rootRef || data.elements.some((element) => element.componentRef === c.id))
    const message = recorded
      ? '현재 상태의 HTML에 연결된 요소가 없습니다.'
      : '분석 결과에 HTML 요소와의 연결이 기록되지 않았습니다.'
    add(parent, 'p', message, 'layer-note')
  }
  if (c?.reason) add(parent, 'p', c.reason)
  if (e) add(heading, 'small', ' <' + e.tag + '>')
  function sources(label, refs) {
    const list = add(parent, 'details')
    add(list, 'summary', label + ' · ' + refs.length)
    references(list, refs)
  }
  if (c) {
    add(parent, 'h4', '컴포넌트 소스')
    // 한 컴포넌트의 근거에 라우터, 스타일, 상위 호출부도 섞여 있어 동일한 이름의 근거를 먼저 제시한다.
    const sameName = (id) => {
      const ref = get(id)
      return ref.symbol === c.name || ref.file.split('/').at(-1).split('.')[0] === c.name
    }
    const first = c.sourceRefs.find(sameName) || c.sourceRefs[0]
    references(parent, [first])
    if (c.sourceRefs.length > 1)
      sources(
        '추가 근거',
        c.sourceRefs.filter((id) => id !== first),
      )
    add(parent, 'h4', 'Props')
    add(parent, 'div', '선언 · ' + (c.props?.join(', ') || '기록 없음'))
    const props = e?.componentRef === c.id ? e.props : undefined
    add(parent, 'div', '전달값 · ' + (props ? JSON.stringify(props) : '기록 없음'))
  }
  if (e) sources('HTML 요소 근거', e.sourceRefs)
  add(parent, 'h4', '표시 조건')
  if (state) add(parent, 'div', '화면 · ' + (state.condition || state.name))
  const when = e?.visual?.visibleWhen
  const condition = [e?.condition, when && when.field + ' = ' + JSON.stringify(when.equals)]
  add(parent, 'div', '요소 · ' + (condition.filter(Boolean).join(' · ') || '기록 없음'))
  add(parent, 'h4', '데이터 의존성')
  const deps = data.dependencies.filter((d) => d.componentRefs.includes(c?.id))
  if (!deps.length) add(parent, 'div', '기록 없음')
  for (const d of deps) {
    add(parent, 'b', d.name + ' · ' + d.kind)
    if (d.fields.length) add(parent, 'div', d.fields.join(', '))
    sources('데이터 근거', d.sourceRefs)
  }
  const repeated = el?.closest('[data-repeat]')
  if (repeated) {
    const sample = get(repeated.dataset.repeat)
    add(parent, 'h4', '예시 행 · ' + sample.name)
    add(parent, 'div', JSON.stringify(sample.data[repeated.dataset.row]), 'code')
  }
  add(parent, 'h4', '영역 내 동작')
  const actions = new Map()
  if (el) {
    for (const node of [el, ...el.querySelectorAll('[data-act]')]) {
      for (const id of get(node.dataset.key)?.actionRefs || []) {
        if (!actions.has(id)) actions.set(id, [])
        actions.get(id).push(node)
      }
    }
  }
  if (!actions.size) add(parent, 'div', '기록 없음')
  for (const [id, nodes] of actions) {
    const action = get(id)
    const item = add(parent, 'details')
    add(item, 'summary', action.label + ' · ' + action.trigger)
    add(item, 'div', [action.handler, action.condition].filter(Boolean).join(' · '), 'code')
    for (const t of flows(state.id)) {
      if (t.actionRef === id && nodes.some((node) => bound(t, node)))
        add(item, 'p', [statuses[t.status], t.condition, '→ ' + destLabel(t)].filter(Boolean).join(' · '))
    }
    references(item, action.sourceRefs)
  }
}

/** 화면의 선언 트리를 먼저 그리고 별도로 연결된 레이아웃·오버레이도 탐색할 수 있게 한다. */
function showLayers(s, state) {
  panel('컴포넌트')
  const mount = cardMap.get(state?.id)?.querySelector('.mount')
  const { instances, owners } = layerBindings(mount)
  const root = add(facts, 'section')
  root.id = 'layers'
  const controls = add(root, 'div', undefined, 'layer-controls')
  const pick = button(controls, '요소 선택', () => setPicking(true))
  const play = button(controls, '동작 시뮬레이션', () => setPicking(false))
  pick.id = 'layerPick'
  play.id = 'layerPlay'
  pick.disabled = play.disabled = !mount
  const summary = add(root, 'div', undefined, 'layer-note')
  const tree = add(root, 'div')
  tree.id = 'layerTree'
  tree.setAttribute('role', 'group')
  tree.setAttribute('aria-label', '컴포넌트 트리')
  const details = add(root, 'section')
  details.id = 'layerDetails'
  details.setAttribute('aria-live', 'polite')
  const rows = new Map()
  let activeElement

  function setPicking(value) {
    pickingLayers = value
    pick.setAttribute('aria-pressed', String(value))
    play.setAttribute('aria-pressed', String(!value))
    mount?.classList.toggle('layer-picking', value)
    markLayer(mount, value ? activeElement : null)
  }

  function chooseLayer(id, el, clicked) {
    const row = rows.get(id)
    activeElement = el
    for (const selected of tree.querySelectorAll('[aria-current]')) selected.removeAttribute('aria-current')
    if (row) {
      for (let p = row.parent; p; p = p.parent) p.expand(true)
      const item = row.items.get(el)
      if (item) row.expand(true)
      row.name.setAttribute('aria-current', 'true')
      item?.setAttribute('aria-current', 'true')
      const selected = item || row.name
      const top = selected.getBoundingClientRect().top - tree.getBoundingClientRect().top
      if (top < 0 || top + selected.offsetHeight > tree.clientHeight)
        tree.scrollTop += top - (tree.clientHeight - selected.offsetHeight) / 2
    }
    markLayer(mount, pickingLayers ? el : null)
    layerDetails(details, get(id), el, state, clicked)
    details.scrollTop = 0
  }

  function branch(id, parent, extra = false) {
    if (rows.has(id)) return
    const c = get(id)
    const elements = instances.get(id) || []
    const container = parent?.children || tree
    const line = add(container, 'div', undefined, 'layer-line')
    const toggle = button(line, '', () => row.expand(row.children.hidden), 'layer-toggle')
    const name = button(line, c.name, () => selectRow(elements[0]), 'layer-name')
    name.dataset.componentId = id
    name.title = c.name
    if (elements.length !== 1) add(name, 'span', elements.length ? '× ' + elements.length : '미연결')
    const children = add(container, 'div', undefined, 'layer-children')
    const row = {
      name,
      children,
      parent,
      items: new Map(),
      expand(open) {
        children.hidden = !open
        toggle.setAttribute('aria-expanded', String(open))
        toggle.setAttribute('aria-label', c.name + (open ? ' 접기' : ' 펼치기'))
      },
    }
    rows.set(id, row)
    function selectRow(el) {
      if (!pickingLayers) setPicking(true)
      chooseLayer(id, el)
      const box = mount?.querySelector('.layer-box')
      if (box) box.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    if (elements.length > 1) {
      elements.forEach((el, i) => {
        const text = el.textContent.trim().replace(/\s+/g, ' ').slice(0, 40)
        const label = i + 1 + ' · ' + (text || el.dataset.key)
        const item = button(children, label, () => selectRow(el), 'layer-instance')
        item.dataset.instance = i
        item.title = c.name + ' · ' + label
        row.items.set(el, item)
      })
    }
    // 공통 레이아웃의 선언 트리에는 다른 페이지도 있어 이 화면에 실제로 연결된 자식만 포함한다.
    for (const child of c.children || []) {
      if (!extra || instances.has(child)) branch(child, row, extra)
    }
    toggle.disabled = !children.childElementCount
    if (!toggle.disabled) row.expand(elements.length < 2)
    else toggle.setAttribute('aria-hidden', 'true')
  }

  branch(s.componentRef)
  for (const id of instances.keys()) {
    if (rows.has(id)) continue
    if (!tree.querySelector('.layer-extra')) add(tree, 'h4', '화면에 함께 연결된 컴포넌트', 'layer-extra')
    branch(id, undefined, true)
  }
  const missing = rows.size - instances.size
  add(summary, 'span', 'HTML 연결 ' + instances.size + '개 · 미연결 ' + missing + '개')
  root.addEventListener('layerpick', (event) => {
    const clicked = event.detail.closest('[data-key]')
    for (let el = clicked; el && el !== mount; el = el.parentElement) {
      if (owners.has(el)) return chooseLayer(owners.get(el), el, clicked)
    }
    chooseLayer(undefined, clicked)
  })
  setPicking(pickingLayers)
  const first = [...rows.keys()].find((id) => instances.has(id)) || s.componentRef
  chooseLayer(first, instances.get(first)?.[0])
  const branches = [...rows.values()].filter((row) => row.children.childElementCount)
  if (branches.length) {
    const fold = button(summary, '모두 접기', () => {
      const open = branches.every((row) => row.children.hidden)
      for (const row of branches) row.expand(open)
    })
    tree.addEventListener('click', updateFold)
    fold.addEventListener('click', updateFold)
    root.addEventListener('layerpick', updateFold)
    function updateFold() {
      fold.textContent = branches.every((row) => row.children.hidden) ? '모두 펼치기' : '모두 접기'
    }
    updateFold()
  }
}

/** 기존 상세 패널이 다른 정보로 바뀌었거나 닫혔다면 트리를 복원하고 클릭한 행을 선택한다. */
function pickLayer(target) {
  if (!cardMap.get(current?.id)?.querySelector('.mount')?.contains(target)) return
  if (pane.hidden || !$('layers')) showLayers(page, current)
  $('layers').dispatchEvent(new CustomEvent('layerpick', { detail: target }))
}
