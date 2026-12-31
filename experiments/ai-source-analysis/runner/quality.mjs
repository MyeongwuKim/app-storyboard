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

function layoutProgress(board) {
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
