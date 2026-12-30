import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGraph, connector, placeGroups } from '../renderer/graph.js'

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
