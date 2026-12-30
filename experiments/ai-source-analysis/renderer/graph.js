// 경로만 확인된 이동은 대표 카드를 찾는 데만 쓴다. 시뮬레이션 대상은 원본 to를 유지한다.
export function createGraph({ screens, transitions }) {
  const routes = new Map(screens.map((s) => [s.routeRef, s.defaultStateRef || s.id]))
  const out = new Map(),
    incoming = new Map()
  const target = (t) => t.to || routes.get(t.destinationRouteRef)
  function append(map, key, value) {
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(value)
  }
  for (const t of transitions) {
    const dest = target(t)
    for (const from of [t.from].flat()) {
      append(out, from, t)
      if (dest) append(incoming, dest, { from, t })
    }
  }
  const flows = (id) => out.get(id) || []
  const previous = (id) => incoming.get(id) || []
  function near(id, depth) {
    const seen = new Set([id])
    let frontier = [id]
    while (depth-- && frontier.length) {
      const next = new Set()
      for (const key of frontier) {
        for (const t of flows(key)) if (target(t)) next.add(target(t))
        for (const entry of previous(key)) next.add(entry.from)
      }
      frontier = [...next].filter((key) => !seen.has(key))
      for (const key of frontier) seen.add(key)
    }
    return seen
  }
  return { flows, previous, target, near }
}

const gapX = 134,
  gapY = 104

// 연결 보기의 접힌 카드들은 선택 화면을 중심으로 놓는다. 한쪽 끝으로 치우치거나
// 마지막 한 장 때문에 빈 줄이 생기지 않도록 뷰포트 비율에 맞춰 열 수를 정한다.
export function placeAround(ids, width, height, aspect) {
  const w = width + gapX,
    h = height + gapY
  const rows = Math.max(1, Math.round(Math.sqrt((ids.length * w) / (h * aspect))))
  const cols = Math.ceil(ids.length / rows)
  const cx = Math.floor((cols - 1) / 2),
    cy = Math.floor((Math.ceil(ids.length / cols) - 1) / 2)
  const slots = ids
    .map((_, i) => {
      const x = i % cols,
        y = Math.floor(i / cols)
      return { x, y, distance: Math.abs(x - cx) * w + Math.abs(y - cy) * h }
    })
    .sort((a, b) => a.distance - b.distance)
  return new Map(
    ids.map((id, i) => [id, { x: gapX / 2 + slots[i].x * w, y: gapY / 2 + slots[i].y * h, width, height }]),
  )
}

// Dagre 순서를 유지하면서 대표 화면을 줄바꿈한다. 펼친 그룹은 자기 열에만 공간을 차지한다.
export function placeGroups(groups, width, height, columns) {
  const boxes = new Map()
  // 상태가 많은 페이지를 한 줄로 늘어뜨리면 전체 맞춤과 미니맵을 읽을 수 없다.
  // 한 그룹의 자식은 부모 바로 아래에서 줄바꿈하고 다른 그룹과 열을 공유하지 않는다.
  const total = groups.reduce((n, ids) => n + ids.length, 0)
  const lanes = Math.max(columns, Math.ceil(Math.sqrt(total * 2)))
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
