import { test } from 'node:test'
import assert from 'node:assert/strict'
import { screenTitles } from '../renderer/labels.js'

test('navigation names follow their destinations and preserve authored names', () => {
  const screens = [
    { id: 'a', name: 'LibraryPage', routeRef: 'ra' },
    { id: 'b', name: 'Saved items', defaultStateRef: 'sb' },
    { id: 'c', name: 'ArchiveScreen', defaultStateRef: 'sc' },
  ]
  const board = {
    screens,
    elements: [
      { id: 'bar', tag: 'nav', children: ['group'] },
      { id: 'group', tag: 'div', children: ['library', 'archive', 'saved'] },
      { id: 'library', tag: 'button', text: '▧　내 서재' },
      { id: 'archive', tag: 'button', text: '保管庫' },
      { id: 'saved', tag: 'button', text: 'Favoris' },
      { id: 'remove', tag: 'button', text: '삭제 후 돌아가기' },
    ],
    actions: ['library', 'archive', 'saved', 'remove'].map((elementRef) => ({ id: elementRef, elementRef })),
    transitions: [
      { actionRef: 'remove', destinationRouteRef: 'ra' },
      { actionRef: 'library', destinationRouteRef: 'ra' },
      { actionRef: 'archive', to: 'sc' },
      { actionRef: 'saved', to: 'sb' },
    ],
  }
  const original = structuredClone(board)
  assert.deepEqual(
    [...screenTitles(board)],
    [
      ['a', '내 서재'],
      ['b', 'Saved items'],
      ['c', '保管庫'],
    ],
  )
  assert.deepEqual(board, original)
  board.transitions.push({ actionRef: 'archive', destinationRouteRef: 'ra' })
  assert.equal(screenTitles(board).get('a'), 'LibraryPage')
})

test('use the opening header, skipping sample titles, repeated content and section headings', () => {
  const board = {
    screens: [{ id: 'a', name: 'ReportView', routeRef: 'r', defaultStateRef: 's' }],
    states: [{ id: 's', name: 'Daily report', rootRef: 'main' }],
    elements: [
      { id: 'main', tag: 'main', children: ['header', 'section'] },
      { id: 'header', tag: 'div', children: ['back', 'caption'] },
      { id: 'back', tag: 'button', text: 'Back' },
      { id: 'caption', tag: 'div', children: ['title'] },
      { id: 'title', tag: 'h2', text: 'Rapport du jour' },
      { id: 'section', tag: 'h2', text: 'Top products' },
    ],
    samples: [{ data: [{ name: ' Sunshine Park ' }] }],
  }
  const title = () => screenTitles(board).get('a')
  assert.equal(title(), 'Rapport du jour')
  board.elements[1].repeatRef = 'rows'
  assert.equal(title(), 'ReportView')
  delete board.elements[1].repeatRef
  board.elements[4].text = '{{name}}'
  assert.equal(title(), 'ReportView')
  board.elements[4].text = 'Sunshine　Park'
  assert.equal(title(), 'ReportView')
  board.states.push({ id: 'edit', screenRef: 'a' })
  board.transitions = [{ from: 'edit', to: 's', change: 'Daily report' }]
  assert.equal(title(), 'ReportView')
  board.transitions.push({ from: 'list', destinationRouteRef: 'r', change: 'Daily report' })
  assert.equal(title(), 'Daily report')
})

test('submit label can confirm its own default state name, ordinary clicks cannot', () => {
  const board = {
    screens: [{ id: 'a', name: 'CreatePage', defaultStateRef: 's' }],
    states: [{ id: 's', name: 'Créer un compte' }],
    actions: [{ id: 'go', label: 'Créer un compte', trigger: 'click' }],
    transitions: [{ from: ['s', 'error'], actionRef: 'go' }],
  }
  assert.equal(screenTitles(board).get('a'), 'CreatePage')
  board.actions[0].trigger = 'submit or Enter'
  assert.equal(screenTitles(board).get('a'), 'Créer un compte')
})
