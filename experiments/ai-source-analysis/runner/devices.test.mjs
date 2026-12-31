import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { detectDevices, deviceHints } from './devices.mjs'

function fixture(t, files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'devices-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), body)
  }
  return root
}
const board = {
  project: { width: 1280, height: 900 },
  sources: [{ file: 'web/Layout.tsx' }, { file: 'web/style.css' }],
}

test('a bundled mobile webview keeps its desktop web layout available', t => {
  const root = fixture(t, {
    'apps/shell/package.json': '{"dependencies":{"react-native-webview":"1"},"scripts":{"bundle:web":"bundle"}}',
    'web/Layout.tsx': '<MobileTabBar className="md:hidden"/><aside className="hidden md:flex"/>',
    'README.md': '모바일 앱. private token abc',
  })
  const profile = detectDevices(root, board)
  assert.equal(profile.type, 'hybrid')
  assert.equal(profile.default, 'mobile')
  assert.deepEqual(profile.supported, ['mobile', 'desktop'])
  assert.deepEqual(profile.viewports.desktop, board.project)
  assert.equal(profile.viewports.mobile.width, 390)
  assert.match(profile.environment, /WebView/)
  assert.ok(profile.differences.length)
  assert.ok(Array.isArray(profile.unknowns))
  assert.ok(profile.references.some(ref => ref.file === 'web/Layout.tsx' && ref.line === 1))
  assert.doesNotMatch(JSON.stringify(profile), /private token/)
})

test('a responsive desktop site is not a mobile app because of another workspace', t => {
  const root = fixture(t, {
    'other/package.json': '{"dependencies":{"react-native-webview":"1"}}',
    'web/style.css': '\n\n@media (max-width: 48rem) { .columns {display:block} }',
    'web/Layout.tsx': '<aside className="sidebar"/>',
  })
  const result = detectDevices(root, board)
  assert.equal(result.type, 'responsive')
  assert.equal(result.default, 'desktop')
  assert.equal(result.supported.length, 2)
  assert.ok(result.references.some(ref => ref.file === 'web/style.css' && ref.line === 3))
})

test('no device evidence retains original viewport and ignores symlinked evidence', t => {
  const external = fixture(t, { 'README.md': 'Mobile-first app', 'style.css': '@media (max-width: 768px) {}' })
  const root = fixture(t, { 'package.json': '{' })
  fs.symlinkSync(external, path.join(root, 'web'))
  fs.symlinkSync(path.join(external, 'README.md'), path.join(root, 'README.md'))
  const result = detectDevices(root, board)
  assert.equal(result.type, 'unknown')
  assert.equal(result.confidence, 'low')
  assert.equal(result.default, 'desktop')
  assert.deepEqual(result.viewports.desktop, board.project)
  assert.deepEqual(result.references, [])
  assert.ok(result.unknowns.length)
})

test('host and web layouts are corroborated without sharing raw project docs with the provider', t => {
  const root = fixture(t, {
    'package.json': '{"scripts":{"native:prepare:web":"node sync"}}',
    'wrapper/package.json': '{"dependencies":{"react-native-webview":"2"}}',
    'wrapper/README.md': 'Mobile app. Do not transmit private details.',
    'web/Layout.tsx': '<BottomNavigation/>',
  })
  assert.deepEqual(deviceHints(root).sort(), ['네이티브 웹 동기화', '앱 또는 WebView 문서', 'WebView 의존성'].sort())
  const result = detectDevices(root, board)
  assert.equal(result.type, 'hybrid')
  assert.equal(result.default, 'mobile')
})

test('desktop app manifests override a previously chosen phone viewport', t => {
  const root = fixture(t, { 'package.json': '{"devDependencies":{"electron":"1"}}' })
  const result = detectDevices(root, { project: {width:390, height:844} })
  assert.equal(result.type, 'desktop-web')
  assert.equal(result.default, 'desktop')
})
