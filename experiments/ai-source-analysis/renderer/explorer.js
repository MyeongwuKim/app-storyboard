// 레이아웃 선언의 공통 근거와 URL 포함 관계를 표시한다. 이동 횟수로 부모를 정하지 않는다.
function projectTree() {
  const groups = new Map(),
    pages = new Map(),
    entries = new Set(),
    menuPages = new Set()
  for (const r of data.routes.filter((r) => r.path === '/')) entries.add(r.redirect || r.path)
  for (const t of data.transitions) {
    if (flowKind(t, [t.from].flat()[0]) === 'nav') menuPages.add(owner(target(t))?.id)
  }
  for (const s of order) {
    const layout = get(s.layoutRef || get(s.routeRef).layoutRef)
    const source = get(layout?.sourceRefs[0])
    const key = source?.id
    if (!groups.has(key)) groups.set(key, { key, source, layouts: new Set(), roots: [], nodes: [] })
    const group = groups.get(key)
    if (layout) group.layouts.add(layout)
    const path = pathOf(s)
    const node = { s, layout, path, group, children: [], entry: entries.has(path), menu: menuPages.has(s.id) }
    group.nodes.push(node)
    pages.set(s.id, node)
  }
  for (const g of groups.values()) {
    g.title =
      g.layouts.size === 1
        ? [...g.layouts][0].name
        : g.source
          ? g.source.symbol ||
            g.source.file
              .split('/')
              .pop()
              .replace(/\.[^.]+$/, '')
          : '독립 페이지'
    // 중복 URL이나 쿼리 분기를 한 페이지 아래 임의로 귀속시키지 않는다.
    for (const n of g.nodes) {
      const parent = g.nodes
        .filter((p) => p.path.length > 1 && !/[?#*]/.test(p.path) && n.path.startsWith(p.path + '/'))
        .sort((a, b) => b.path.length - a.path.length)
      if (parent.length && parent[0].path !== parent[1]?.path) parent[0].children.push(n)
      else g.roots.push(n)
    }
    const rank = (n) => (n.entry ? 0 : n.menu ? 1 : 2)
    g.roots.sort((a, b) => rank(a) - rank(b))
  }
  return { groups: [...groups.values()], pages }
}

function treeSidebar(out, q) {
  const folded = new Set(Array.from(out.querySelectorAll('details:not([open])'), (d) => d.dataset.fold))
  const opened = new Set(Array.from(out.querySelectorAll('details[open]'), (d) => d.dataset.fold))
  out.replaceChildren()
  function disclosure(el, cls, label, key, open = true) {
    const block = add(el, 'details', undefined, cls)
    block.dataset.fold = key
    block.open = open ? !!q || !folded.has(key) : opened.has(key)
    add(block, 'summary', label)
    return block
  }
  function visit(n, parent, depth) {
    const { s, children, layout } = n
    const names = [s.name, titleOf(s), subtitle(s), layout?.name]
    if (q && !n.terms) {
      const seen = new Set()
      function searchComponent(id) {
        if (seen.has(id)) return
        seen.add(id)
        const component = get(id)
        names.push(component.name)
        component.children?.forEach(searchComponent)
      }
      searchComponent(s.componentRef)
      // 구버전에는 children 목록 없이 별도 상태의 HTML에만 연결된 구성 요소도 있다.
      const visited = new Set()
      function includeElement(key) {
        if (!key || visited.has(key)) return
        visited.add(key)
        const el = get(key)
        if (el.componentRef) names.push(get(el.componentRef).name)
        el.children?.forEach(includeElement)
      }
      includeElement(layout?.rootRef)
      for (const id of s.states) {
        includeElement(get(id).rootRef)
        includeElement(get(id).overlayRef)
      }
      for (const component of data.components) if (visited.has(component.rootRef)) names.push(component.name)
      n.terms = names.join(' ').toLowerCase()
    }
    const hit = !q || n.terms.includes(q)
    const wrap = add(parent, 'div', undefined, 'tree-item')
    if (hit) {
      const b = button(wrap, undefined, () => goPage(s, get(s.defaultStateRef)))
      b.dataset.page = s.id
      b.title = [titleOf(s), subtitle(s), layout?.name].filter(Boolean).join(' · ')
      pageButtons.set(s.id, b)
      add(
        b,
        'span',
        n.entry ? '진입' : n.menu ? '메뉴' : String(ranked.indexOf(s) + 1).padStart(2, '0'),
        'number',
      )
      const title = add(b, 'span')
      add(title, 'b', titleOf(s))
      if (componentOf(s) !== titleOf(s)) add(title, 'small', componentOf(s), 'component')
      add(title, 'span', pathOf(s), 'route')
      b.classList.toggle('active', page === s)
      if (s === page) b.setAttribute('aria-current', 'page')
      if (s.states.length > 1) {
        const list = disclosure(wrap, 'tree-states', '화면 상태 ' + s.states.length, 'state:' + s.id, false)
        for (const id of s.states) {
          const st = get(id)
          const el = button(
            list,
            (id === s.defaultStateRef ? '기본' : st.overlayRef ? '팝업' : '상태') + ' · ' + st.name,
            () => goPage(s, st),
          )
          el.dataset.stateId = id
          if (current === st) el.setAttribute('aria-current', 'true')
        }
      }
    }
    if (children.length) {
      const branch = disclosure(
        wrap,
        'tree-branch',
        hit ? '하위 경로 ' + children.length : n.path,
        'branch:' + s.id,
      )
      if (depth < 3) branch.classList.add('indent')
      for (const c of children) visit(c, branch, depth + 1)
      if (!branch.querySelector('[data-page]')) branch.remove()
    }
    if (!wrap.querySelector('[data-page]')) wrap.remove()
  }
  for (const g of hierarchy.groups) {
    const block = disclosure(out, 'tree-group', g.title + ' · ' + g.nodes.length, 'group:' + g.key)
    block.firstChild.title = g.source?.file || '별도 레이아웃 참조 없음'
    for (const n of g.roots) visit(n, block, 0)
    if (!block.querySelector('[data-page]')) block.remove()
  }
}

function goPage(s, state) {
  $('index').classList.remove('open')
  pane.hidden = true
  select(s, state)
  if (docked.matches && mode !== 'focus') {
    details(s, state)
    centerSelected()
  }
}

// 구조 보기의 축약 카드와 상태 카드는 같은 카메라 좌표계를 쓴다. 작은 미리보기만 축소한다.
const foldedLayouts = new Set()
function placeStructure(rows) {
  const w = 396,
    h = 176,
    step = 198
  const width = Math.min(5, Math.max(1, Math.ceil(Math.sqrt(order.length * 0.65))))
  let top = 22
  boxes = new Map()
  for (const group of hierarchy.groups) {
    const folded = foldedLayouts.has(group)
    const band = button(
      $('cards'),
      undefined,
      () => {
        if (folded) foldedLayouts.delete(group)
        else foldedLayouts.add(group)
        draw()
        fit()
      },
      'layout-band',
    )
    band.setAttribute('aria-expanded', String(!folded))
    Object.assign(band.style, { left: '28px', top: top + 'px', width: width * 460 - 32 + 'px' })
    add(band, 'strong', (folded ? '▸ ' : '▾ ') + group.title)
    add(
      band,
      'span',
      group.nodes.length + '개 페이지' + (group.layouts.size ? ' · 레이아웃 ' + group.layouts.size : ''),
    )
    if (group.source) add(band, 'small', group.source.file + ' · L' + group.source.line)
    top += 80
    if (folded) continue
    const bottoms = Array(width).fill(top)
    for (const n of group.roots) {
      const col = bottoms.indexOf(Math.min(...bottoms))
      function place(node, depth) {
        const ids = rows.get(node.s.id)
        for (const [i, id] of ids.entries()) {
          const indent = Math.min(depth + (i ? 1 : 0), 3)
          boxes.set(id, { x: 28 + 460 * col + 14 * indent, y: bottoms[col], width: w, height: h })
          bottoms[col] += step
        }
        node.children.forEach((child) => place(child, depth + 1))
      }
      place(n, 0)
    }
    top = Math.max(...bottoms) + 12
  }
  bounds = { x: 0, y: 0, width: width * 460 + 28, height: top }
}

function structureCard(s, id) {
  const n = hierarchy.pages.get(s.id),
    st = get(id)?.screenRef ? get(id) : null
  const card = add($('cards'), 'article', undefined, 'card site-tile')
  cardMap.set(id, card)
  card.dataset.id = id
  const main = button(card, undefined, () => goPage(s, st || undefined), 'site-select')
  const thumb = add(main, 'div', undefined, 'thumbnail')
  thumb.inert = true
  if (st) {
    renderScreen(thumb, s, st)
    const ratio = Math.min(114 / project.width, 150 / project.height)
    thumb.firstChild.style.transform = 'scale(' + ratio + ') translate(-50%, -50%)'
  } else add(thumb, 'span', '구조만')
  const body = add(main, 'div', undefined, 'site-caption')
  const child = st && id !== s.defaultStateRef
  add(
    body,
    'small',
    child
      ? st.overlayRef
        ? '팝업 · ' + titleOf(s)
        : '상태 · ' + titleOf(s)
      : [n.entry ? '진입점' : '', n.menu ? '공통 메뉴' : '', n.layout?.name || '페이지']
          .filter(Boolean)
          .join(' · '),
  )
  add(body, 'b', child ? st.name : titleOf(s))
  add(body, 'code', n.path)
  add(
    body,
    'span',
    [label(s, st), n.children.length ? '하위 경로 ' + n.children.length : ''].filter(Boolean).join(' · '),
  )
  main.title = [titleOf(s), subtitle(s), n.layout?.name, st?.name].filter(Boolean).join(' · ')
  const row = add(card, 'div', undefined, 'site-links')
  if (!child && s.states.length > 1) {
    const open = expanded.has(s.id)
    const btn = button(row, open ? '상태 접기' : '상태 ' + (s.states.length - 1), () => {
      if (expanded.has(s.id)) {
        expanded.delete(s.id)
        if (page === s && current?.id !== s.defaultStateRef) {
          current = get(s.defaultStateRef)
          clearJourney()
        }
      } else expanded.add(s.id)
      draw()
    })
    btn.setAttribute('aria-expanded', String(open))
  }
  button(row, '흐름 보기 →', () => {
    page = s
    current = st || undefined
    clearJourney()
    $('linked').click()
  })
  return card
}

// quality의 페이지 단위 판정과 실제 표시 가능 항목을 분리한다. QA·런타임은 저장 근거 없이 승격하지 않는다.
const issueLabels = new Map([
  ['route-only', '경로만 확인 · 조건별 도착 상태 없음'],
  ['unknown', '미확인 전환 · 결과 재현 불가'],
  ['unbound', '요소에 동작 미연결'],
  ['unbound-row', '반복 항목별 목적지 불명확'],
  ['no-outcome', '동작 결과 미기록'],
  ['empty', '화면 본문 미확인'],
  ['no-screen', '경로에 페이지 미연결'],
  ['ambiguous-screen', '같은 경로에 여러 화면'],
])
function issueCategory(issue) {
  return issueLabels.get(issue.split(' ')[0]) || '구성·리소스 제약 또는 개별 사유'
}
const simulated = new Set()
function showCoverage() {
  const metrics = add(facts, 'dl')
  metrics.id = 'metrics'
  const row = (k, v) => {
    add(metrics, 'dt', k)
    add(metrics, 'dd', v)
  }
  const count = (list, fn) => list.filter(fn).length
  const routes = data.routes.filter((r) => !r.redirect)
  const pages = data.screens
  const ts = data.transitions
  row('등록 경로', data.routes.length + ' · 리다이렉트 ' + (data.routes.length - routes.length))
  row(
    '페이지 연결',
    count(routes, (r) => pages.some((s) => s.routeRef === r.id)) + ' / ' + routes.length + '개 경로',
  )
  row('HTML 구성', count(pages, (s) => get(s.defaultStateRef)?.rootRef) + ' / ' + pages.length + '개 페이지')
  row('부분 재구성', count(pages, (s) => s.status === 'partial') + '개 페이지')
  row(
    '컴포넌트',
    data.components.length +
      '개 · 자식 참조 ' +
      data.components.reduce((sum, c) => sum + (c.children?.length || 0), 0),
  )
  const resources = data.design?.resources
  row(
    '리소스 수집',
    resources ? count(resources, (r) => r.status === 'loaded') + ' / ' + resources.length : '기록 없음',
  )
  row(
    '원본 스타일',
    count(data.elements, (e) => Object.keys(e.computed?.style || {}).length) + '개 요소에 저장',
  )
  row(
    '사용자 흐름',
    '소스 ' +
      count(ts, (t) => t.status === 'source') +
      ' · 추론 ' +
      count(ts, (t) => t.status === 'inferred') +
      ' · 미확인 ' +
      count(ts, (t) => t.status === 'unknown'),
  )
  row(
    '조건부 상태',
    count(data.states, (s) => s.condition) + '개 · 오버레이 ' + count(data.states, (s) => s.overlayRef),
  )
  row(
    '시뮬레이션',
    count(ts, (t) => t.to && t.status !== 'unknown') + '건 가능 · 이번 열람 ' + simulated.size + '건',
  )
  row('경로만 확인', count(ts, (t) => !t.to && t.destinationRouteRef) + '건 · 기본 예시와 구별')
  row('독립 QA', '별도 검증 기록 참조')
  row('원본 런타임', '실행 여부 확인 불가')
  const progress = data.metadata.progress
  if (!progress) return
  add(facts, 'h4', '페이지별 검증 준비')
  add(
    facts,
    'p',
    '구조 검사 충족 ' +
      count(progress, (p) => p.stage === 'visualized') +
      ' / ' +
      progress.length +
      ' · 모든 상태의 구성과 동작 연결을 검사합니다. 하나라도 빠지면 해당 페이지에 확인 사항이 남습니다.',
  )
  const categories = new Map()
  for (const p of progress)
    for (const issue of p.issues) {
      const name = issueCategory(issue)
      if (!categories.has(name)) categories.set(name, [])
      categories.get(name).push([p.routeRef, issue])
    }
  for (const [name, issues] of categories) {
    const block = add(facts, 'details')
    add(block, 'summary', name + ' · ' + issues.length + '건')
    for (const [id, issue] of issues) add(block, 'div', (get(id)?.path || id) + ' · ' + issue, 'code')
  }
}
