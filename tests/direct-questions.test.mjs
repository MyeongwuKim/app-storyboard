import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerBoard, impactOf } from '../experiments/ai-source-analysis/renderer/questions.js'

// API를 직접 호출하지 않는 화면, 같은 근거 파일을 공유할 뿐인 컴포넌트, 레이아웃의 공통 요소를 구분한다.
function fixture() {
  const ref = { sourceRefs: ['ui'] }
  const pages = ['Orders', 'History', 'Login']
  return {
    schemaVersion: '1.1',
    sources: [{ id: 'ui', file: 'src/App.tsx', line: 10 },
      { id: 'types', file: 'src/types.ts', line: 4, symbol: 'OrderItem' }],
    routes: pages.map(id => ({ ...ref, id: 'r' + id, path: '/' + id.toLowerCase(),
      condition: id === 'Orders' ? '비회원은 /login으로 이동' : 'public' })),
    screens: pages.map(id => ({ ...ref, id, name: id, componentRef: 'c' + id, routeRef: 'r' + id,
      states: id === 'Orders' ? ['sOrders', 'confirm'] : ['s' + id], defaultStateRef: 's' + id,
      layoutRef: id === 'Login' ? undefined : 'shell' })),
    layouts: [{ ...ref, id: 'shell', rootRef: 'header' }],
    components: [
      ...pages.map(id => ({ ...ref, id: 'c' + id, name: id + 'Page', children: id === 'Orders' ? ['list'] : [] })),
      { ...ref, id: 'list', name: 'List', children: ['cell'] },
      { ...ref, id: 'cell', name: 'OrderCell', props: ['title', 'size'] },
      { ...ref, id: 'heading', name: 'Heading', rootRef: 'header' },
      { ...ref, id: 'unrelated', name: 'Badge' },
    ],
    dependencies: [
      { sourceRefs: ['types'], id: 'fetch', kind: 'REST', name: 'GET /orders', fields: ['entries'], componentRefs: [] },
      { ...ref, id: 'store', kind: 'Store', name: 'OrdersStore', componentRefs: [], upstreamRefs: ['fetch'], status: 'inferred' },
      { ...ref, id: 'hook', kind: 'Hook', name: 'useOrders', componentRefs: ['cell'], upstreamRefs: ['store'] },
      { ...ref, id: 'other', kind: 'GraphQL API', name: 'Other', componentRefs: ['unrelated'] },
    ],
    states: [
      ...pages.map(id => ({ ...ref, id: 's' + id, screenRef: id, name: 'Ready', rootRef: 'root' + id, condition: 'loaded' })),
      { ...ref, id: 'confirm', screenRef: 'Orders', name: '취소 확인', rootRef: 'rootOrders', overlayRef: 'dialog', condition: 'isOpen' },
    ],
    samples: [{ ...ref, id: 'rows', dependencyRef: 'hook', name: 'Rows', data: [{ title: 'example' }] }],
    elements: [
      { ...ref, id: 'rootOrders', children: ['row', 'btn'] },
      { ...ref, id: 'row', componentRef: 'cell', props: { title: '{{title}}' } },
      { ...ref, id: 'btn', actionRefs: ['open'] },
      { ...ref, id: 'rootHistory', repeatRef: 'rows' },
      ...['rootLogin', 'header', 'dialog'].map(id => ({ ...ref, id })),
    ],
    actions: [{ ...ref, id: 'open', label: 'Cancel', elementRef: 'btn', handler: 'openDialog' }],
    transitions: [
      { ...ref, id: 'show', from: ['sOrders'], actionRef: 'open', change: '확인 창', to: 'confirm', condition: 'editable', status: 'source' },
      { ...ref, id: 'leave', from: 'confirm', actionRef: 'open', change: '이동', destinationRouteRef: 'rHistory', status: 'inferred' },
      { ...ref, id: 'fail', from: 'confirm', actionRef: 'open', change: '보류', status: 'unknown', reason: 'unresolved callback' },
    ],
  }
}

test('API evidence follows explicit upstream links and excludes unrelated dependencies', () => {
  const board = fixture()
  const copy = structuredClone(board)
  const result = answerBoard(board, { question: 'Orders 화면에서 쓰는 API는?' })
  assert.deepEqual(result.items.map(i => i.dependencyRef), ['fetch'])
  assert.deepEqual(result.items[0].sourceRefs, ['types', 'ui'])
  assert.equal(result.items[0].status, 'inferred')
  assert.match(result.items[0].label, /GET \/orders.*OrdersStore.*useOrders/)
  assert.deepEqual(board, copy)
})

test('dependency, component and file impact include repeat consumers without following unrelated source refs', () => {
  const board = fixture()
  for (const target of ['fetch', 'GET /orders', 'src/types.ts', 'types', 'OrderItem'])
    assert.deepEqual(impactOf(board, target), ['Orders', 'History'])
  assert.deepEqual(impactOf(board, 'OrderCell'), ['Orders'])
  assert.deepEqual(impactOf(board, 'other'), [])
  for (const question of ['src/types.ts 변경 영향', 'OrderItem API 타입 변경 영향', 'Which screens use GET /orders?']) {
    const result = answerBoard(board, { question })
    assert.deepEqual(result.items.map(i => i.screenRef), ['Orders', 'History'])
    assert.equal(result.items[0].status, 'inferred')
  }
})

test('common components include unique layout roots and exclude ambiguous ones', () => {
  const board = fixture()
  const question = 'Orders와 History의 공통 컴포넌트는?'
  assert.deepEqual(answerBoard(board, { question }).items.map(i => i.componentRef), ['heading'])
  board.components.at(-1).rootRef = 'header'
  assert.equal(answerBoard(board, { question }).unresolved, true)
})

test('overlapping API consumers appear once and a type symbol does not include its entire file', () => {
  const board = fixture()
  board.sources.push({ id: 'otherType', file: 'src/types.ts', line: 6, symbol: 'UserItem' })
  board.components.find(c => c.id === 'cLogin').sourceRefs = ['otherType']
  board.dependencies.push({ id: 'extra', name: 'POST /submit', kind: 'API', componentRefs: ['cell'], sourceRefs: ['ui'] })
  assert.deepEqual(impactOf(board, 'src/types.ts'), ['Orders', 'History', 'Login'])
  const type = answerBoard(board, { question: 'OrderItem API 타입 변경 영향' })
  assert.deepEqual(type.items.map(i => i.screenRef), ['Orders', 'History'])
  const all = answerBoard(board, { question: 'API 타입 변경 영향', screenRef: 'Orders' })
  assert.deepEqual(all.items.map(i => i.screenRef), ['Orders', 'History'])
  assert.match(all.items[0].label, /POST \/submit/)
})

test('props keep declarations distinct from recorded values and synthetic data', () => {
  const board = fixture()
  const result = answerBoard(board, { question: 'OrderCell props', screenRef: 'Orders', stateRef: 'sOrders' })
  assert.match(result.items[0].label, /선언.*title, size/)
  assert.match(result.items[1].label, /전달값.*\{\{title\}\}/)
  const projected = answerBoard(board,{question:'OrderCell props',screenRef:'Orders',stateRef:'sOrders'},true)
  assert.doesNotMatch(projected.items[1].label, /[{}]/)
  assert.equal(result.items[1].stateRef, 'sOrders')
  assert.equal(answerBoard(board, { question: 'OrderCell props', screenRef: 'History' }).unresolved, true)
})

test('login stays on the selected screen and popup evidence includes both conditions', () => {
  const board = fixture()
  const screenRef = 'Orders'
  const login = answerBoard(board, { question: 'Login branches', screenRef })
  assert.match(login.items[0].label, /비회원/)
  const popup = answerBoard(board, { question: '팝업 열리는 조건은?', screenRef })
  assert.equal(popup.items.length, 1)
  assert.equal(popup.items[0].stateRef, 'confirm')
  assert.match(popup.items[0].label, /isOpen.*Cancel.*editable/)
})

test('state actions distinguish destinations, routes and unknown callbacks', () => {
  const board = fixture()
  const question = '이 상태의 액션과 목적지'
  const result = answerBoard(board, { question, stateRef: 'sOrders' })
  assert.equal(result.items.length, 1)
  assert.match(result.items[0].label, /Cancel.*취소 확인/)
  const popup = answerBoard(board, { question, stateRef: 'confirm' })
  assert.deepEqual(popup.items.map(i => i.status), ['inferred', 'unknown'])
  assert.deepEqual(popup.items.map(i => i.transitionRef), ['leave', 'fail'])
  assert.match(popup.items[0].label, /\/history/)
  assert.match(popup.items[1].label, /unresolved callback/)
  assert.equal(popup.unresolved, true)
})

test('unsupported questions and versions return no invented results, large answers are capped', () => {
  const board = fixture()
  assert.equal(answerBoard(board, { question: 'Delete all data' }).unresolved, true)
  board.transitions = Array.from({ length: 120 }, (_, i) => ({ ...board.transitions[0], id: 't' + i, change: 'change ' + i }))
  assert.equal(answerBoard(board, { question: 'actions', stateRef: 'sOrders' }).items.length, 40)
  board.schemaVersion = '1.0'
  assert.equal(answerBoard(board, { question: 'actions', stateRef: 'sOrders' }).items[0].transitionRef, 't0')
  board.schemaVersion = '2.0'
  assert.equal(answerBoard(board, { question: 'Orders API' }).unresolved, true)
  assert.deepEqual(impactOf(board, 'fetch'), [])
})

test("a component question cannot send its sibling API as evidence", () => {
  const board = fixture()
  board.components.push({ id:'sibling', name:'Other', sourceRefs:['ui'] })
  board.components.find(c=>c.id==='cOrders').children.push('sibling')
  board.dependencies.push({id:'otherApi', name:'GET /other',kind:'REST',sourceRefs:['ui'],componentRefs:['sibling']})
  const scoped = answerBoard(board,{question:'API',screenRef:'Orders',componentRef:'sibling'})
  assert.deepEqual(scoped.items.map(i=>i.dependencyRef),['otherApi'])
})

test('a shared layout is not evidence for API calls on its other routes', () => {
  const board = fixture()
  board.components.find(c=>c.id==='heading').children = ['cOrders','cHistory']
  board.dependencies.push({id:'historyApi', name:'GET /history',kind:'REST',sourceRefs:['ui'],componentRefs:['cHistory']})
  assert.deepEqual(answerBoard(board,{question:'API',screenRef:'Orders'}).items.map(i=>i.dependencyRef),['fetch'])
  assert.deepEqual(impactOf(board,'historyApi'),['History'])
})

test('Props dependencies cite the handoff independently of missing runtime values', () => {
  const board = fixture()
  delete board.elements.find(e=>e.id==='row').props
  board.dependencies.push({id:'handoff',name:'List → OrderCell',kind:'Props',fields:['title'],sourceRefs:['ui'],componentRefs:['list','cell']})
  const result = answerBoard(board,{question:'OrderCell Props',screenRef:'Orders'})
  assert.match(result.items.find(i=>i.dependencyRef==='handoff').label,/title/)
  assert(result.unresolved)
})

test('non-route descendants of a shared header remain visible in change impact', () => {
  const board = fixture()
  board.components.find(c=>c.id==='heading').children = ['unrelated','cLogin']
  assert.deepEqual(impactOf(board,'other'),['Orders','History'])
})
