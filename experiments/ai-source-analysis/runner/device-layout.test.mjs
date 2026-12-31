import assert from 'node:assert/strict'
import test from 'node:test'
import { validate } from './check.mjs'
import { progress } from './quality.mjs'

function fixture() {
  const ref = { sourceRefs: ['src'] }
  const mobile = { width: 390, height: 844 }
  const devices = {
    type: 'responsive', default: 'mobile', supported: ['mobile', 'desktop'],
    confidence: 'high', evidence: ['src/App.tsx:1'],
    viewports: { mobile, desktop: { width: 1440, height: 900 } },
  }
  return {
    project: { id: 'app', name: 'Test', ...mobile, stack: ['React'], notes: 'Fixture', devices },
    sources: [{ id: 'src', file: 'src/App.tsx', line: 1 }],
    routes: [{ ...ref, id: 'route', path: '/', componentRef: 'page' }],
    components: [{ ...ref, id: 'page', name: 'App' }],
    elements: [
      { ...ref, id: 'root', tag: 'main', children: ['back'], variants: { mobile: { children: ['text'] } } },
      { ...ref, id: 'back', tag: 'button', actionRefs: ['act'], text: 'Back' },
      { ...ref, id: 'text', tag: 'p', text: 'Content' },
    ],
    screens: [{ ...ref, id: 'home', routeRef: 'route', componentRef: 'page', name: 'Home',
      defaultStateRef: 'start', states: ['start'], status: 'reconstructed' }],
    states: [{ ...ref, id: 'start', name: 'Home', screenRef: 'home', rootRef: 'root', status: 'sample' }],
    actions: [{ ...ref, id: 'act', elementRef: 'back', kind: 'back', label: 'Back', trigger: 'click', handler: 'reset()' }],
    transitions: [{ ...ref, id: 'edge', actionRef: 'act', from: 'start', to: 'start', status: 'source', change: 'reset' }],
    layouts: [], samples: [], assets: [], dependencies: [], styles: [],
  }
}

test('a transition needs its control on at least one supported device, including branch-only controls', () => {
  const board = fixture()
  const root = board.elements[0]
  validate(board, true)
  board.project.devices.supported = ['mobile']
  assert.throws(() => validate(board, true), /Detached edge/)
  board.project.devices.supported.push('desktop')
  root.variants.desktop = { children: ['text'] }
  assert.throws(() => validate(board, true), /Detached edge/)
  root.children = ['text']
  root.variants.mobile.children = ['back']
  validate(board, true)
})

test('a missing body, missing interaction or unresolved asset on one device blocks progress', () => {
  const board = fixture()
  assert.equal(progress(board)[0].stage, 'visualized')
  board.elements[0].variants.mobile.children = []
  assert.equal(progress(board)[0].stage, 'blocked')
  board.elements[0].variants.mobile.children = ['text']
  board.elements[2].tag = 'button'
  board.elements[2].variants = { mobile: { computed: { issue: 'background missing' } } }
  const result = progress(board)[0]
  assert.equal(result.stage, 'blocked')
  assert.match(result.issues.join(), /unbound text/)
  assert.match(result.issues.join(), /background missing/)
})

test('device evidence paths are relative and use permitted sources or a package README', () => {
  const board = fixture()
  for (const file of ['package.json', 'apps/ui/README.md']) {
    board.project.devices.references = [{ file, line: 1 }]
    validate(board, true)
  }
  for (const file of ['../README.md', '/private/App.tsx', 'C:/App.tsx', '.env', 'secrets/README.md']) {
    board.project.devices.references = [{ file, line: 1 }]
    assert.throws(() => validate(board, true), /device reference/)
  }
})
