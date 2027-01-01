// 구조적인 누락만 판정한다. 원본과의 일치 여부는 별도 QA가 확인한다.
export function progress(board) {
  const result = layoutProgress(board)
  // 기본 판정을 유지하고 지원 기기에서만 발생하는 누락을 같은 경로에 합친다.
  for (const key of board.project?.devices?.supported || []) {
    if (!board.elements.some(e => e.variants?.[key])) continue
    const elements = board.elements.map(e => ({ ...e, ...e.variants?.[key] }))
    layoutProgress({ ...board, elements }).forEach((row, i) => {
      if (row.stage !== 'blocked') return
      const page = result[i]
      page.stage = 'blocked'
      const existing = new Set(page.issues)
      for (const issue of row.issues)
        if (!existing.has(issue)) page.issues.push(key + ' · ' + issue)
    })
  }
  return result
}

function layoutProgress(board, onControl) {
  const ids = new Map(
    Object.values(board)
      .filter(Array.isArray)
      .flat()
      .map((row) => [row.id, row]),
  )
  const edges = new Map()
  for (const t of board.transitions)
    for (const from of [t.from].flat()) {
      const key = from + '/' + t.actionRef
      if (!edges.has(key)) edges.set(key, [])
      edges.get(key).push(t)
    }
  return board.routes
    .filter((r) => !r.redirect)
    .map((r) => {
      const pages = board.screens.filter((s) => s.routeRef === r.id)
      const page = pages[0]
      const result = { routeRef: r.id }
      if (!page) return { ...result, stage: 'pending', issues: ['no-screen'] }
      result.screenRef = page.id
      if (!page.states.length)
        return { ...result, stage: page.status === 'unknown' ? 'blocked' : 'source', issues: [page.reason] }
      const issues = new Set()
      if (pages.length !== 1) issues.add('ambiguous-screen')
      const mark = (x) => {
        if (['unknown', 'partial', 'structure'].includes(x.status)) issues.add(x.id + ' ' + x.reason)
      }
      mark(page)
      for (const id of page.states) {
        const state = ids.get(id)
        mark(state)
        const seen = new Set()
        let content = false
        function walk(key, interactive = true, body = true, repeats = []) {
          const el = ids.get(key)
          if(el.computed?.issue) issues.add(el.id+' '+el.computed.issue)
          if (el.tag === 'slot') return
          const scope = [key, interactive, body, ...repeats].join('/')
          if (seen.has(scope)) return
          seen.add(scope)
          if (
            body &&
            ((el.text?.trim() && el.text.trim() !== r.path) ||
              el.assetRef ||
              ['input', 'select', 'textarea'].includes(el.tag))
          )
            content = true
          if (el.repeatRef) repeats = [...repeats, el.repeatRef]
          if (interactive) {
            if (['button', 'input', 'select', 'textarea'].includes(el.tag) && !el.actionRefs?.length)
              issues.add('unbound ' + key)
            for (const action of el.actionRefs || []) {
              onControl?.(id, action, el)
              const links = edges.get(id + '/' + action) || []
              if (!links.length) issues.add('no-outcome ' + id + '/' + action)
              for (const t of links) {
                if (t.status === 'unknown') issues.add('unknown ' + t.id)
                if (!t.to && t.destinationRouteRef) issues.add('route-only ' + t.id)
              }
              for (const sample of repeats)
                if (
                  links.some(
                    (t) =>
                      t.binding?.sampleRef === sample ||
                      t.params ||
                      t.query ||
                      t.destinationRouteRef ||
                      (t.to && t.to !== id),
                  )
                ) {
                  const data = ids.get(sample).data
                  if (
                    data.length > 1 &&
                    (links.some((t) => t.binding?.sampleRef !== sample) ||
                      data.some(
                        (row) =>
                          !links.some(
                            (t) =>
                              t.binding?.sampleRef === sample &&
                              String(row[t.binding.key]) === t.binding.value,
                          ),
                      ))
                  )
                    issues.add('unbound-row ' + id + '/' + action)
                }
            }
          }
          for (const child of el.children || []) walk(child, interactive, body, repeats)
        }
        walk(state.rootRef, !state.overlayRef)
        if (page.layoutRef) walk(ids.get(page.layoutRef).rootRef, !state.overlayRef, false)
        if (state.overlayRef) walk(state.overlayRef)
        if (!content) issues.add('empty ' + id)
      }
      return { ...result, stage: issues.size ? 'blocked' : 'visualized', issues: [...issues] }
    })
}

// 유효한 전환은 check.mjs에서 실제 화면의 트리거까지 검사된다.
export function orphans(board) {
  const linked = new Set(board.transitions.map((t) => t.actionRef))
  return board.actions.filter((a) => !linked.has(a.id)).map((a) => a.id)
}

// 모델의 마지막 단위 검사에서만 사용한다. 외부 진입이나 가드의 실제 충족 여부는 단정하지 않는다.
export function reviewContinuity(board, map) {
  const notes = new Map()
  function report(kind, detail) {
    if (!notes.has(kind)) notes.set(kind, new Set())
    notes.get(kind).add(detail)
  }
  const reached = new Set()
  const devices = board.project?.devices?.supported || [null]
  const prefixes = new Map()
  for (const device of devices) {
    const view = device ? { ...board, elements: board.elements.map(e => ({ ...e, ...e.variants?.[device] })) } : board
    inspectDevice(view, map, device, report, reached, prefixes)
  }
  for (const state of board.states) if (!reached.has(state.id)) report('unreachable', state.id)
  for (const journey of map?.journeys || []) {
    const length = prefixes.get(journey) || 0
    if (length < journey.transitionRefs.length) report('blocked-step', journey.transitionRefs[length])
  }
  // 한 상태의 반복 버튼이 진단을 독점하지 않도록 유형마다 서로 다른 상태를 먼저 보여 준다.
  const counts = {}, examples = []
  for (const [kind, details] of notes) {
    counts[kind] = details.size
    const first = new Map()
    for (const detail of details) {
      const state = detail.split('/')[0]
      if (!first.has(state)) first.set(state, detail)
      if (first.size === 6) break
    }
    for (const detail of first.values()) examples.push(kind + ' ' + detail)
  }
  return { counts, examples }
}

// 모바일에서 시작한 경로가 데스크톱 전용 화면으로 이어지는 등 기기를 합칠 때 생기는 거짓 연결을 막는다.
function inspectDevice(board, map, device, report, reachedAnywhere, prefixes) {
  const allowed = new Set(board.states.filter(s => !device || !s.availableOn || s.availableOn.includes(device)).map(s => s.id))
  const active = new Set()
  const pages = layoutProgress(board, (state, action, el) => {
    if (allowed.has(state) && !el.disabled && !el.visual?.disabled) active.add(state + '/' + action)
  })
  const ordered = values => Object.keys(values || {}).sort().map(key => [key, values[key]])
  const following = new Map()
  const choices = new Map()
  const viable = new Set()
  const triggers = new Set()
  const starts = new Set(board.screens.map(p => p.defaultStateRef).filter(id => allowed.has(id)))
  for (const t of board.transitions) {
    if (t.status === 'unknown') continue
    const target = JSON.stringify([t.to, t.destinationRouteRef, ordered(t.params), ordered(t.query)])
    for (const from of [t.from].flat()) {
      if (!allowed.has(from)) continue
      const control = from + '/' + t.actionRef
      if (!active.has(control) || (t.to && !allowed.has(t.to))) {
        report('inactive', control + (device ? '/' + device : ''))
        continue
      }
      viable.add(from + '/' + t.id)
      const key = JSON.stringify([control, t.binding?.sampleRef, t.binding?.key, t.binding?.value, t.condition])
      const previous = choices.get(key)
      if (previous) report(previous.target === target ? 'duplicate' : 'conflict', previous.id + '/' + t.id)
      else choices.set(key, { id: t.id, target })
      if (!t.to) continue
      if (!following.has(from)) following.set(from, new Set())
      following.get(from).add(t.to)
      triggers.add(t.to)
    }
  }
  const steps = new Map(board.transitions.map(t => [t.id, t]))
  const nextStates = new Set()
  for (const journey of map?.journeys || []) {
    let last, length = 0
    for (const id of journey.transitionRefs) {
      const step = steps.get(id)
      if (!step || ![step.from].flat().some(s => (!last || s === last) && viable.has(s + '/' + id)))
        break
      length++
      last = step?.to
      if (last) nextStates.add(last)
    }
    prefixes.set(journey, Math.max(prefixes.get(journey) || 0, length))
  }
  // 기준은 모든 페이지의 기본 상태다. 독립적으로 주입되는 오류/권한 상태는 별도 검토 대상이다.
  const reached = new Set(starts)
  for (const state of reached) for (const to of following.get(state) || []) reached.add(to)
  for (const id of reached) reachedAnywhere.add(id)

  // 초기 선택 뒤 같은 상태나 초기화로만 돌아가는 경로는 정상 종료일 수도 있으므로 후보로만 제공한다.
  for (const id of triggers) {
    if (!starts.has(id) && ![...(following.get(id) || [])].some(to => to !== id && !starts.has(to)))
      report('review-end', id)
  }
  const gaps = []
  for (const page of pages) for (const issue of page.issues) {
    const match = /^(?:\w+ · )?(no-outcome|unbound-row|unbound) (\S+)$/.exec(issue)
    if (!match) continue
    const [, kind, detail] = match
    const state = detail.split('/')[0]
    if (kind !== 'unbound' && !allowed.has(state)) continue
    if (kind === 'no-outcome' && !active.has(detail)) continue
    gaps.push({ kind, detail, priority: nextStates.has(state) ? 0 : triggers.has(state) ? 1 : 2 })
  }
  for (const gap of gaps.sort((a, b) => a.priority - b.priority)) report(gap.kind, gap.detail)
}
