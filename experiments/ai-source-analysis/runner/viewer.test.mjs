import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGraph, connector, placeGroups, placeLayers } from '../renderer/graph.js'

test('connected view walks individual states in both directions without leaking unrelated siblings', () => {
  const transitions = [
    { from: ['a', 'b'], to: 'modal' },
    { from: 'modal', to: 'a' },
    { from: 'modal', to: 'c' },
    { from: 'a', destinationRouteRef: 'rd' },
    { from: 'a' },
    { from: 'unrelated', to: 'other' },
  ]
  const graph = createGraph({ screens: [{ routeRef: 'rd', defaultStateRef: 'd' }], transitions })
  assert.deepEqual(graph.near('a', 1), new Set(['a', 'modal', 'd']))
  assert.deepEqual(graph.near('a', 2), new Set(['a', 'modal', 'd', 'c', 'b']))
  assert.equal(graph.flows('a').length, 3)
  assert.deepEqual(graph.flows('b'), [transitions[0]])
})

test('children stay below their own screen and wires avoid every card including headers and controls', () => {
  const groups = [['a', 'child1', 'child2'], ['b'], ['c', 'child3'], ['d'], ['e'], ['f']]
  const boxes = placeGroups(groups, 390, 940, 3)
  assert.equal(boxes.size, 9)
  assert.ok(boxes.get('child1').y > boxes.get('a').y)
  assert.equal(boxes.get('child1').x, boxes.get('a').x)
  const used = []
  for (const a of boxes.values())
    for (const b of boxes.values()) {
      if (a === b) continue
      const line = connector(a, b, 800, 55, used)
      assert.equal(line[0][1], a.y + 800)
      assert.equal(line.at(-1)[1], b.y + 55)
      for (let i = 1; i < line.length; i++) {
        const [x, y] = line[i - 1],
          [u, v] = line[i]
        assert.ok(x === u || y === v)
        for (const rect of boxes.values()) {
          assert.ok(
            Math.max(x, u) <= rect.x ||
              Math.min(x, u) >= rect.x + rect.width ||
              Math.max(y, v) <= rect.y ||
              Math.min(y, v) >= rect.y + rect.height,
          )
        }
      }
    }
})

test('route examples, layout tabs, returns and overlays retain distinct directions and evidence', () => {
  const screens = ['a', 'b', 'c'].map((id) => ({
    id,
    states: [id + '1'],
    routeRef: 'r' + id,
    defaultStateRef: id + '1',
  }))
  const transitions = [
    { from: 'a1', destinationRouteRef: 'rb', actionRef: 'open' },
    { from: 'b1', to: 'a1', actionRef: 'back' },
    { from: ['a1', 'b1'], to: 'c1', actionRef: 'tab' },
    { from: 'b1', to: 'sheet' },
    { from: 'sheet', to: 'b1' },
    { from: 'b1', to: 'edit' },
    { from: 'b1', status: 'unknown' },
  ]
  const original = structuredClone(transitions)
  const graph = createGraph({
    screens,
    transitions,
    states: [
      { id: 'b1', screenRef: 'b' },
      { id: 'sheet', screenRef: 'b', overlayRef: 'panel' },
      { id: 'edit', screenRef: 'b' },
    ],
    elements: [{ tag: 'nav', id: 'n', children: ['button'] }],
    actions: [
      { id: 'open', handler: 'openDrawer' },
      { id: 'back', handler: 'navigate(-1)' },
      { id: 'tab', elementRef: 'button' },
    ],
  })
  const main = new Set(['page', 'state', 'popup'])
  assert.deepEqual(
    transitions.map((t) => graph.kind(t, [t.from].flat()[0])),
    ['page', 'back', 'nav', 'popup', 'back', 'state', 'other'],
  )
  assert.deepEqual(graph.near('b1', 1, main), new Set(['a1', 'b1', 'edit', 'sheet']))
  assert.equal(graph.levels('b1', 1).get('a1'), -1)
  assert.equal(graph.levels('a1', 1).get('b1'), 1)
  assert.deepEqual(transitions, original)
})

test('branches stay on the correct side with open state groups', () => {
  const layers = new Map([
    [1, [['right'], ['right2'], ['right3']]],
    [0, [['center', 'popup']]],
    [-1, [['left']]],
  ])
  const boxes = placeLayers(layers, 390, 940)
  assert.ok(boxes.get('left').x < boxes.get('center').x)
  assert.ok(boxes.get('popup').y > boxes.get('center').y)
  for (const id of ['right', 'right2', 'right3']) assert.ok(boxes.get(id).x > boxes.get('center').x)
})

test('a local menu can navigate to a subpage and a history return cannot outrank it', () => {
  const screens = ['menu', 'account'].map((id) => ({ id, routeRef: 'r' + id, defaultStateRef: id + '1' }))
  const transitions = [
    { from: 'menu1', to: 'account1', actionRef: 'open' },
    { from: 'account1', to: 'menu1', actionRef: 'dismiss' },
  ]
  const graph = createGraph({
    screens,
    transitions,
    actions: [
      { id: 'open', elementRef: 'button', handler: 'goPage /preferences/email' },
      { id: 'dismiss', handler: 'dismiss → goBack animated false' },
    ],
    elements: [
      { tag: 'nav', id: 'n', children: ['button'] },
      { id: 'button', tag: 'button' },
    ],
  })
  assert.equal(graph.kind(transitions[0], 'menu1'), 'page')
  assert.equal(graph.kind(transitions[1], 'account1'), 'back')
  assert.equal(
    graph.kind({ ...transitions[1], change: 'navigate backPath', actionRef: 'history' }, 'account1'),
    'back',
  )
  assert.equal(graph.levels('account1', 1).get('menu1'), -1)
})

test('a section link stays a state change when scrolling also reveals a floating control', () => {
  const t = { from: 'start', to: 'below', actionRef: 'jump', status: 'inferred' }
  const graph = createGraph({
    screens: [{ id: 'article', states: ['start', 'below'] }],
    states: [{ id: 'start', screenRef: 'article' }, { id: 'below', screenRef: 'article', overlayRef: 'top' }],
    actions: [{ id: 'jump', elementRef: 'link', kind: 'anchor' }],
    elements: [{ id: 'link', props: { href: '#section' } }],
    transitions: [t],
  })
  assert.equal(graph.kind(t, 'start'), 'state')
})
