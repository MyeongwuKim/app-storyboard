// 경로만 확인된 이동은 대표 카드를 찾는 데만 쓴다. 시뮬레이션 대상은 원본 to를 유지한다.
export function createGraph({
  screens,
  transitions,
  states = [],
  actions = [],
  elements = [],
  layouts = [],
}) {
  // 같은 등록 경로에 여러 페이지가 연결된 경우 기록 순서로 목적지를 정하지 않는다.
  const routes = new Map()
  for (const s of screens)
    routes.set(s.routeRef, routes.has(s.routeRef) ? undefined : s.defaultStateRef || s.id)
  const out = new Map(),
    incoming = new Map()
  const target = (t) => t.to || routes.get(t.destinationRouteRef)
  function append(map, key, value) {
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(value)
  }
  const index = (list) => new Map(list.map((item) => [item.id, item]))
  const state = index(states),
    action = index(actions),
    element = index(elements)
  const owners = new Map()
  for (const s of screens) for (const id of [s.defaultStateRef, ...(s.states || [])]) owners.set(id, s.id)
  const pageOf = (id) => state.get(id)?.screenRef ?? owners.get(id) ?? id
  const nav = new Set(),
    layout = new Set(),
    shared = new Map()
  function collect(set, id) {
    if (set.has(id)) return
    set.add(id)
    for (const child of element.get(id)?.children || []) collect(set, child)
  }
  for (const e of elements)
    if (e.tag === 'nav' || ['navigation', 'tablist'].includes(e.attrs?.role)) collect(nav, e.id)
  for (const l of layouts) collect(layout, l.rootRef)

  // 공통 메뉴를 페이지별로 복제한 결과에서는 같은 코드 위치·항목·도착 페이지를 함께 확인한다.
  function sharedKey(a) {
    const e = element.get(a?.elementRef)
    if (!a) return
    if (nav.has(a.elementRef) && e?.sourceRefs?.length)
      return JSON.stringify([e.sourceRefs, e.text || a.label])
    if (nav.has(a.elementRef) || layout.has(a.elementRef) || a.kind === 'navigation') return a.id
  }
  const keys = new Map(actions.map((a) => [a.id, sharedKey(a)]))
  // 같은 레이아웃 안에서 여러 페이지가 같은 목적지로 쓰는 동작만 공통 이동으로 본다.
  function kind(t, from) {
    const to = target(t),
      a = action.get(t.actionRef)
    if (t.status === 'unknown') return 'other'
    const here = state.get(from),
      there = state.get(to)
    const back = [a?.kind, a?.label, a?.handler, t.change].some(
      (v) =>
        v &&
        /^(?:뒤로(?:\s*가기)?|닫기|돌아가기|back|close|history\.back\(\)|navigate\(\s*-1\s*\))$|^(?:goBack|dismiss|navigate\s+backPath)\b|^←\s*뒤로/i.test(
          v.trim(),
        ),
    )
    if (back) return 'back'
    if (!to) return 'other'
    const same = pageOf(from) === pageOf(to)
    // 문서 내부 링크로 스크롤할 때 함께 나타난 플로팅 컨트롤은 팝업 열기가 아니다.
    if (
      same &&
      ['anchor', 'fragment'].includes(a?.kind) &&
      /^#[^/]/.test(element.get(a.elementRef)?.props?.href || '')
    )
      return 'state'
    if (same && here?.overlayRef && there && !there.overlayRef) return 'back'
    if (same && there?.overlayRef && here?.overlayRef !== there.overlayRef) return 'popup'
    if (
      a &&
      ((nav.has(a.elementRef) && layout.has(a.elementRef)) ||
        element.get(a.elementRef)?.attrs?.role === 'tab' ||
        shared.get(keys.get(a.id))?.get(pageOf(to))?.size > 1)
    )
      return 'nav'
    if (!same) return 'page'
    return from !== to ? 'state' : 'other'
  }
  for (const t of transitions) {
    const dest = target(t)
    for (const from of [t.from].flat()) {
      const a = action.get(t.actionRef)
      const group = keys.get(a?.id)
      if (dest && group) {
        if (!shared.has(group)) shared.set(group, new Map())
        const byDest = shared.get(group),
          key = pageOf(dest)
        if (!byDest.has(key)) byDest.set(key, new Set())
        byDest.get(key).add(pageOf(from))
      }
      append(out, from, t)
      if (dest) append(incoming, dest, { from, t })
    }
  }
  const flows = (id) => out.get(id) || []
  const previous = (id) => incoming.get(id) || []
  // 필터를 적용한 상태 단위의 양방향 탐색. 순환·복귀가 같은 깊이의 본 이동 방향을 뒤집지 않는다.
  function levels(id, depth, allowed) {
    const positions = new Map([[id, 0]])
    let frontier = [id]
    while (depth-- > 0 && frontier.length) {
      const next = new Map()
      function visit(key, from, t, outward) {
        const other = outward ? target(t) : from
        if (!other || positions.has(other)) return
        const type = kind(t, from)
        if (allowed && !allowed.has(type)) return
        const weight =
          { page: 0, popup: 0, state: 0, back: 2, nav: 3, other: 4 }[type] * 2 + (outward ? 0 : 1)
        if (next.has(other) && next.get(other).weight <= weight) return
        const dir = (outward ? 1 : -1) * (type === 'back' ? -1 : 1)
        const base = positions.get(key)
        const level =
          pageOf(id) === pageOf(other)
            ? 0
            : pageOf(key) === pageOf(other)
              ? base
              : base + (Math.sign(base) || dir)
        next.set(other, { level, weight })
      }
      for (const key of frontier) {
        for (const t of flows(key)) visit(key, key, t, true)
        for (const { from, t } of previous(key)) visit(key, from, t, false)
      }
      frontier = [...next.keys()]
      for (const [key, { level }] of next) positions.set(key, level)
    }
    return positions
  }
  const near = (...args) => new Set(levels(...args).keys())
  return { flows, previous, target, kind, levels, near }
}

const gapX = 134,
  gapY = 104

// 이전·선택·다음 열을 따로 묶고, 같은 열의 분기는 카드 높이에 맞춰 줄바꿈한다.
// 모든 열은 같은 격자를 써서 카드 사이의 통로가 다른 열에서도 이어진다.
export function placeLayers(layers, width, height, wide = false) {
  const columns = []
  for (const [level, groups] of [...layers].sort(([a], [b]) => a - b)) {
    const n = groups.reduce((sum, g) => sum + g.length, 0)
    // 여러 출발 화면이 한 곳으로 모일 때는 세로 통로를 나눠 써서 한 줄에 몰리지 않게 한다.
    const lanes = Math.min(groups.length, Math.ceil(Math.sqrt(n / (wide || level < 0 ? 1 : 2))))
    // 첫 줄은 먼 목적지부터 놓아 위쪽 통로로 향하는 선이 가까운 버튼 선과 덜 겹치게 한다.
    const row =
      wide && level > 0 && groups.length > lanes && groups.every((g) => g.length === 1)
        ? [...groups.slice(0, lanes).reverse(), ...groups.slice(lanes)]
        : groups
    const packed = placeGroups(row, width, height, lanes, true)
    columns.push({
      packed,
      w: Math.max(...[...packed.values()].map((b) => b.x)) + width + gapX / 2,
      h: Math.max(...[...packed.values()].map((b) => b.y)) + height + gapY / 2,
    })
  }
  const boxes = new Map(),
    max = Math.max(...columns.map((c) => c.h))
  let x = 0
  for (const column of columns) {
    const y = Math.floor((max - column.h) / 2 / (height + gapY)) * (height + gapY)
    for (const [id, b] of column.packed) boxes.set(id, { ...b, x: x + b.x, y: y + b.y })
    x += column.w
  }
  return boxes
}

// Dagre 순서를 유지하면서 대표 화면을 줄바꿈한다. 펼친 그룹은 자기 열에만 공간을 차지한다.
export function placeGroups(groups, width, height, columns, fixed = false) {
  const boxes = new Map()
  // 상태가 많은 페이지를 한 줄로 늘어뜨리면 전체 맞춤과 미니맵을 읽을 수 없다.
  // 한 그룹의 자식은 부모 바로 아래에서 줄바꿈하고 다른 그룹과 열을 공유하지 않는다.
  const total = groups.reduce((n, ids) => n + ids.length, 0)
  const lanes = fixed
    ? Math.max(columns, ...groups.map((g) => Math.ceil(Math.sqrt((g.length - 1) / 2))))
    : Math.max(columns, Math.ceil(Math.sqrt(total * 2)))
  const rows = Array(lanes).fill(0)
  for (const group of groups) {
    const span = Math.max(1, Math.ceil(Math.sqrt((group.length - 1) / 2)))
    let col = 0,
      top = Infinity
    for (let i = 0; i <= lanes - span; i++) {
      const row = Math.max(...rows.slice(i, i + span))
      if (row < top) {
        top = row
        col = i
      }
    }
    group.forEach((key, i) => {
      const dx = i ? (i - 1) % span : 0
      const dy = i ? 1 + Math.floor((i - 1) / span) : 0
      boxes.set(key, {
        x: gapX / 2 + (col + dx) * (width + gapX),
        y: gapY / 2 + (top + dy) * (height + gapY),
        width,
        height,
      })
    })
    rows.fill(top + 1 + Math.ceil((group.length - 1) / span), col, col + span)
  }
  return boxes
}

// 직선 통로에는 카드가 없다. 이웃한 열은 세로 통로 하나, 먼 열은 위·아래 가로 통로 중
// 기존 선과 덜 겹치는 쪽을 쓴다. 좌표는 확대율과 무관한 보드 단위다.
export function connector(a, b, startY, endY, used) {
  const side = Math.sign(b.x - a.x) || 1
  const sy = a.y + startY,
    ty = b.y + endY
  const direct = Math.abs(b.x - a.x) <= a.width + gapX
  let best,
    score = Infinity
  function tryLine(points) {
    let cost = 0
    const parts = []
    for (let i = 1; i < points.length; i++) {
      const [x, y] = points[i - 1],
        [u, v] = points[i]
      const part = { x: Math.min(x, u), y: Math.min(y, v), right: Math.max(x, u), bottom: Math.max(y, v) }
      cost += Math.abs(x - u) + Math.abs(y - v)
      for (const line of used) {
        const dx = Math.min(line.right, part.right) - Math.max(line.x, part.x)
        const dy = Math.min(line.bottom, part.bottom) - Math.max(line.y, part.y)
        if (dx >= 0 && dy >= 0) cost += dx + dy > 0 ? 160 + dx + dy : 100
      }
      parts.push(part)
    }
    if (cost < score) {
      score = cost
      best = { points, parts }
    }
  }
  for (const sign of a.x === b.x ? [1, -1] : [side]) {
    const x = sign > 0 ? a.x + a.width + 5 : a.x - 5
    const u = a.x === b.x ? x : sign > 0 ? b.x - 9 : b.x + b.width + 9
    const from = [x, sy],
      to = [u, ty]
    for (const offset of [0, -16, 16, -32, 32]) {
      const rail = x + sign * (gapX / 2 - 5 + offset)
      if (direct) {
        tryLine([from, [rail, sy], [rail, ty], to])
      } else {
        const last = u - sign * (gapX / 2 - 9 + offset)
        const above = Math.max(a.y, b.y) - gapY / 2
        const below = Math.min(a.y, b.y) + a.height + gapY / 2
        for (const y of new Set([above, below])) {
          const lane = y + offset * 0.65
          tryLine([from, [rail, sy], [rail, lane], [last, lane], [last, ty], to])
        }
      }
    }
  }
  // 교차 비용 계산은 가까운 순서의 최근 구간만 참조한다. 모든 장애물은 격자로 계속 회피한다.
  used.push(...best.parts)
  if (used.length > 240) used.splice(0, used.length - 240)
  return best.points
}

// 모서리 반경은 통로 폭보다 작게 제한해 짧은 직선이나 나란한 포트에서 역주행하지 않게 한다.
export function rounded(points) {
  const towards = ([x, y], [u, v], d) => [x + Math.sign(u - x) * d, y + Math.sign(v - y) * d]
  let path = 'M' + points[0]
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1],
      corner = points[i],
      next = points[i + 1]
    const distance = (p) => Math.hypot(p[0] - corner[0], p[1] - corner[1])
    const radius = Math.min(14, distance(prev) / 2, distance(next) / 2)
    path += ' L' + towards(corner, prev, radius) + ' Q' + corner + ' ' + towards(corner, next, radius)
  }
  return path + ' L' + points.at(-1)
}
