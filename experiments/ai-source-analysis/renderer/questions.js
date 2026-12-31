/** 질문에 등장하는 이름을 찾는다. 긴 이름에 포함된 짧은 이름과 경로 일부는 별도 대상으로 세지 않는다. */
function boardMentions(text, records, aliases = r => [r.name, r.id]) {
  const matches = []
  for (const record of records) {
    for (const value of aliases(record)) {
      if (!value || value === '/') continue
      const name = value.toLowerCase()
      const start = text.indexOf(name)
      if (start < 0) continue
      const end = start + name.length
      if (/[a-z0-9_]/.test(text[start - 1] || '') || /[a-z0-9_/]/.test(text[end] || '')) continue
      matches.push({ start, end, record })
    }
  }
  const distinct = matches.filter(m => !matches.some(n =>
    n.start <= m.start && m.end <= n.end && n.end - n.start > m.end - m.start))
  return [...new Set(distinct.map(m => m.record))]
}

/** 화면별로 선언과 요소를 모으고, 직접 사용하는 의존성에서 명시된 upstreamRefs만 거슬러 올라간다. */
function questionIndex(board) {
  const records = new Map()
  for (const list of Object.values(board)) {
    if (Array.isArray(list)) for (const r of list) records.set(r.id, r)
  }
  const get = id => records.get(id)
  const screens = new Set(board.screens.map(s=>s.componentRef))
  const roots = new Map()
  for (const c of board.components) {
    if (c.rootRef) roots.set(c.rootRef, roots.has(c.rootRef) ? null : c.id)
  }
  const outgoing = new Map()
  const incoming = new Map()
  for (const t of board.transitions) {
    if (t.to) {
      if (!incoming.has(t.to)) incoming.set(t.to, [])
      incoming.get(t.to).push(t)
    }
    for (const id of [t.from].flat()) {
      if (!outgoing.has(id)) outgoing.set(id, [])
      outgoing.get(id).push(t)
    }
  }

  function scope(screen, stateRef, onlyComponent) {
    const states = (stateRef ? [stateRef] : screen.states).map(get).filter(Boolean)
    const components = new Set([screen.componentRef])
    const elements = new Map()
    const deps = new Map()
    const evidence = new Set([screen, get(screen.routeRef), get(screen.layoutRef)])
    for (const state of states) {
      evidence.add(state)
      const ids = new Set([state.rootRef, state.overlayRef, get(screen.layoutRef)?.rootRef])
      for (const id of ids) {
        const e = get(id)
        if (!e) continue
        if (!elements.has(e)) elements.set(e, state)
        if (e.componentRef) components.add(e.componentRef)
        if (roots.get(id)) components.add(roots.get(id))
        const sample = get(e.repeatRef)
        if (sample) {
          deps.set(sample.dependencyRef, [sample])
          evidence.add(sample)
        }
        for (const child of e.children || []) ids.add(child)
        for (const ref of e.actionRefs || []) evidence.add(get(ref))
        evidence.add(e)
      }
      for (const t of outgoing.get(state.id) || []) {
        evidence.add(t)
        evidence.add(get(t.actionRef))
      }
    }
    // 레이아웃에 선언된 다른 라우트의 자식까지 현재 페이지의 의존성으로 포함하지 않는다.
    function branch(id) {
      const ids = new Set([id])
      for (const member of ids) for (const child of get(member)?.children || []) {
        if (!screens.has(child) || components.has(child)) ids.add(child)
      }
      return ids
    }
    // 특정 상태 질의에는 공통 셸에서 확인되는 요소만 쓴다. 변경 영향에는 비활성 자식 선언도 포함한다.
    const starts = stateRef ? [screen.componentRef] : [...components]
    for (const start of starts) for (const id of branch(start)) components.add(id)
    if (onlyComponent) {
      const local = components.has(onlyComponent) ? branch(onlyComponent) : new Set()
      for (const id of components) if (!local.has(id)) components.delete(id)
      deps.clear()
    }
    for (const id of components) evidence.add(get(id))
    for (const d of board.dependencies) {
      const consumer = d.componentRefs.find(id => components.has(id))
      if (consumer) deps.set(d.id, [get(consumer)])
    }
    // 먼저 발견한 경로만 남겨 순환 참조를 끊고, 중간 Hook에 기록된 추론 여부도 답변에 전달한다.
    for (const [id, path] of deps) {
      const d = get(id)
      evidence.add(d)
      for (const upstream of d?.upstreamRefs || []) {
        if (!deps.has(upstream)) deps.set(upstream, [d, ...path])
      }
    }
    return { screen, states, components, elements, deps, evidence }
  }

  function impacted(target) {
    const targets = new Set([target].flat())
    const source = new Set(board.sources.filter(s =>
      targets.has(s.file) || targets.has(s.id) || targets.has(s.symbol)).map(s => s.id))
    const records = [...board.components, ...board.dependencies].filter(r => targets.has(r.id) || targets.has(r.name))
    const hits = []
    for (const screen of board.screens) {
      const { evidence, deps } = scope(screen)
      const matches = records.filter(r => evidence.has(r))
      if (!matches.length && source.size) {
        const match = [...evidence].find(r => r?.sourceRefs?.some(id => source.has(id)))
        if (match) matches.push(match)
      }
      // 여러 API를 함께 변경해도 화면은 한 번만 반환한다.
      if (matches.length) hits.push({ screen, matches, deps, source })
    }
    return hits
  }
  return { get, scope, impacted, outgoing, incoming }
}

/** 컴포넌트·의존성 이름/ID 또는 소스 경로/ID를 참조하는 화면 ID를 보드 순서로 반환한다. */
export function impactOf(board, id) {
  if (!['1.0', '1.1'].includes(board?.schemaVersion) || !id) return []
  return questionIndex(board).impacted(id).map(hit => hit.screen.id)
}

/** 로컬 보드에 기록된 근거만 읽어 질문에 답한다. 결과의 참조는 해당 화면이나 근거를 여는 데 사용한다. */
export function answerBoard(board, context = {}, namesOnly = false) {
  const text = String(context.question || '').trim().toLowerCase()
  const items = []
  let kind = 'unknown'
  const missing = summary => ({ kind, summary, items: [], unresolved: true })
  if (!['1.0', '1.1'].includes(board?.schemaVersion)) return missing('1.0 또는 1.1 형식의 분석 결과가 필요합니다.')
  if (!text) return missing('질문을 입력하세요.')
  const { get, scope, impacted, outgoing, incoming } = questionIndex(board)
  // 로그인 여부를 묻는 표현만으로 같은 이름의 로그인 화면을 선택하지 않는다.
  const naming = text.replace(/(?:로그인|login)\s*(?:여부|분기|상태|전후|branches?|status)/g, '')
  const named = boardMentions(naming, board.screens, s => [s.name, s.id, get(s.routeRef)?.path])
  const state = board.states.find(s => s.id === context.stateRef)
  const current = board.screens.find(s => s.id === (context.screenRef || state?.screenRef))
  const screen = named.length === 1 ? named[0] : current
  const selected = state && state.screenRef === screen?.id ? state : undefined
  const component = boardMentions(text, board.components)[0] || board.components.find(c => c.id === context.componentRef)
  const dependency = boardMentions(text, board.dependencies)[0] || board.dependencies.find(d => d.id === context.dependencyRef)
  const api = d => /api|graphql|\b(?:rest|grpc|rpc|https?)\b|\b(?:get|post|patch|delete|put)\s+\//i.test(d.kind + ' ' + d.name)
  const join = parts => parts.filter(Boolean).join(' · ')
  const login = /로그\s*인|비회원|비로그인|로그아웃|인증|세션|auth|log(?:ged)?[ -]?(?:in|out)|sign(?:ed)?[ -]?in|guest|session|token/i
  const questionAPI = /api|graphql|엔드포인트|endpoint|서버|network|http/i.test(text)
  const sources = new Set(board.sources.map(s => s.id))
  function add(label, refs, records, unknown = false) {
    const sourceRefs = [...new Set(records.flatMap(r => r?.sourceRefs || []).filter(id => sources.has(id)))]
    const status = unknown || !sourceRefs.length || records.some(r => r?.status === 'unknown') ? 'unknown'
      : records.some(r => r?.status === 'inferred') ? 'inferred' : 'source'
    items.push({ label: label.slice(0, 600), ...refs, sourceRefs: sourceRefs.slice(0, 24), status })
  }

  let title
  if (/공통|공유하는|같이 쓰|\bshared\b|\bcommon\b/.test(text)) {
    kind = 'common'
    title = '공통 컴포넌트'
    const pair = [...new Set([...named, current].filter(Boolean))].slice(0, 2)
    if (pair.length !== 2) return missing('비교할 두 화면의 이름이나 경로를 지정하세요.')
    const [first, second] = pair.map(s => scope(s).components)
    for (const id of first) {
      if (second.has(id)) add(join([get(id).name, ...pair.map(s => s.name)]),
        { componentRef: id, screenRef: pair[0].id }, [get(id), ...pair])
    }
  } else if (/영향|어떤 화면에서 사용|어디서 쓰|사용처|impact|affect|where.*used|which screens.*use|변경하면|바꾸면/.test(text)) {
    kind = 'impact'
    title = '영향 가능 화면'
    const file = boardMentions(text, board.sources, s => [s.file])[0]
    const symbol = boardMentions(text, board.sources, s => [s.symbol])[0]
    const target = file?.file || boardMentions(text, [...board.components, ...board.dependencies])[0]?.id || symbol?.symbol ||
      (questionAPI ? dependency?.id : component?.id || dependency?.id)
    const targets = target ? [target] : questionAPI && screen
      ? [...scope(screen).deps.keys()].filter(id => api(get(id))) : []
    if (!targets.length) return missing('컴포넌트나 의존성 이름, 소스 경로를 지정하세요.')
    for (const { screen: s, matches, deps, source } of impacted(targets)) {
      const [match] = matches
      const refs = { screenRef: s.id }
      if (board.components.includes(match)) refs.componentRef = match.id
      if (board.dependencies.includes(match)) refs.dependencyRef = match.id
      const evidence = source.size ? [{ sourceRefs: match.sourceRefs.filter(ref => source.has(ref)) }] : []
      const path = [...new Set(matches.flatMap(r => deps.get(r.id) || []))]
      add(join([s.name, get(s.routeRef)?.path, file?.file || symbol?.symbol, ...matches.map(r => r.name), ...path.map(r => r.name)]),
        refs, [...evidence, ...matches, ...path, s])
    }
  } else if (/props?|프롭|전달값|전달.*값/.test(text)) {
    kind = 'props'
    title = 'Props'
    if (!component) return missing('컴포넌트 이름을 지정하거나 선택하세요.')
    const refs = { componentRef: component.id }
    const declarations = component.props?.join(', ')
    add(component.name + ' 선언 · ' + (declarations || '기록 없음'), refs, [component], !declarations)
    for (const s of screen ? [screen] : board.screens) {
      for (const [e, owner] of scope(s, selected?.id).elements) {
        if (e.componentRef !== component.id || !e.props) continue
        const values = namesOnly ? ['전달 항목', Object.keys(e.props).join(', ')] : ['전달값', JSON.stringify(e.props), e.condition]
        add(join([s.name, owner.name, ...values]),
          { ...refs, screenRef: s.id, stateRef: owner.id }, [e])
      }
    }
    if (items.length === 1) add('렌더링 값 · 기록 없음', refs, [component], true)
    const local = screen && scope(screen,selected?.id)
    for (const d of board.dependencies) {
      if (!/props?/i.test(d.kind) || !d.componentRefs.includes(component.id)) continue
      if (local && !d.componentRefs.every(id=>local.components.has(id))) continue
      add(join(['전달 근거',d.name,d.fields.join(', ')]),
        {...refs,screenRef:screen?.id,dependencyRef:d.id},[d,component])
    }
  } else if (questionAPI) {
    kind = 'api'
    title = '연결된 API'
    if (!screen) return missing('API를 확인할 화면을 지정하세요.')
    for (const [id, path] of scope(screen, selected?.id, component?.id).deps) {
      const d = get(id)
      if (api(d)) add(join([d.name, d.kind, ...path.map(r => r.name), d.reason]),
        { screenRef: screen.id, dependencyRef: id }, [d, ...path])
    }
  } else {
    const popup = /팝업|모달|오버레이|시트|popup|dialog|modal|overlay|sheet/.test(text)
    const actions = /동작|액션|버튼|이동|클릭|누르|눌러|누를|전환|어디|action|button|click|navigate|destination|tap|where|next/.test(text)
    kind = popup ? 'popup' : login.test(text) ? 'login' : actions ? 'actions'
      : /조건|상태|분기|condition|state|branch/.test(text) ? 'conditions' : 'unknown'
    if (kind === 'unknown') return missing('API, 팝업, 상태 조건, 동작, Props, 로그인 분기, 변경 영향 또는 공통 컴포넌트를 질문하세요.')
    title = { popup: '팝업과 표시 조건', login: '로그인 분기', actions: '동작과 목적지', conditions: '표시 조건' }[kind]
    const screens = screen ? [screen] : kind === 'login' ? board.screens : []
    if (!screens.length) return missing('확인할 화면이나 상태를 지정하세요.')
    for (const s of screens) {
      const route = get(s.routeRef)
      if (kind === 'login' && login.test(join([route?.condition, route?.redirect])))
        add(join([s.name, route.path, route.condition, route.redirect]), { screenRef: s.id }, [route])
      const candidates = s.states.map(get)
      const mentioned = boardMentions(text, candidates)
      const states = kind === 'actions' ? mentioned.length ? mentioned : selected ? [selected] : candidates : candidates
      for (const st of states) {
        const refs = { screenRef: s.id, stateRef: st.id }
        if (popup) {
          if (!st.overlayRef) continue
          const entries = (incoming.get(st.id) || []).filter(t =>
            [t.from].flat().some(id => get(id)?.overlayRef !== st.overlayRef))
          const conditions = entries.map(t => {
            const a = get(t.actionRef)
            return join([a.label, a.condition, t.condition])
          })
          add(join([s.name, st.name, st.condition || (!entries.length && '조건 기록 없음'), ...new Set(conditions)]), refs,
            [st, get(st.overlayRef), ...entries, ...entries.map(t => get(t.actionRef))],
            !st.condition && !entries.length)
          continue
        }
        if (kind === 'conditions' || (kind === 'login' && login.test(st.condition || ''))) {
          add(join([s.name, st.name, st.condition || '조건 기록 없음']), refs, [st, get(st.overlayRef)], !st.condition)
        }
        if (kind === 'conditions') continue
        const transitions = outgoing.get(st.id) || []
        const labels = boardMentions(text, transitions.map(t => get(t.actionRef)), a => [a.label, a.id])
        for (const t of transitions) {
          const a = get(t.actionRef)
          const to = get(t.to)
          const dest = get(t.destinationRouteRef)
          if (kind === 'actions' && (labels.length ? !labels.includes(a) : context.actionRef && a.id !== context.actionRef)) continue
          if (kind === 'login' && !login.test(join([a.condition, t.condition, t.change, to?.condition, dest?.condition]))) continue
          const target = join([get(to?.screenRef)?.name, to?.name, dest?.path])
          add(join([st.name, a.label, a.condition, t.condition, t.change, '→ ' + (target || '목적지 미확인'), t.reason]),
            { ...refs, actionRef: a.id, transitionRef: t.id }, [t, a, to, dest], !target)
        }
      }
    }
  }
  if (!items.length) return missing(title + '에 대한 근거가 보드에 없습니다.')
  const limit = 40
  return {
    kind, summary: title + ' ' + items.length + '건' + (items.length > limit ? ' · 앞 ' + limit + '건 표시' : ''),
    items: items.slice(0, limit), unresolved: items.some(item => item.status === 'unknown'),
  }
}
