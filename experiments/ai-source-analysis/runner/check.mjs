import { isDeepStrictEqual } from 'node:util'
import { progress, orphans } from './quality.mjs'
import { checkVector } from './vectors.mjs'
import { checkPresentation } from './safe.mjs'
// AI의 판단을 교정하지 않는다. 스키마와 ID 그래프, DOM 조립 가능성만 확인한다.
import Ajv from 'ajv'
import { allowedName, json } from './files.mjs'
import { pathToFileURL } from 'node:url'

const schema = json(new URL('../schemas/storyboard.schema.json', import.meta.url))
const ajv = new Ajv({ strict: true, allowUnionTypes: true, ownProperties: true })
export const groups = Object.keys(schema.properties).filter((k) => schema.properties[k].type === 'array')
const final = ajv.compile(schema)
const draft = ajv.compile({ ...schema, required: ['project', ...groups] })
const unit = ajv.compile({
  $defs: schema.$defs,
  type: 'object',
  additionalProperties: false,
  required: ['id', 'files', 'dependsOn'],
  properties: {
    ...Object.fromEntries(
      ['project', ...groups].map((g) => [
        g,
        { ...schema.properties[g], ...(g === 'project' ? {} : { minItems: 0 }) },
      ]),
    ),
    id: { type: 'string', pattern: '^[a-z][a-z0-9_-]*$' },
    files: { type: 'array', items: { type: 'string', minLength: 1 } },
    dependsOn: { type: 'array', items: { type: 'string', pattern: '^[a-z][a-z0-9_-]*$' }, uniqueItems: true },
  },
})
function shape(rule, value) {
  if (rule(value)) return
  throw Error(ajv.errorsText(rule.errors) + ' ' + JSON.stringify(rule.errors[0].params))
}
export function checkUnit(value) {
  shape(unit, value)
}
// 스타일 수집기가 같은 파일을 처음 한 번만 적용하는 순서를 따른다.
// 유효한 기존 단위의 지문은 유지하고 고유 참조가 한도를 넘으면 그대로 거부한다.
export function prepareUnit(value) {
  const max = schema.$defs.Visual.properties.sheets.maxItems
  if (Array.isArray(value?.elements)) for (const el of value.elements) {
    const refs = el?.visual?.sheets
    if (Array.isArray(refs) && refs.length > max && refs.every(id => typeof id === 'string'))
      el.visual.sheets = [...new Set(refs)]
  }
  checkUnit(value)
}
const demand = (ok, msg) => {
  if (!ok) throw Error(msg)
}
export function validate(board, partial = false) {
  return checkLayout(board, partial, true)
}
function checkLayout(board, partial, variants) {
  shape(partial ? draft : final, board)
  const projections = new Map()
  const devices = board.project.devices
  if (variants) {
    if (devices) demand(devices.supported.includes(devices.default), 'Unsupported default device')
    for (const { file } of devices?.references || []) {
      // README만 문서 예외로 허용하고 디렉터리에는 일반 소스와 같은 제한을 적용한다.
      const source = file.replace(/(^|\/)README\.md$/, '$1package.json')
      demand(!/[:\x00-\x1f]/.test(file) && allowedName(source), 'Unsafe device reference')
    }
    // 비활성 분기도 동일한 CSS 안전성·참조·순환·슬롯 검사를 거친다.
    for (const key of ['mobile', 'desktop']) {
      if (!board.elements.some(e => e.variants?.[key])) continue
      projections.set(key, checkLayout({...board, elements:board.elements.map(e => {
        const {classes, ...layout} = e.variants?.[key] || {}
        return {...e, ...layout}
      })}, partial, false))
    }
  }
  checkPresentation(board)
  const owners = new Map([[board.project.id, 'project']])
  const byId = new Map()
  for (const g of groups)
    for (const r of board[g]) {
      demand(!owners.has(r.id), 'Duplicate ID ' + r.id)
      owners.set(r.id, g)
      byId.set(r.id, r)
    }
  const kinds = {
    sourceRefs: 'sources',
    componentRef: 'components',
    componentRefs: 'components',
    layoutRef: 'layouts',
    rootRef: 'elements',
    dependencyRef: 'dependencies',
    upstreamRefs: 'dependencies',
    styleRefs: 'styles',
    actionRefs: 'actions',
    repeatRef: 'samples',
    assetRef: 'assets',
    backgroundRef: 'assets',
    fontRef: 'assets',
    routeRef: 'routes',
    destinationRouteRef: 'routes',
    states: 'states',
    defaultStateRef: 'states',
    screenRef: 'screens',
    overlayRef: 'elements',
    elementRef: 'elements',
    from: 'states',
    to: 'states',
    actionRef: 'actions',
  }
  for (const [id, r] of byId) {
    for (const [k, value] of Object.entries(r)) {
      const expected = k === 'children' ? owners.get(id) : kinds[k]
      if (expected)
        for (const key of [value].flat())
          demand(owners.get(key) === expected, id + '.' + k + ' → ' + key + ' expected ' + expected)
    }
    if (r.upstreamRefs) demand(!r.upstreamRefs.includes(id), 'Self dependency ' + id)
    if (r.status === 'original') throw Error('Direct analysis cannot attest runtime rendering ' + id)
    if (['partial', 'structure', 'unknown'].includes(r.status)) demand(r.reason, 'Missing reason ' + id)
  }
  const sizes = new Map()
  for (const a of board.assets) {
    if (a.vector) sizes.set(a.id, checkVector(a.vector))
    if (
      a.data?.startsWith('data:font/') &&
      !['wOFF', 'wOF2'].includes(Buffer.from(a.data.split(',')[1], 'base64').subarray(0, 4).toString())
    )
      throw Error('Invalid font')
  }
  const embeddedFonts = new Set()
  for (const face of board.design?.fonts || []) {
    demand(byId.get(face.assetRef)?.data?.startsWith('data:font/'), 'Invalid face')
    embeddedFonts.add(face.assetRef)
  }
  for (const r of board.design?.resources || []) {
    if (r.elementRef) demand(owners.get(r.elementRef) === 'elements', 'Invalid resource host')
    if (r.assetRef) demand(owners.get(r.assetRef) === 'assets', 'Invalid resource reference')
    demand(
      r.status === 'loaded' ? r.file && r.hash && (r.kind === 'sheet' || r.assetRef) : r.reason,
      'Missing design evidence',
    )
  }
  for (const e of board.elements) {
    for (const ref of e.computed?.fontRefs || []) demand(embeddedFonts.has(ref), 'Invalid computed font')
    for (const part of [e.computed?.before, e.computed?.after])
      if (part?.backgroundRef)
        demand(byId.get(part.backgroundRef)?.data?.startsWith('data:image/'), 'Invalid generated background')
    if (e.visual?.icon && e.visual.image) throw Error('Conflicting assets')
    for (const id of [...(e.visual?.sheets || []), ...(e.visual?.sourceRef ? [e.visual.sourceRef] : [])])
      demand(e.sourceRefs.includes(id), 'Uncited visual reference ' + id)
    if (e.assetRef) {
      const a = byId.get(e.assetRef)
      demand(!a.data?.startsWith('data:font/'), 'Invalid image')
      if (a.vector) {
        demand(e.tag === 'img' && !e.children?.length && !e.text, 'Invalid vector host')
        const { stroke, fill } = e.visual || {}
        if (stroke || fill)
          checkVector({
            ...a.vector,
            attrs: { ...a.vector.attrs, ...(stroke ? { stroke } : {}), ...(fill ? { fill } : {}) },
          })
      }
    }
    if (e.backgroundRef)
      demand(byId.get(e.backgroundRef).data?.startsWith('data:image/'), 'Invalid background')
    if (e.fontRef) demand(byId.get(e.fontRef).data?.startsWith('data:font/'), 'Invalid font')
  }
  for (const s of board.sources) demand(allowedName(s.file) && (s.end ?? s.line) >= s.line, 'Source ' + s.id)
  if (!partial) {
    const { sourceHashes, componentHashes, units } = board.metadata
    const ids = new Set(units.map((u) => u.id))
    demand(ids.size === units.length, 'Duplicate unit')
    for (const file of Object.keys(sourceHashes)) demand(allowedName(file), 'Metadata file ' + file)
    for (const s of board.sources) demand(Object.hasOwn(sourceHashes, s.file), 'Missing source hash ' + s.id)
    for (const c of board.components)
      demand(Object.hasOwn(componentHashes, c.id), 'Missing component hash ' + c.id)
    for (const u of units) {
      for (const f of u.files) demand(Object.hasOwn(sourceHashes, f), 'Missing unit input ' + f)
      for (const id of u.dependsOn) demand(ids.has(id) && id !== u.id, 'Invalid dependency ' + id)
    }
  }
  for (const s of board.screens) {
    demand(new Set(s.states).size === s.states.length, 'Duplicate state ' + s.id)
    demand(
      s.states.length
        ? s.states.includes(s.defaultStateRef)
        : !s.defaultStateRef && ['structure', 'unknown'].includes(s.status),
      'Default state ' + s.id,
    )
    for (const id of s.states) demand(byId.get(id).screenRef === s.id, 'State owner ' + id)
  }
  for (const a of board.actions)
    demand(byId.get(a.elementRef).actionRefs?.includes(a.id), 'Missing action binding ' + a.id)
  for (const e of board.elements)
    for (const id of e.actionRefs || []) demand(byId.get(id).elementRef === e.id, 'Wrong action target ' + id)
  const active = new Set(),
    done = new Set()
  function visit(id, depth = 0) {
    demand(depth < 90 && !active.has(id), 'Recursive element ' + id)
    if (done.has(id)) return
    active.add(id)
    for (const child of byId.get(id).children || []) visit(child, depth + 1)
    active.delete(id)
    done.add(id)
  }
  for (const el of board.elements) visit(el.id)
  // 슬롯과 예시 행을 포함한 실제 DOM 확장량을 제한하고 숨은 버튼 연결을 거부한다.
  const visible = new Map(),
    scopes = new Map()
  let count = 0
  for (const s of board.states) {
    const page = byId.get(s.screenRef)
    demand(page.states.includes(s.id), 'State missing on page ' + s.id)
    const nodes = new Set()
    function expand(id, slot, depth = 0, rows = [], variant = false) {
      demand(depth < 90, 'DOM depth limit ' + id)
      const e = byId.get(id)
      const when = e.visual?.visibleWhen
      if (when) {
        const data = byId.get(e.repeatRef || rows.at(-1))?.data
        demand(
          data?.every((r) => Object.hasOwn(r, when.field)) && data.some((r) => r[when.field] === when.equals),
          'Unbound visual variant ' + id,
        )
        variant = true
      }
      if (variant)
        demand(!e.actionRefs?.length && e.tag !== 'slot', 'Variant cannot hide an action or page ' + id)
      if (e.tag === 'slot') {
        demand(slot, 'Missing slot content ' + id)
        return expand(slot, null, depth + 1, rows)
      }
      nodes.add(id)
      if (e.repeatRef) rows = [...rows, e.repeatRef]
      for (const sample of rows) scopes.set([s.id, id, sample].join('/'), true)
      const n = e.repeatRef ? byId.get(e.repeatRef).data.length : 1
      count += n * ((sizes.get(e.assetRef) || 1) + Number(!!e.computed?.before) + Number(!!e.computed?.after))
      demand(count <= 150000, 'DOM expansion limit ' + id)
      for (let i = 0; i < n; i++)
        for (const key of e.children || []) expand(key, slot, depth + 1, rows, variant)
    }
    if (page.layoutRef) expand(byId.get(page.layoutRef).rootRef, s.rootRef)
    else expand(s.rootRef)
    if (s.overlayRef) expand(s.overlayRef)
    demand(nodes.has(s.rootRef), 'No content slot for ' + s.id)
    visible.set(s.id, nodes)
  }
  for (const t of board.transitions) {
    demand(t.to || t.destinationRouteRef || t.status === 'unknown', 'Missing destination ' + t.id)
    if (t.to && t.destinationRouteRef)
      demand(
        byId.get(byId.get(t.to).screenRef).routeRef === t.destinationRouteRef,
        'Conflicting target ' + t.id,
      )
    const el = byId.get(t.actionRef).elementRef
    const binding = t.binding
    const when = t.navigation?.when
    if (when) {
      demand(t.to && t.status !== 'unknown' && !byId.get(t.actionRef).condition, 'Guarded navigation ' + t.id)
      demand((when === 'previous-state') === (t.navigation.mode === 'back'), 'Invalid history mode ' + t.id)
      if (when === 'query-only')
        demand(t.status === 'source' && t.condition && t.destinationRouteRef && Object.keys(t.query || {}).length,
          'Missing query example ' + t.id)
      if (when === 'bound-row') {
        const segments = byId.get(t.destinationRouteRef)?.path.split('/') || []
        const keys = segments.flatMap(segment => {
          const match = /^:([\w-]+)\??$/.exec(segment) || /^\[(?:\.\.\.)?([\w-]+)\]$/.exec(segment)
          return match ? [match[1]] : []
        })
        demand(!t.condition && binding && keys.every(key => Object.hasOwn(t.params || {}, key)) &&
          keys.some(key => t.params[key] === '{{' + binding.key + '}}'), 'Missing route row ' + t.id)
      }
    }
    let row
    if (binding) {
      const { sampleRef, key, value } = binding
      demand(owners.get(sampleRef) === 'samples', 'Unknown sample ' + t.id)
      const matches = byId
        .get(sampleRef)
        .data.filter((x) => Object.hasOwn(x, key) && String(x[key]) === value)
      demand(matches.length === 1, 'Ambiguous or missing row ' + t.id)
      row = matches[0]
    }
    for (const text of [...Object.values(t.params || {}), ...Object.values(t.query || {})])
      for (const [, field] of text.matchAll(/{{([^{}]+)}}/g))
        demand(row && Object.hasOwn(row, field), 'Unbound field ' + field + ' ' + t.id)
    for (const id of [t.from].flat()) {
      // 전환은 지원 기기 중 하나 이상에서 조작 가능해야 한다. 별도 분기가 없는 기기는 기본 트리를 사용한다.
      if (variants) {
        const attached = devices
          ? devices.supported.some(key => (projections.get(key) ?? visible).get(id).has(el))
          : visible.get(id).has(el)
        demand(attached, 'Detached ' + t.id + ' from ' + id)
      }
      if (binding && visible.get(id).has(el))
        demand(scopes.has([id, el, binding.sampleRef].join('/')), 'Wrong row trigger ' + t.id)
    }
  }
  if (variants && !partial && board.schemaVersion === '1.1')
    demand(isDeepStrictEqual(board.metadata.progress, progress(board)), 'Inconsistent page progress')
  return variants ? board : visible
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const f of process.argv.slice(2)) {
    const data = json(f)
    if (data.schemaVersion) {
      validate(data)
      console.log(
        JSON.stringify({ file: f, format: 'valid', pages: progress(data), orphanActions: orphans(data) }),
      )
    } else {
      checkUnit(data)
      console.log('Unit shape OK', f)
    }
  }
}
