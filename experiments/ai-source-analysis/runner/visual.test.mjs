import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isSafeStyle } from './safe.mjs'
test('retain glass and typography, reject external CSS, escaping and script vectors', () => {
  assert.ok(isSafeStyle('transform','translateX(calc(-126% + 0px)) translateY(6%) rotateZ(-8deg) rotateY(12deg) scale(.84)'))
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

test('cited JSX imports resolve module classes, nested CSS, tokens, font and background without executing the app', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'design-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'assets'))
  fs.writeFileSync(
    path.join(root, 'Card.tsx'),
    `import styles from './card.module.css';throw Error('do not execute')`,
  )
  fs.writeFileSync(
    path.join(root, 'card.module.css'),
    `@import "./tokens.css";.title[data-selected="yes"]{color:var(--ink);font-family:"Sample";background-image:url('./assets/art.png')}`,
  )
  fs.writeFileSync(
    path.join(root, 'tokens.css'),
    `:root{--ink:#123456}@font-face{font-family:Sample;src:url(./assets/type.woff2)}`,
  )
  fs.writeFileSync(path.join(root, 'assets/art.png'), Buffer.from('89504e470d0a1a0a', 'hex'))
  fs.writeFileSync(path.join(root, 'assets/type.woff2'), 'wOF2')
  const e = {
    id: 'title',
    tag: 'span',
    sourceRefs: ['card'],
    visual: { sourceRef: 'card', classes: 'styles.title', dataAttrs: { 'data-selected': 'yes' } },
  }
  const b = {
    project: { width: 390, height: 844 },
    sources: [{ id: 'card', file: 'Card.tsx' }],
    elements: [e],
    assets: [],
  }
  prepareVisuals(root, b)
  assert.equal(e.computed.style.color, '#123456')
  assert.equal(e.computed.classes, 'title')
  assert.ok(e.backgroundRef)
  assert.equal(b.design.fonts.length, 1)
  assert.equal(b.assets.length, 2)
  assert.ok(
    b.design.resources.some((r) => r.file === 'tokens.css' && r.importer === 'card.module.css' && r.hash),
  )
  assert.ok(e.computed.tokens.includes('--ink'))
  fs.writeFileSync(
    path.join(root, 'tokens.css'),
    `@import "https://invalid.example/unsafe.css";:root{--ink:#222}`,
  )
  prepareVisuals(root, b)
  assert.ok(b.design.resources.some((r) => r.status === 'failed' && r.reason))
  assert.equal(JSON.stringify(b.design).includes('invalid.example'), false)
  assert.equal(b.assets.length, 1)
  assert.equal(e.computed.style.color, '#222')
})

test('entry imports local packages once, use exported CSS and confine referenced fonts', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'css-package-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'node_modules', '@local', 'kit')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(root, 'entry.tsx'),
    "import '@local/kit/theme.css';import './base.css';createRoot(node)",
  )
  fs.writeFileSync(path.join(root, 'base.css'), '.button{font-family:Sample}')
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ exports: { './theme.css': './pack.css' } }),
  )
  fs.writeFileSync(
    path.join(dir, 'pack.css'),
    '@font-face{font-family:Sample;src:url(font.woff2)}.button{border-radius:11px}',
  )
  fs.writeFileSync(path.join(dir, 'font.woff2'), 'wOF2')
  const board = {
    assets: [],
    sources: [
      { id: 'entry', file: 'entry.tsx' },
      { id: 'base', file: 'base.css' },
    ],
    elements: [
      { id: 'el', tag: 'button', sourceRefs: ['base'], visual: { classes: 'button', sheets: ['base'] } },
    ],
  }
  prepareVisuals(root, board)
  assert.equal(board.design.fonts.length, 1)
  assert.equal(board.elements[0].computed.style.borderRadius, '11px')
  fs.unlinkSync(path.join(dir, 'font.woff2'))
  fs.symlinkSync(path.join(root, 'private.woff2'), path.join(dir, 'font.woff2'))
  fs.writeFileSync(path.join(root, 'private.woff2'), 'wOF2')
  prepareVisuals(root, board)
  assert.equal(board.design.fonts.length, 0)
  assert.equal(board.assets.length, 0)
  assert.match(board.elements[0].computed.issue, /font/)
})

test('automatic resources exclude user files and report failed subsets once per host', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'private-assets-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'public/users'), { recursive: true })
  fs.writeFileSync(path.join(root, 'public/users/42.png'), Buffer.from('89504e470d0a1a0a', 'hex'))
  fs.writeFileSync(
    path.join(root, 'base.css'),
    '.person{background:url(/users/42.png);font-family:Sample}' +
      '@font-face{font-family:Sample;src:url(missing.woff2)}'.repeat(120),
  )
  const board = {
    sources: [{ id: 'base', file: 'base.css' }],
    assets: [],
    elements: [
      { id: 'el', tag: 'button', sourceRefs: ['base'], visual: { classes: 'person', sheets: ['base'] } },
    ],
  }
  prepareVisuals(root, board)
  assert.equal(board.assets.length, 0)
  assert.equal(board.elements[0].computed.issue, 'background 미확인 · font 미확인')
})

test('nested text inherits the rendered parent size instead of the root fallback; SCSS backgrounds use quoted local paths', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nested-text-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'assets'))
  fs.writeFileSync(path.join(root, 'assets/hero image.png'), Buffer.from('89504e470d0a1a0a', 'hex'))
  fs.writeFileSync(
    path.join(root, 'base.scss'),
    `$size: 16px;:root{font-size:#{$size}}.header{background:url("assets/hero image.png")}`,
  )
  const board = {
    sources: [{ id: 'base', file: 'base.scss' }],
    assets: [],
    elements: [
      {
        id: 'el',
        tag: 'div',
        sourceRefs: ['base'],
        children: ['txt'],
        style: { fontSize: '48px' },
        visual: { classes: 'header', sheets: ['base'] },
      },
      { id: 'txt', tag: 'span', sourceRefs: ['base'], visual: { sheets: ['base'] } },
    ],
  }
  prepareVisuals(root, board)
  assert.equal(board.elements[0].computed.style.fontSize, '16px')
  assert.ok(board.elements[0].backgroundRef)
  assert.equal(board.elements[1].computed.style.fontSize, undefined)
})

test('a referenced TS project resolves a fragment logo and turns its same-instance clip into checked geometry', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fragment-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({ references: [{ path: './tsconfig.ui.json' }] }),
  )
  fs.writeFileSync(
    path.join(root, 'tsconfig.ui.json'),
    JSON.stringify({ compilerOptions: { paths: { '@/*': ['./ui/*'] } } }),
  )
  fs.mkdirSync(path.join(root, 'ui'))
  const snippet =
    "import {useId} from 'react'; export default function Mark(){const cut=useId(); return <><clipPath id={cut}><path d='M0 0H10V10Z'/></clipPath><circle clipPath={`url(#${cut})`} cx='3' cy='3' r='2'/></>}"
  const target = path.join(root, 'ui/Mark.tsx')
  fs.writeFileSync(target, snippet)
  fs.writeFileSync(
    path.join(root, 'App.tsx'),
    "import Logo from '@/Mark'; const card=<svg viewBox='0 0 12 12'><Logo/></svg>",
  )
  const board = {
    elements: [{ id: 'logo', tag: 'img', sourceRefs: ['host'], visual: { icon: 'svg@1' } }],
    assets: [],
    sources: [{ file: 'App.tsx', id: 'host' }],
  }
  prepareVisuals(root, board)
  assert.equal(board.assets[0].vector.children[0].attrs['clip-path'], 'path("M0 0H10V10Z")')
  fs.writeFileSync(target, snippet.replace('M0 0H10V10Z', 'url(https://example.org)'))
  prepareVisuals(root, board)
  assert.equal(board.assets.length, 0)
})

test('a package stylesheet cannot traverse into a nested dependency', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nested-package-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'node_modules', 'ui')
  fs.mkdirSync(path.join(dir, 'node_modules/hidden'), { recursive: true })
  fs.writeFileSync(path.join(root, 'App.tsx'), "import 'ui/kit.css'")
  fs.writeFileSync(path.join(dir, 'package.json'), '{}')
  fs.writeFileSync(
    path.join(dir, 'kit.css'),
    "@import './base.css';@import './node_modules/hidden/extra.css';",
  )
  fs.writeFileSync(path.join(dir, 'base.css'), '.btn{color:red}')
  fs.writeFileSync(path.join(dir, 'node_modules/hidden/extra.css'), '.btn{color:green}')
  const board = {
    elements: [{ id: 'btn', tag: 'button', sourceRefs: ['src'], visual: { classes: 'btn' } }],
    assets: [],
    sources: [{ file: 'App.tsx', id: 'src' }],
  }
  prepareVisuals(root, board)
  assert.equal(board.elements[0].computed.style.color, 'red')
  assert.ok(board.design.resources.some((r) => r.reason === 'Invalid package CSS'))
})

test('relative SCSS partials bind only where imported and refresh when the token changes', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'visual-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root,'ui'))
  const palette = path.join(root,'_palette.scss')
  fs.writeFileSync(palette, '$ink:#124578;')
  fs.writeFileSync(path.join(root,'ui/links.scss'), '@import "../palette"; .social i {background-color:$ink;}')
  fs.writeFileSync(path.join(root,'other.scss'), '.social i {color:$ink;}')
  const inspect = () => {
    const board = {
      project:{width:1200,height:800},assets:[],
      sources:[{id:'links',file:'ui/links.scss'},{id:'other',file:'other.scss'}],
      elements:[{id:'icon',tag:'i',sourceRefs:['links','other'],visual:{sheets:['links','other'],ancestors:['social']}}],
    }
    prepareVisuals(root,board)
    return board
  }
  const result = inspect()
  assert.equal(result.elements[0].computed.style.backgroundColor,'#124578')
  assert.equal(result.elements[0].computed.style.color,undefined)
  assert.ok(result.design.resources.some(r=>r.file==='_palette.scss' && r.importer==='ui/links.scss' && r.status==='loaded'))
  fs.writeFileSync(palette, '$ink:#112233;')
  assert.equal(inspect().elements[0].computed.style.backgroundColor,'#112233')
  fs.writeFileSync(path.join(root,'palette.scss'),'$ink:#222222;')
  assert.match(inspect().elements[0].computed.issue,/CSS/)
})

test('local images passed via props require an exact cited static require and respect asset restrictions', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'images-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const folder of ['ui', 'assets', 'assets/users']) fs.mkdirSync(path.join(root, folder))
  fs.writeFileSync(path.join(root, 'ui/Card.jsx'), 'const card = <img src={item.picture}/>;')
  fs.writeFileSync(path.join(root, 'catalog.js'), [
    'throw Error("do not execute");',
    'const a = {picture:require("./assets/book.png")};',
    '// require("./assets/fake.png")',
    'const b = require("./assets/users/photo.png");',
  ].join('\n'))
  for (const img of ['book', 'fake', 'users/photo'])
    fs.writeFileSync(path.join(root, 'assets', img + '.png'), Buffer.from('89504e470d0a1a0a', 'hex'))
  const board = {
    sources: [
      { id: 'card', file: 'ui/Card.jsx', line: 1 },
      { id: 'items', file: 'catalog.js', line: 2, end: 4 },
      { id: 'other', file: 'catalog.js', line: 1 },
    ],
    assets: [],
    elements: [['book','items'],['book','other'],['fake','items'],['users/photo','items']].map(([name, ref], i) => ({
      id:'img'+i, tag:'img', sourceRefs:['card',ref],
      visual:{sourceRef:'card',image:'../assets/'+name+'.png'},
    })),
  }
  const result = prepareVisuals(root, board)
  assert.ok(board.elements[0].assetRef)
  assert.deepEqual(result.issues.map(r => r.element), ['img1','img2','img3'])
  assert.deepEqual(board.design.resources.find(r=>r.status==='loaded').dependencies.map(r=>r.file),
    ['ui/Card.jsx','catalog.js','assets/book.png'])
})

test('resolved ancestors and target viewport control the original CSS independently', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'devices-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  fs.writeFileSync(path.join(root,'ui.css'),'.panel {--gap:8px} .panel .row { display:flex; gap:var(--gap) } @media (min-width:800px){.panel .row {display:grid}}')
  const board = {project:{width:1100,height:750,devices:{viewports:{mobile:{width:360,height:740},desktop:{width:1100,height:750}}}},
    sources:[{id:'src',file:'ui.css'}],assets:[],elements:['panel','row'].map(id=>({
      id,tag:'div',sourceRefs:['src'],visual:{classes:id,sheets:['src']},children:id==='panel'?['row']:[]
    }))}
  prepareVisuals(root,board)
  const row=board.elements[1]
  assert.equal(row.computed.style.display,'grid')
  assert.equal(row.variants.mobile.computed.style.display,'flex')
  assert.equal(row.variants.mobile.computed.style.gap,'8px')
})

test('an explicitly cited package import styles classless adjacent controls without reading other imports', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'package-import-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, 'entry.js'), "import 'ui/base.css'\nimport 'other/unused.css'\n")
  fs.writeFileSync(path.join(root, 'shell.js'), 'export function Panel(){}')
  const board = {
    sources: [{id:'site',file:'shell.js',line:1}, {id:'sheet',file:'entry.js',line:1}],
    assets: [], elements: [
      {id:'panel',tag:'section',sourceRefs:['site','sheet'],visual:{sourceRef:'site',sheets:['sheet'],classes:'panel'},children:['wrap']},
      {id:'wrap',tag:'span',sourceRefs:['site'],children:['check','control']},
      {id:'check',tag:'input',sourceRefs:['site','sheet'],visual:{sourceRef:'site',sheets:['sheet'],classes:'choice'}},
      {id:'control',tag:'label',sourceRefs:['site']},
    ],
  }
  prepareVisuals(root, board)
  assert.ok(board.design.resources.some(r=>r.reason==='Local package not installed'))
  const dir = path.join(root, 'node_modules/ui')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir,'package.json'), '{}')
  fs.writeFileSync(path.join(dir,'base.css'), '.panel span .choice + label { width:42px } .choice+label:before {content:"OK"}')
  assert.deepEqual(prepareVisuals(root,board).issues,[])
  const label = board.elements.at(-1)
  assert.equal(label.computed.style.width, '42px')
  assert.equal(label.computed.before.text, 'OK')
  assert.deepEqual(label.sourceRefs, ['site'])
  board.elements[1].children.reverse()
  prepareVisuals(root, board)
  assert.equal(label.computed.style.width, undefined)
})

test('cited bare style entries use a local CSS manifest field without running loaders or fetching remote CSS', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'package-entry-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, 'entry.js'), "import '@kit/skin'\nimport 'https://external.invalid/style.css'\n")
  const dir = path.join(root,'node_modules/@kit/skin')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir,'package.json'), JSON.stringify({style:'./skin.css'}))
  fs.writeFileSync(path.join(dir,'skin.css'), '.pane{padding:3px;background:url("https://external.invalid/image.png")}')
  const board = {
    sources:[{id:'dep',file:'entry.js',line:1, end:2}],
    assets:[],elements:[{id:'item',tag:'div',sourceRefs:['dep'],visual:{classes:'pane',sheets:['dep']}}],
  }
  prepareVisuals(root,board)
  assert.deepEqual(board.elements[0].computed.style, {padding:'3px'})
  assert.ok(board.design.resources.some(r => r.reason === 'External stylesheet required'))
  fs.writeFileSync(path.join(dir,'package.json'), JSON.stringify({style:'../../other.css'}))
  prepareVisuals(root,board)
  assert.equal(board.elements[0].computed.style.padding, undefined)
  assert.ok(!board.design.resources.some(r => r.status === 'loaded'))
})

test('only the mounted root receives a safe, device-specific package body style', async (t) => {
  const { checkPresentation } = await import('./safe.mjs')
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'css-body-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'node_modules/theme')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(root, 'index.js'), "import 'theme/layout.css'")
  fs.writeFileSync(path.join(dir, 'package.json'), '{}')
  fs.writeFileSync(path.join(dir, 'layout.css'), `
    body { max-width: 560px; margin: 0 auto; background-image:url(https://external.invalid/x) }
    @media (min-width:800px) { body { max-width: 800px } }
    .panel { margin: 20px }
  `)
  const board = {
    project: { width: 380, height: 844, devices: { viewports: { desktop: { width: 900, height: 800 } } } },
    sources: [{ id:'sheet', file:'index.js', line:1 }],
    styles: [], assets: [], states: [{ rootRef: 'host' }],
    elements: ['host','inner'].map(id => ({
      id, tag:'div', sourceRefs:['sheet'], visual:{ classes:'panel', sheets:['sheet'] },
      children: id === 'host' ? ['inner'] : [],
    })),
  }
  prepareVisuals(root, board)
  const [host, inner] = board.elements
  assert.deepEqual(host.computed.bodyStyle, {maxWidth:'560px', margin:'0 auto'})
  assert.equal(host.computed.style.margin, '20px')
  assert.equal(host.variants.desktop.computed.bodyStyle.maxWidth, '800px')
  assert.equal(inner.computed.bodyStyle, undefined)
  host.computed.bodyStyle.background = 'url(https://external.invalid/y)'
  assert.throws(() => checkPresentation(board), /Unsafe/)
})
