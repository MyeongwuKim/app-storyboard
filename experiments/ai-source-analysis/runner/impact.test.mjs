import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { indexProject, planChanges } from './impact.mjs'

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'impact-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (file, body) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), body)
  }
  write('tsconfig.json', '{ // aliases\n"compilerOptions":{"paths":{"@/*":["src/*"]}}}')
  write('src/router.tsx', "import './One'; import('./Two'); import './auth'; throw Error('Never run')")
  write('src/auth.ts', 'export const requiresLogin = false')
  write('src/One.tsx', "import type { T } from '@/models'; import './Card'; import './one.css'")
  write('src/Two.tsx', "import './Card'; import 'react'; import './secret'")
  write('src/secret.ts', 'excluded')
  write('src/one.css', 'p {}')
  write('src/Card.tsx', 'export const Card = () => null')
  write('src/models/index.ts', "export * from './types.js'")
  write('src/models/types.ts', "import './index'; export type T = number")
  write('alternate/models.ts', 'export type T = boolean')
  const units = [
    { id: 'inventory', dependsOn: [], files: ['src/router.tsx'] },
    { id: 'one', dependsOn: ['inventory'], files: ['src/One.tsx', 'src/router.tsx'] },
    { id: 'two', dependsOn: ['inventory'], files: ['src/Two.tsx', 'src/router.tsx'] },
    { id: 'dialog', dependsOn: ['one'], files: [] },
  ]
  const board = {
    sources: [
      { id: 'router', file: 'src/router.tsx' },
      { id: 'first', file: 'src/One.tsx' },
      { id: 'second', file: 'src/Two.tsx' },
      { id: 'child', file: 'src/child.ts' },
      { id: 'header', file: 'src/header.ts' },
    ],
    routes: [
      { id: 'a', componentRef: 'one', sourceRefs: ['router'] },
      { id: 'b', componentRef: 'two', sourceRefs: ['router'] },
    ],
    components: [
      { id: 'one', sourceRefs: ['first'], children: ['nested'] },
      { id: 'nested', sourceRefs: ['child'] },
      { id: 'two', sourceRefs: ['second'] },
    ],
    layouts: [{ id: 'layout', rootRef: 'navigation' }],
    elements: [{ id: 'navigation', sourceRefs: ['header'] }],
    screens: [
      { id: 'screen1', routeRef: 'a', sourceRefs: ['router'] },
      { id: 'screen2', routeRef: 'b', sourceRefs: ['router'], layoutRef: 'layout' },
    ],
  }
  const initial = indexProject(root)
  const plan = () => planChanges(initial, indexProject(root, initial), units, board)
  return { root, initial, plan, write }
}

test('baseline and unchanged content reuse local imports without executing the project', (t) => {
  const { root, initial, plan } = fixture(t)
  const none = { changes: [], affected: [], pages: [], files: [] }
  assert.deepEqual(planChanges(null, initial), none)
  assert.deepEqual(plan(), none)
  assert.deepEqual(initial.files['src/Two.tsx'].imports, ['src/Card.tsx'])
  assert.deepEqual(initial.files['src/router.tsx'].imports, ['src/One.tsx', 'src/Two.tsx', 'src/auth.ts'])
  const next = indexProject(root, initial)
  assert.equal(next.files['src/One.tsx'].imports, initial.files['src/One.tsx'].imports)
})

test('a type-only dependency through an alias, barrel and cycle reaches only the consuming page', (t) => {
  const { write, plan } = fixture(t)
  write('src/models/types.ts', 'export type T = string')
  assert.deepEqual(plan(), {
    changes: [{ kind: 'modified', file: 'src/models/types.ts', design: false }],
    files: ['src/One.tsx', 'src/models/index.ts', 'src/models/types.ts'],
    affected: ['dialog', 'one'],
    pages: ['screen1'],
  })
})

test('retargeting an alias changes the consumer even when both candidate modules are unchanged', (t) => {
  const { write, plan } = fixture(t)
  write('tsconfig.json', '{"compilerOptions":{"paths":{"@/*":["alternate/*"]}}}')
  const result = plan()
  assert.deepEqual(result.files, ['src/One.tsx', 'tsconfig.json'])
  assert.deepEqual(result.affected, ['dialog', 'one'])
  assert.deepEqual(result.pages, ['screen1'])
})

test('shared component and direct router updates reach their respective consumers', (t) => {
  const { write, plan } = fixture(t)
  write('src/Card.tsx', 'export const Card = () => 1')
  assert.deepEqual(plan().affected, ['dialog', 'one', 'two'])
  assert.deepEqual(plan().pages, ['screen1', 'screen2'])
  write('src/router.tsx', "import './One'")
  assert.deepEqual(plan().affected, ['dialog', 'inventory', 'one', 'two'])
})

test('an uncited auth guard imported by the shared router reaches both routes', (t) => {
  const { write, plan } = fixture(t)
  write('src/auth.ts', 'export const requiresLogin = true')
  assert.deepEqual(plan(), {
    changes: [{ kind: 'modified', file: 'src/auth.ts', design: false }],
    files: ['src/auth.ts', 'src/router.tsx'],
    affected: ['dialog', 'inventory', 'one', 'two'],
    pages: ['screen1', 'screen2'],
  })
})

test('renaming a page keeps both paths local to the page even when the same import still resolves', (t) => {
  const { root, plan } = fixture(t)
  fs.renameSync(path.join(root, 'src/One.tsx'), path.join(root, 'src/One.ts'))
  assert.deepEqual(plan(), {
    changes: [{ kind: 'renamed', file: 'src/One.ts', previous: 'src/One.tsx', design: false }],
    files: ['src/One.ts', 'src/One.tsx'],
    affected: ['dialog', 'one'],
    pages: ['screen1'],
  })
})

test('design edits identify the page without scheduling semantic analysis', (t) => {
  const { write, plan } = fixture(t)
  write('src/one.css', 'p {color:red}')
  assert.deepEqual(plan(), {
    changes: [{ kind: 'modified', file: 'src/one.css', design: true }],
    files: ['src/One.tsx', 'src/one.css'], affected: [], pages: ['screen1'],
  })
})

test('resolve additions, removals and unique renames against both graphs and layout/child citations', (t) => {
  const { root, write, plan } = fixture(t)
  write('src/child.ts', 'child')
  assert.deepEqual(plan().pages, ['screen1'])
  write('src/header.ts', 'header')
  assert.deepEqual(plan().pages, ['screen1', 'screen2'])
  fs.renameSync(path.join(root, 'src/Card.tsx'), path.join(root, 'src/Panel.tsx'))
  fs.unlinkSync(path.join(root, 'src/models/types.ts'))
  const result = plan()
  assert.deepEqual(result.affected, ['dialog', 'one', 'two'])
  assert.deepEqual(result.changes.find((c) => c.kind === 'renamed'),
    { kind: 'renamed', file: 'src/Panel.tsx', previous: 'src/Card.tsx', design: false })
  assert.deepEqual(result.changes.map((c) => c.kind).sort(), ['added', 'added', 'removed', 'renamed'])
})

test('changes inside an outlet do not flow back through shared navigation to sibling pages', () => {
  const prev = {files:{'a.ts':{hash:'1',imports:[]}}}
  const next = {files:{'a.ts':{hash:'2',imports:[]}}}
  const board = {sources:[{id:'source',file:'a.ts'}],components:[
    {id:'A',sourceRefs:['source']},{id:'B'},{id:'shell',children:['A','B']}],
    screens:[{id:'one',componentRef:'A',layoutRef:'l'},{id:'two',componentRef:'B',layoutRef:'l'}],
    layouts:[{id:'l',rootRef:'nav'}],elements:[{id:'nav',componentRef:'shell',actionRefs:['go']}],
    transitions:[{id:'jump',actionRef:'go',sourceRefs:['source']}]}
  assert.deepEqual(planChanges(prev,next,[],board).pages,['one'])
})
