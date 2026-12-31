import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validate } from './check.mjs'

const ref = { sourceRefs: ['src'] }
const sample = {
  project: { id: 'project', name: 'Test', width: 390, height: 844, stack: ['React'], notes: 'Fixture' },
  sources: [{ id: 'src', file: 'src/App.tsx', line: 1 }],
  routes: [{ ...ref, id: 'route', path: '/', componentRef: 'page' }],
  components: [{ ...ref, id: 'page', name: 'App' }],
  elements: [{ ...ref, id: 'open', tag: 'button', actionRefs: ['act'], text: 'open' }],
  screens: [
    {
      ...ref,
      id: 'home',
      routeRef: 'route',
      componentRef: 'page',
      name: 'Home',
      defaultStateRef: 'start',
      states: ['start'],
      status: 'partial',
      reason: 'Only button',
    },
  ],
  states: [
    {
      ...ref,
      id: 'start',
      name: 'Home',
      screenRef: 'home',
      rootRef: 'open',
      status: 'partial',
      reason: 'Only button',
    },
  ],
  actions: [
    {
      ...ref,
      id: 'act',
      elementRef: 'open',
      kind: 'back',
      label: 'Back',
      trigger: 'click',
      handler: 'history.back',
    },
  ],
  transitions: [
    {
      ...ref,
      id: 'edge',
      actionRef: 'act',
      from: 'start',
      status: 'unknown',
      reason: 'History',
      change: 'back',
    },
  ],
  layouts: [],
  samples: [],
  assets: [],
  dependencies: [],
  styles: [],
}
test('reject duplicate IDs, broken targets, disconnected controls and missing evidence', () => {
  validate(sample, true)
  for (const mutate of [
    (b) => (b.actions[0].id = 'route'),
    (b) => (b.screens[0].status = 'original'),
    (b) => Object.assign(b.transitions[0], { status: 'source', to: 'home' }),
    (b) => (b.elements[0].actionRefs = []),
    (b) => (b.actions[0].sourceRefs = []),
    (b) => (b.elements[0].children = ['open']),
    (b) => (b.transitions[0].from = 'bad'),
  ]) {
    const b = structuredClone(sample)
    mutate(b)
    assert.throws(() => validate(b, true))
  }
})

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { init, inspect, finish, stage } from './session.mjs'
import { write } from './files.mjs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
test('incomplete drafts never hit cache and only declared dependents become stale', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-board-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const work = path.join(root, '.work')
  fs.mkdirSync(path.join(root, 'src'))
  fs.writeFileSync(path.join(root, 'src/App.tsx'), 'source')
  fs.writeFileSync(path.join(root, 'theme.css'), 'body{}')
  fs.writeFileSync(path.join(root, 'package.json'), '{}')
  init(work, root, 'Codex', 'test')
  write(path.join(work, 'units/page.json'), { id: 'page', files: [], dependsOn: ['theme'], ...sample })
  write(path.join(work, 'units/theme.json'), { id: 'theme', files: ['theme.css'], dependsOn: [] })
  write(path.join(work, 'units/config.json'), { id: 'config', files: ['package.json'], dependsOn: [] })
  stage(work, 'config')
  assert.deepEqual(inspect(work).reuse, [])
  assert.deepEqual(inspect(work).checkpoints, ['config'])
  fs.appendFileSync(path.join(root, 'package.json'), ' ')
  assert.throws(() => finish(work))
  stage(work, 'config')
  assert.throws(() => finish(work), /Unread/)
  const preview = fileURLToPath(new URL('session.mjs', import.meta.url))
  const check = () => execFileSync(process.execPath,[preview,'check',work],{encoding:'utf8',stdio:'pipe'})
  assert.throws(check,/Unread citation/)
  const reader = fileURLToPath(new URL('files.mjs', import.meta.url))
  execFileSync(process.execPath, [reader, work, 'read', 'src/App.tsx'])
  assert.match(check(),/checked/)
  assert.equal(fs.existsSync(path.join(work,'draft.json')),false)
  const draft = finish(work)
  assert.equal(inspect(work).hit, false)
  assert.equal(inspect(work).draftHit, true)
  assert.equal(fs.existsSync(path.join(work, 'completed.json')), false)
  assert.equal(draft.metadata.progress[0].stage, 'blocked')
  assert.deepEqual(finish(work), draft)
  assert.equal(inspect(work).reuse.length, 3)
  fs.appendFileSync(path.join(root, 'theme.css'), ' ')
  assert.deepEqual(inspect(work).stale, ['page', 'theme'])
  assert.throws(() => finish(work))
  stage(work, 'theme')
  stage(work, 'page')
  finish(work)
  assert.equal(inspect(work).reuse.length, 3)
})

test('reject active DOM, executable URLs and evasive CSS', () => {
  for (const override of [
    { tag: 'script' },
    { attrs: { onclick: 'location.reload()' } },
    { attrs: { type: 'file' } },
    { style: { background: 'uRl(//example.org/x)' } },
    { style: { backgroundImage: 'image-set("x")' } },
    { style: { position: 'fixed' } },
    { style: { color: 'u\\72l(x)' } },
  ]) {
    const b = structuredClone(sample)
    Object.assign(b.elements[0], override)
    assert.throws(() => validate(b, true))
  }
})

test('reject misleading evidence and repeated states', () => {
  const b = structuredClone(sample)
  b.screens[0].states.push('start')
  assert.throws(() => validate(b, true))
  b.screens[0].states.pop()
  b.sources[0].file = 'results/storyboard.json'
  assert.throws(() => validate(b, true))
})

test('keep known destinations without HTML, reject fake row links and conflicting states', () => {
  const b = structuredClone(sample)
  b.routes.push({ ...ref, id: 'detail', path: '/detail/:key', componentRef: 'page' })
  const t = b.transitions[0]
  Object.assign(t, {
    destinationRouteRef: 'detail',
    status: 'source',
    params: { key: '{{key}}' },
    query: { sort: 'recent' },
    binding: { sampleRef: 'rows', key: 'key', value: '42' },
  })
  b.dependencies.push({
    ...ref,
    id: 'api',
    kind: 'hook',
    name: 'rows',
    fields: ['key'],
    componentRefs: ['page'],
  })
  b.samples.push({
    ...ref,
    id: 'rows',
    dependencyRef: 'api',
    name: 'items',
    data: [{ key: 42 }, { key: 73 }],
  })
  b.elements[0].repeatRef = 'rows'
  validate(b, true)
  for (const edit of [
    (x) => (x.transitions[0].to = 'start'),
    (x) => (x.transitions[0].binding.value = '87'),
    (x) => delete x.elements[0].repeatRef,
    (x) => (x.transitions[0].params.key = '{{absent}}'),
    (x) => (x.transitions[0].destinationRouteRef = 'noSuchRoute'),
  ]) {
    const copy = structuredClone(b)
    edit(copy)
    assert.throws(() => validate(copy, true))
  }
})

import { allowedName } from './files.mjs'
test('auth JSX fields are readable but credential files stay excluded', () => {
  assert.ok(allowedName('src/PasswordFields.jsx'))
  assert.ok(!allowedName('PasswordFields.jsx/live.json'))
  for (const name of [
    'credentials.json',
    'password.ts',
    'secretForm.tsx',
    'credentials/Fields.jsx',
    'passwordForm.test.tsx',
  ])
    assert.ok(!allowedName(name))
})

import { accept } from './session.mjs'
import { progress } from './quality.mjs'
test('QA must cover the artifact, not just a presentational shell', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-board-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const work = path.join(root, '.work')
  fs.mkdirSync(path.join(root, 'src'))
  fs.writeFileSync(path.join(root, 'src/App.tsx'), 'sample')
  init(work, root, 'fixture')
  const b = structuredClone(sample)
  b.states[0].status = b.screens[0].status = 'reconstructed'
  b.transitions[0].status = 'source'
  b.transitions[0].to = 'start'
  b.elements[0].text = '/'
  assert.equal(progress(b)[0].stage, 'blocked')
  b.elements[0].text = 'toggle'
  b.routes.push({ ...ref, id: 'other', path: '/other' })
  assert.equal(progress(b)[1].stage, 'pending')
  b.routes.pop()
  write(path.join(work, 'units/page.json'), { id: 'page', files: [], dependsOn: [], ...b })
  execFileSync(process.execPath, [
    fileURLToPath(new URL('files.mjs', import.meta.url)),
    work,
    'read',
    'src/App.tsx',
  ])
  finish(work)
  const { htmlHash, boardHash } = inspect(work)
  const receipt = {
    htmlHash,
    boardHash,
    tool: 'Playwright MCP',
    reviewer: 'test fixture',
    pages: [
      {
        routeRef: 'route',
        jsx: true,
        children: true,
        lists: true,
        styles: true,
        actions: true,
        conditions: true,
        desktop: true,
        mobile: false,
        evidence: 'test fixture',
      },
    ],
  }
  assert.throws(() => accept(work, receipt))
  receipt.pages[0].mobile = true
  assert.throws(() => accept(work, { ...receipt, htmlHash: 'old' }))
  accept(work, receipt)
  assert.equal(inspect(work).pages[0].stage, 'verified')
  assert.equal(fs.existsSync(path.join(work, 'storyboard.html')), true)
  fs.appendFileSync(path.join(work, 'storyboard.html'), 'changed')
  assert.equal(inspect(work).hit, false)
  assert.equal(inspect(work).draftHit, true)
  finish(work)
  assert.equal(inspect(work).hit, true)
  fs.appendFileSync(path.join(root, 'src/App.tsx'), '!')
  assert.equal(inspect(work).hit, false)
})

test('ambiguous links on repeated controls cannot pass quality review', () => {
  const b = structuredClone(sample)
  b.states[0].status = b.screens[0].status = 'sample'
  b.samples.push({ ...ref, id: 'rows', name: 'rows', dependencyRef: 'api', data: [{ key: 1 }, { key: 2 }] })
  b.elements[0].repeatRef = 'rows'
  Object.assign(b.transitions[0], { status: 'source', to: 'start', query: { id: '1' } })
  assert.ok(progress(b)[0].issues.some((i) => i.startsWith('unbound-row')))
  for (let value of ['1', '2'])
    b.transitions.push({
      ...b.transitions[0],
      id: 'next' + value,
      query: { id: '{{key}}' },
      binding: { sampleRef: 'rows', key: 'key', value },
    })
  assert.equal(progress(b)[0].stage, 'blocked')
  b.transitions.shift()
  assert.equal(progress(b)[0].stage, 'visualized')
})

test('bound style changes reassemble the draft without reanalyzing actions or reusing old verification', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'design-cache-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const work = path.join(root, '.work')
  fs.mkdirSync(path.join(root, 'src'))
  fs.writeFileSync(path.join(root, 'src/App.tsx'), 'export const Page=()=> <button/>')
  fs.writeFileSync(path.join(root, 'theme.css'), '.btn{color:#123}')
  init(work, root, 'Codex')
  const u = structuredClone(sample)
  u.sources.push({ id: 'theme', file: 'theme.css', line: 1 })
  u.elements[0].sourceRefs = ['src', 'theme']
  u.elements[0].visual = { classes: 'btn', sheets: ['theme'] }
  write(path.join(work, 'units/page.json'), { id: 'page', files: [], dependsOn: [], ...u })
  const reader = fileURLToPath(new URL('files.mjs', import.meta.url))
  for (const name of ['src/App.tsx', 'theme.css'])
    execFileSync(process.execPath, [reader, work, 'read', name])
  const old = finish(work)
  assert.equal(old.elements[0].computed.style.color, '#123')
  fs.writeFileSync(path.join(root, 'theme.css'), '.btn{color:#456}')
  let report = inspect(work)
  assert.equal(report.draftHit, false)
  assert.equal(report.designOnly, true)
  assert.deepEqual(report.stale, [])
  const result = finish(work)
  assert.equal(result.elements[0].computed.style.color, '#456')
  assert.deepEqual(old.transitions, result.transitions)
  assert.equal(inspect(work).draftHit, true)
  assert.equal(inspect(work).hit, false)
  fs.appendFileSync(path.join(root, 'src/App.tsx'), '// new jsx')
  assert.equal(inspect(work).designOnly, false)
  assert.deepEqual(inspect(work).stale, ['page'])
  execFileSync(process.execPath, [reader, work, 'read', 'src/App.tsx'])
  stage(work, 'page')
  assert.equal(finish(work).elements[0].computed.style.color, '#456')
})

test('an indirect change cannot reuse a checkpoint from an older import', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'direct-import-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const work = path.join(root, '.work')
  fs.mkdirSync(path.join(root, 'src'))
  fs.writeFileSync(path.join(root, 'src/App.tsx'), "import {load} from './load'; export function App(){return load()}")
  const helper = path.join(root, 'src/load.ts')
  fs.writeFileSync(helper, 'export const load = () => 1')
  init(work, root, 'Codex')
  const u = structuredClone(sample)
  u.routes[0].sourceRefs = ['routeLine']
  fs.writeFileSync(path.join(root, 'router.tsx'), 'export default App')
  u.sources.push({id:'routeLine', file:'router.tsx', line:1})
  write(path.join(work, 'units/page.json'), {id:'page', files:[], dependsOn:[], ...u})
  const reader = fileURLToPath(new URL('files.mjs', import.meta.url))
  execFileSync(process.execPath, [reader, work, 'read', 'src/App.tsx','router.tsx'])
  stage(work,'page')
  finish(work)
  const draftFile = path.join(work, 'draft.json')
  const oldDraft = JSON.parse(fs.readFileSync(draftFile))
  delete oldDraft.index
  write(draftFile, oldDraft)
  assert.equal(inspect(work).needsIndex,true)
  finish(work)
  assert.equal(inspect(work).needsIndex,false)
  fs.writeFileSync(helper, 'export const load = () => 2')
  assert.deepEqual(inspect(work).stale,['page'])
  assert.throws(() => finish(work), /stage/)
})

test('page evidence in the inventory does not invalidate a sibling page', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scope-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const work = path.join(root, '.work')
  fs.mkdirSync(path.join(root, 'src'))
  fs.writeFileSync(path.join(root, 'src/App.tsx'), 'export function Page(){return null}')
  fs.writeFileSync(path.join(root, 'router.tsx'), 'export default Page')
  init(work, root, 'Codex')
  const {project, screens, routes, ...body} = structuredClone(sample)
  routes[0].sourceRefs = ['indexRef']
  write(path.join(work,'units/inventory.json'), {id:'inventory', project, files:[],dependsOn:[], screens,routes,
    sources:[{id:'indexRef',file:'router.tsx',line:1}]})
  write(path.join(work,'units/page.json'), {id:'page',files:[],dependsOn:['inventory'],...body})
  write(path.join(work,'units/sibling.json'), {id:'sibling',files:['router.tsx'],dependsOn:['inventory']})
  execFileSync(process.execPath,[fileURLToPath(new URL('files.mjs',import.meta.url)),work,'read','src/App.tsx','router.tsx'])
  finish(work)
  fs.appendFileSync(path.join(root,'src/App.tsx'),' // update')
  assert.deepEqual(inspect(work).stale,['page'])
  fs.writeFileSync(path.join(root,'theme.css'), 'div{}')
  assert.deepEqual(inspect(work).stale,['page'])
})

test('explicit upstream dependencies must exist and point to data, never an element', () => {
  const b = structuredClone(sample)
  b.dependencies = [
    { ...ref,id:'query',kind:'API',name:'GET /items',fields:['item'],componentRefs:['page'] },
    { ...ref,id:'filtered',kind:'Hook',name:'useItems',fields:['item'],componentRefs:['page'],upstreamRefs:['query'],status:'source' },
  ]
  validate(b,true)
  b.dependencies[1].status = 'unknown'
  assert.throws(() => validate(b,true), /Missing reason/)
  b.dependencies[1].reason = 'The active provider depends on the runtime'
  validate(b,true)
  for (const id of ['unknown','open','filtered']) {
    b.dependencies[1].upstreamRefs = [id]
    assert.throws(() => validate(b,true))
  }
})

test('offline presentation accepts literal visibility states without accepting arbitrary CSS', async () => {
  const { isSafeStyle } = await import('./safe.mjs')
  for (const v of ['hidden', 'visible', 'collapse']) assert.equal(isSafeStyle('visibility',v),true)
  for (const v of ['inherit', 'visible!important', 'url(https://example.invalid)', 'var(--private)'])
    assert.equal(isSafeStyle('visibility',v),false)
})
