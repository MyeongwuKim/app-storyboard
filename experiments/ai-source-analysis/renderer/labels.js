/**
 * 저장된 보드에서 컴포넌트 이름으로 된 화면의 표시명을 찾는다.
 * 화면 ID별로 결과를 반환하고, 근거가 없으면 원래 이름을 유지한다.
 */
export function screenTitles({
  screens,
  elements = [],
  states = [],
  actions = [],
  transitions = [],
  samples = [],
}) {
  // 저장된 핸들러와 아이콘 접두사는 제목에서만 걷어내고 원본 동작명은 보존한다.
  function clean(text) {
    return text
      .trim()
      .replace(
        /^(?:(?:handle|on|open|show|toggle|navigateTo|close)[A-Z]\w*(?:\(\))?\s+)?[\p{S}\uFE0F\s]*/u,
        '',
      )
      .trim()
  }
  const titles = new Map(screens.map((s) => [s.id, clean(s.name) || s.name]))
  const technical = /^[A-Za-z_$][\w$.]*(?:Page|Screen|View|Route)$/
  const targets = screens.filter((s) => technical.test(s.name))
  if (!targets.length) return titles

  const index = (items) => new Map(items.map((item) => [item.id, item]))
  const nodes = index(elements)
  const events = index(actions)
  const byState = index(states)
  const routes = new Map(targets.map((s) => [s.routeRef, s]))
  const defaults = new Map(targets.map((s) => [s.defaultStateRef, s]))
  const normalize = (text) => clean(text).replace(/\s+/g, ' ')
  const values = new Set()
  for (const sample of samples)
    for (const value of sample.data.flatMap(Object.values))
      if (typeof value === 'string') values.add(normalize(value))

  // 반복 목록의 치환식과 데이터에서 가져온 제목은 화면명이 될 수 없다.
  function label(text) {
    const name = text && normalize(text)
    if (name && /\p{L}/u.test(name) && !/[{}]/.test(name) && !technical.test(name) && !values.has(name))
      return name
  }

  // 첫 영역의 제목만 확인한다. 뒤쪽의 섹션 제목이나 카드 본문까지 탐색하지 않는다.
  function heading(id) {
    const node = nodes.get(id)
    if (!node || node.repeatRef || node.actionRefs?.length) return
    if (node.tag === 'h1' || node.tag === 'h2') return label(node.text)
    if (!['main', 'header', 'div', 'section'].includes(node.tag) || node.text) return
    const first = node.children?.find((key) => !['button', 'i', 'img'].includes(nodes.get(key)?.tag))
    if (first) return heading(first)
  }

  // 같은 경로로 이동하는 저장·삭제 버튼이 있어도 nav 안의 항목만 탭 이름으로 쓴다.
  const navigation = new Set()
  function markNavigation(id) {
    const node = nodes.get(id)
    if (!node || node.repeatRef || navigation.has(id)) return
    navigation.add(id)
    node.children?.forEach(markNavigation)
  }
  for (const node of elements) if (node.tag === 'nav') markNavigation(node.id)

  // 짧은 탭을 수식하는 목적지 이름이 여러 버튼에 일관되게 쓰이면 긴 명칭을 보존한다.
  const captions = new Map()
  const tabs = new Map()
  const confirmed = new Set()
  for (const t of transitions) {
    const action = events.get(t.actionRef)
    const from = [t.from].flat()
    // 상태 이름만으로는 로딩·오류 같은 상태 설명을 화면명과 구분할 수 없다.
    if (/\bsubmit\b/i.test(action?.trigger)) {
      for (const id of from) if (defaults.has(id) && action.label === byState.get(id)?.name) confirmed.add(id)
    }
    const screen = t.to ? defaults.get(t.to) : t.destinationRouteRef && routes.get(t.destinationRouteRef)
    if (!screen || from.every((id) => byState.get(id)?.screenRef === screen.id)) continue
    const state = byState.get(screen.defaultStateRef)
    if (state && state.name === t.change) confirmed.add(state.id)
    const caption = label(nodes.get(action?.elementRef)?.text)?.match(/^(?:View (.+)|(.+) 보기)$/iu)
    if (caption && t.status === 'source') {
      if (!captions.has(screen.id)) captions.set(screen.id, new Map())
      const byName = captions.get(screen.id),
        value = caption[1] || caption[2]
      if (!byName.has(value)) byName.set(value, new Set())
      byName.get(value).add(action.elementRef)
    }
    if (!navigation.has(action?.elementRef)) continue
    const name = label(nodes.get(action.elementRef).text || action.label)
    if (!name) continue
    if (!tabs.has(screen.id)) tabs.set(screen.id, new Set())
    tabs.get(screen.id).add(name)
  }

  for (const screen of targets) {
    const state = byState.get(screen.defaultStateRef)
    const names = tabs.get(screen.id)
    const tab = names?.size === 1 ? [...names][0] : undefined
    const fallback = state && confirmed.has(state.id) ? label(state.name) : undefined
    const matches = [...(captions.get(screen.id) || [])].filter(
      ([name, ids]) => ids.size > 1 && tab && name.endsWith(' ' + tab),
    )
    const full = matches.length === 1 ? matches[0][0] : undefined
    titles.set(screen.id, full || tab || heading(state?.rootRef) || fallback || titles.get(screen.id))
  }
  return titles
}
