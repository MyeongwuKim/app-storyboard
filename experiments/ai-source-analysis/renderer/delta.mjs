import { isDeepStrictEqual as equal } from 'node:util'

// 앞에서 대응시킨 ID를 뒤쪽 그룹의 대체 키와 참조 비교에 사용한다.
const categories = {
  components: 'component', layouts: 'component', routes: 'route', screens: 'screen', states: 'state',
  dependencies: 'data', samples: 'sample', styles: 'design', assets: 'design', elements: 'element',
  actions: 'action', transitions: 'transition', resources: 'design',
}

/** 한 레코드를 쓰는 화면과 실제 강조할 요소를 중복 없이 모은다. */
function link(map, id, value) {
  if (!id || !value) return
  if (!map.has(id)) map.set(id, new Set())
  map.get(id).add(value)
}

/** 화면의 선언 트리와 상태별 렌더 트리를 따라간다. 공통 레이아웃의 다른 라우트까지 확장하지 않는다. */
function index(board) {
  const records = new Map(), pages = new Map(), elements = new Map()
  const deps = new Map(), outgoing = new Map(), roots = new Map(), faces = new Map()
  for (const group of Object.keys(categories))
    for (const r of board[group] || []) records.set(r.id, r)
  for (const c of board.components) link(roots, c.rootRef, c.id)
  for (const { assetRef, ...face } of board.design?.fonts || []) link(faces, assetRef, face)
  for (const d of board.dependencies) for (const c of d.componentRefs) link(deps, c, d.id)
  for (const t of board.transitions) for (const state of [t.from].flat()) link(outgoing, state, t.id)
  for (const page of board.screens) {
    const use = (id, el) => {
      link(pages, id, page.id)
      link(elements, id, el)
    }
    const components = new Set([page.componentRef]), nodes = new Set(), data = new Set()
    use(page.id)
    use(page.routeRef)
    use(page.layoutRef)
    if (page.layoutRef) nodes.add(records.get(page.layoutRef).rootRef)
    for (const state of page.states) {
      const s = records.get(state)
      nodes.add(s.rootRef)
      if (s.overlayRef) nodes.add(s.overlayRef)
      use(state, s.overlayRef || s.rootRef)
      for (const id of outgoing.get(state) || []) use(id, records.get(records.get(id).actionRef).elementRef)
    }
    for (const id of components) for (const c of records.get(id).children || []) components.add(c)
    for (const id of nodes) {
      const e = records.get(id), c = e.computed
      use(id, id)
      for (const child of e.children || []) nodes.add(child)
      const owner = e.componentRef || (roots.get(id)?.size === 1 && [...roots.get(id)][0])
      if (owner) {
        components.add(owner)
        use(owner, id)
      }
      for (const ref of [...(e.actionRefs || []), ...(e.styleRefs || []), e.assetRef, e.backgroundRef, e.fontRef,
        ...(c?.fontRefs || []), c?.before?.backgroundRef, c?.after?.backgroundRef]) use(ref, id)
      if (e.repeatRef) {
        use(e.repeatRef, id)
        const dep = records.get(e.repeatRef).dependencyRef
        data.add(dep)
        use(dep, id)
      }
    }
    for (const id of components) {
      use(id)
      for (const dep of deps.get(id) || []) data.add(dep)
    }
    for (const id of data) {
      use(id)
      for (const c of records.get(id).componentRefs)
        for (const el of elements.get(c) || []) if (nodes.has(el)) use(id, el)
      for (const parent of records.get(id).upstreamRefs || []) data.add(parent)
    }
  }
  // 같은 CSS를 여러 컴포넌트가 읽어도 파일 해시는 한 번만 비교한다.
  const resources = new Map()
  for (const r of board.design?.resources || []) {
    for (const { file, hash } of [r, ...(r.dependencies || [])]) {
      if (!file) continue
      const id = 'file:' + file
      resources.set(id, { id, name: file, hash, status: r.status, sourceRefs: [] })
      const hosts = new Set(elements.get(r.assetRef))
      if (r.elementRef && r.kind !== 'sheet') hosts.add(r.elementRef)
      for (const el of hosts) {
        link(elements, id, el)
        for (const page of pages.get(el) || []) link(pages, id, page)
      }
    }
  }
  for (const source of board.sources) resources.get('file:' + source.file)?.sourceRefs.push(source.id)
  for (const resource of resources.values()) {
    if (resource.sourceRefs.length) continue
    const hosts = [...(elements.get(resource.id) || [])]
    resource.sourceRefs = [...new Set(hosts.flatMap(id => records.get(id).sourceRefs))]
  }
  const aliases = new Map()
  return { ...board, resources: [...resources.values()], records, pages, faces, highlights: elements, aliases, ref: id => aliases.get(id) ?? id }
}

/** 양쪽에 한 번씩 나타난 키만 매칭한다. 중복 이름을 배열 순서로 추측하지 않는다. */
function unique(rows, key, ctx) {
  const map = new Map()
  for (const r of rows) {
    const k = JSON.stringify(key(r, ctx))
    if (k) map.set(k, map.has(k) ? null : r)
  }
  return map
}

/** 고정 ID를 먼저 소비한 후 경로·소유자·이름이 같은 후보를 찾는다. */
function pair(group, a, b) {
  const remaining = new Set(a[group]), matched = new Map()
  const alternate = {
    routes: [r => r.path, (r, c) => c.ref(r.componentRef)],
    screens: [(r, c) => c.ref(r.routeRef), (r, c) => [c.ref(r.componentRef), r.name]],
    states: [(r, c) => [c.ref(r.screenRef), r.name]],
    samples: [(r, c) => [c.ref(r.dependencyRef), r.name], (r, c) => c.ref(r.dependencyRef)],
    elements: [true, false].map(text => (r, c) =>
      [c.ref(r.componentRef), [...(c.pages.get(r.id) || [])].map(c.ref).sort(), r.tag, text && r.text]),
    styles: [r => r.css],
    actions: [(r, c) => [c.ref(r.elementRef), r.trigger, r.label], (r, c) => [c.ref(r.elementRef), r.trigger]],
    transitions: [(r, c) => [[r.from].flat().map(c.ref).sort(), c.ref(r.actionRef), r.condition]],
  }
  for (const key of [r => r.id, ...(alternate[group] || [r => r.name])]) {
    if (!remaining.size || matched.size === b[group].length) break
    const old = unique(remaining, key, a)
    for (const [k, after] of unique(b[group].filter(r => !matched.has(r)), key, b)) {
      const before = old.get(k)
      if (!before || !after) continue
      remaining.delete(before)
      matched.set(after, before)
      b.aliases.set(after.id, before.id)
    }
  }
  return [...b[group].map(after => [matched.get(after), after]), ...[...remaining].map(before => [before, undefined])]
}

/** 원본 데이터의 props·샘플 문자열은 그대로 두고 스키마에서 참조로 정의한 필드만 대응 ID로 바꾼다. */
function parts(group, row, ctx) {
  const { id, sourceRefs, reason, ...body } = row
  const ref = ctx.ref
  for (const [k, v] of Object.entries(body)) {
    if (Array.isArray(v) && !v.length && ['children', 'actionRefs', 'styleRefs', 'upstreamRefs'].includes(k)) {
      delete body[k]
      continue
    }
    if (k === 'from' || k === 'states' || k === 'componentRefs' || k === 'upstreamRefs') body[k] = [v].flat().map(ref).sort()
    else if (k === 'children' || k.endsWith('Refs')) body[k] = v.map(ref)
    else if (k.endsWith('Ref') || k === 'to') body[k] = ref(v)
  }
  if (body.binding) body.binding = { ...body.binding, sampleRef: ref(body.binding.sampleRef) }
  if (group === 'assets') body.fonts = ctx.faces.get(id)
  if (group === 'components') {
    const { props = [], ...component } = body
    return { component, props: { props: [...props].sort() } }
  }
  if (group !== 'elements') return { [categories[group]]: body }
  const { props, style, styleRefs, assetRef, backgroundRef, fontRef, visual, computed, ...element } = body
  // digest는 참조한 시트 전체의 해시이므로 다른 선택자의 변경도 포함한다.
  const { digest, before, after, fontRefs, ...computedStyle } = computed || {}
  const { sourceRef, sheets, ...appearance } = visual || {}
  const pseudo = p => p && { ...p, backgroundRef: ref(p.backgroundRef) }
  return {
    element, props: { props },
    design: { style, styleRefs, assetRef, backgroundRef, fontRef, ...appearance, computed: computedStyle,
      before: pseudo(before), after: pseudo(after), fontRefs: fontRefs?.map(ref) },
  }
}

/** 차이 목록에는 바뀐 속성명과 짧은 값만 남긴다. 이미지 본문과 샘플 행은 복제하지 않는다. */
function label(group, row, before, after) {
  const name = row.name || row.path || row.label || (row.tag ? row.tag + ' · ' + row.id : row.id)
  if (!before || !after) return name
  const details = new Set()
  function compare(left, right, depth) {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)])
    for (const key of keys) {
      const a = left[key], b = right[key]
      if (equal(a, b)) continue
      if (['assets', 'resources', 'samples'].includes(group)) details.add(key)
      else if (depth < 2 && ['computed', 'style', 'css', 'props', 'controls'].includes(key)
        && [a, b].every(v => v && typeof v === 'object' && !Array.isArray(v))) compare(a, b, depth + 1)
      else if (Array.isArray(a) && Array.isArray(b) && ['props', 'fields', 'children', 'states'].includes(key)) {
        const old = new Set(a), current = new Set(b)
        const delta = [...a.filter(v => !current.has(v)).map(v => '−' + v), ...b.filter(v => !old.has(v)).map(v => '+' + v)]
        details.add([key, ...delta.slice(0, 4)].join(' '))
      } else if ([a, b].every(v => typeof v === 'string' && v.length <= 80)) details.add(key + ' ' + a + ' → ' + b)
      else details.add(key)
    }
  }
  compare(before, after, 0)
  return name + ' · ' + [...details].join(', ')
}

/** 검증된 두 보드를 읽어 변경 파일, 화면별 변경과 중복 없는 전체 목록을 반환한다. 샘플만 바뀐 화면은 same을 유지한다. */
export function diffBoards(before, after) {
  const a = index(before), b = index(after), changes = [], pages = [], byPage = new Map()
  const old = a.metadata.sourceHashes, current = b.metadata.sourceHashes
  const files = [...new Set([...Object.keys(old), ...Object.keys(current)])].sort()
    .filter(file => old[file] !== current[file])
    .map(file => ({ file, kind: !Object.hasOwn(old, file) ? 'added' : !Object.hasOwn(current, file) ? 'removed' : 'modified' }))
  const groups = new Map(Object.keys(categories).map(group => [group, pair(group, a, b)]))
  for (const [x, y] of groups.get('screens')) {
    const row = y || x
    const page = { before: x?.id, after: y?.id, name: row.name, path: (y ? b : a).records.get(row.routeRef).path,
      kind: !x ? 'added' : !y ? 'removed' : 'same', changes: [] }
    pages.push(page)
    byPage.set(x?.id || y.id, page)
  }
  for (const [group, pairs] of groups) {
    for (const [x, y] of pairs) {
      const left = x && parts(group, x, a), right = y && parts(group, y, b)
      const scopes = new Set([...(a.pages.get(x?.id) || []), ...[...(b.pages.get(y?.id) || [])].map(b.ref)])
      for (const category of x && y ? Object.keys(left) : [categories[group]]) {
        if (equal(left?.[category], right?.[category])) continue
        const change = {
          category, label: label(group, y || x, left?.[category], right?.[category]),
          kind: !x ? 'added' : !y ? 'removed' : 'modified',
          beforeRefs: x?.sourceRefs || [], afterRefs: y?.sourceRefs || [],
          beforeElements: [...(a.highlights.get(x?.id) || [])], afterElements: [...(b.highlights.get(y?.id) || [])],
        }
        changes.push(change)
        for (const id of scopes) {
          const page = byPage.get(id)
          page.changes.push(change)
          if (page.kind === 'same' && category !== 'sample') page.kind = 'modified'
        }
      }
    }
  }
  return { files, pages, changes }
}
