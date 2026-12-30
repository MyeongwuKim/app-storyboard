import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isSafeStyle } from './safe.mjs'
test('retain glass and typography, reject external CSS, escaping and script vectors', () => {
  assert.ok(isSafeStyle('backdropFilter', 'blur(12px) saturate(1.4)'))
  assert.ok(isSafeStyle('boxShadow', '0 3px 8px color-mix(in srgb, #333 25%, transparent)'))
  for (const value of [
    'url(https://external.test)',
    'image-set("a" 2x)',
    'u\\rl(x)',
    'paint(remote)',
    'var(--sender)',
    '1; color:red',
  ])
    assert.equal(isSafeStyle('backgroundImage', value), false)
  assert.equal(isSafeStyle('position', 'fixed'), false)
})

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { prepareVisuals } from './visual.mjs'
test('static style and icon use only bounded source assets, with no evaluation or cross-project leakage', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'visual-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(
    path.join(root, 'Page.tsx'),
    'import Mark from "./mark.svg"; throw Error("not executable")',
  )
  fs.writeFileSync(
    path.join(root, 'mark.svg'),
    '<svg viewBox="0 0 10 10"><path d="M1 1L8 8" stroke="currentColor"/></svg>',
  )
  fs.writeFileSync(path.join(root, 'ui.css'), '.brand { width:19px; color:#ddd; }')
  const draft = () => ({
    project: { width: 390, height: 844 },
    sources: [
      { id: 'src', file: 'Page.tsx' },
      { id: 'sheet', file: 'ui.css' },
    ],
    assets: [],
    elements: ['a', 'b'].map((id) => ({
      id,
      sourceRefs: ['src', 'sheet'],
      tag: 'img',
      visual: { classes: 'brand', sheets: ['sheet'], icon: 'Mark', sourceRef: 'src' },
    })),
  })
  const board = draft()
  prepareVisuals(root, board)
  assert.equal(board.assets.length, 1)
  assert.equal(board.elements[0].assetRef, board.elements[1].assetRef)
  assert.equal(board.elements[0].computed.style.width, '19px')
  assert.equal(board.assets[0].vector.children[0].attrs.stroke, 'currentColor')
  assert.ok(prepareVisuals(root, draft()).hits > 0)
  fs.writeFileSync(path.join(root, 'ui.css'), '.brand { width:24px }')
  const next = draft()
  prepareVisuals(root, next)
  assert.equal(next.elements[0].computed.style.width, '24px')
  fs.writeFileSync(path.join(root, 'mark.svg'), '<svg onload="alert(1)"><script/></svg>')
  const bad = draft()
  prepareVisuals(root, bad)
  assert.equal(bad.assets.length, 0)
  assert.ok(bad.elements[0].computed.issue)
})
test('raster and font references require exact, non-comment declarations and follow alias changes', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'resource-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const name of ['one', 'two']) {
    fs.mkdirSync(path.join(root, 'assets', name), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'assets', name, 'mark.png'),
      Buffer.from('89504e470d0a1a0a' + (name === 'one' ? '01' : '02'), 'hex'),
    )
  }
  const alias = (x) =>
    fs.writeFileSync(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { paths: { '@/*': ['assets/' + x + '/*'] } } }),
    )
  fs.writeFileSync(path.join(root, 'Page.tsx'), 'import Mark from "@/mark.png"; // ./assets/one/mark.png')
  fs.writeFileSync(path.join(root, 'assets/theme.css'), '@font-face{src:url(type.woff2)}')
  fs.writeFileSync(path.join(root, 'assets/type.woff2'), 'wOF2')
  const b = {
    sources: [
      { id: 'p', file: 'Page.tsx' },
      { id: 's', file: 'assets/theme.css' },
    ],
    assets: [],
    elements: [
      { id: 'pic', sourceRefs: ['p'], visual: { image: 'Mark' } },
      { id: 'css', sourceRefs: ['s'], visual: { font: 'type.woff2' } },
      { id: 'no', sourceRefs: ['p'], visual: { image: './assets/one/mark.png' } },
    ],
  }
  alias('one')
  const result = prepareVisuals(root, b)
  assert.deepEqual(result.issues, [{ element: 'no', type: 'image' }])
  const id = b.elements[0].assetRef
  assert.ok(id && b.elements[1].fontRef)
  alias('two')
  prepareVisuals(root, b)
  assert.notEqual(b.elements[0].assetRef, id)
  const old = path.join(root, 'assets/two/mark.png')
  fs.unlinkSync(old)
  fs.symlinkSync(path.join(root, 'assets/one/mark.png'), old)
  prepareVisuals(root, b)
  assert.equal(b.elements[0].assetRef, undefined)
})
