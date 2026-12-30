import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { checkVector, readVector } from './vectors.mjs'

const line = { tag: 'path', attrs: { d: 'M2 3L10 2.1z' } }
const icon = { viewBox: '0 0 24 24', attrs: { stroke: 'currentColor' }, children: [line] }

test('the renderer accepts only bounded geometry and inert SVG attributes', () => {
  checkVector(icon)
  let deep = line
  for (let n = 0; n < 32; n++) deep = { tag: 'g', attrs: {}, children: [deep] }
  for (const change of [
    { viewBox: '0 0 24 0' },
    { viewBox: '0 0 1e500 10' },
    { src: 'x' },
    { attrs: { onload: 'alert(1)' } },
    { attrs: { fill: 'url(https://example.org)' } },
    { attrs: { style: 'display:block' } },
    { attrs: { 'stroke-width': 1 } },
    { children: [] },
    { children: [deep] },
    { children: Array(500).fill(line) },
    { children: [{ ...line, tag: 'script' }] },
    { children: [{ ...line, children: [line] }] },
    { children: [{ ...line, attrs: { d: 'M0 0L1 1e999' } }] },
    { children: [{ ...line, attrs: { d: 'M0 0L1' } }] },
    { children: [{ ...line, attrs: { d: 'M0 0' + 'l1 1'.repeat(20000) } }] },
    { children: [{ tag: 'use', attrs: { href: '#x' } }] },
  ])
    assert.throws(() => checkVector({ ...icon, ...change }))
})

function fixture(t, sources) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vectors-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const root = path.join(dir, 'repo')
  for (const [file, body] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), body)
  }
  return { root, read: (binding) => readVector(root, 'src/App.tsx', binding) }
}

test('relative imports, local components and sprite fragments stay inside the source tree', (t) => {
  const svg = '<svg viewBox="0 0 24 24" stroke="currentColor"><path d="M2 3L10 2.1z"/></svg>'
  const { root, read } = fixture(t, {
    'src/App.tsx': `import Logo from './Logo'
      import Mark from './mark.svg'
      import Bad from './bad.svg'
      import Outside from '../../outside.svg'
      import Linked from './link.svg'
      const Sprite = () => <svg><use href="./icons.svg#mark" /></svg>
      function Local() { return (${svg}) }
      throw Error("must not run")`,
    'src/Logo.tsx': `export default () => ${svg}`,
    'src/mark.svg': svg,
    'src/unrelated.svg': svg,
    'src/icons.svg':
      '<svg><symbol id="mark" viewBox="0 0 24 24" stroke="currentColor"><path d="M2 3L10 2.1z"/></symbol></svg>',
    'src/bad.svg': svg.replace('<path', '<path onClick="run()"'),
    '../outside.svg': svg,
  })
  fs.symlinkSync('../../outside.svg', path.join(root, 'src/link.svg'))
  for (const binding of ['Local', 'Logo', 'Mark', './mark.svg', './icons.svg#mark']) {
    assert.deepEqual(read(binding).vector, icon)
  }
  assert.deepEqual(read('Mark').files, ['src/App.tsx', 'src/mark.svg'])
  for (const binding of [
    './link.svg',
    '../../outside.svg',
    './bad.svg',
    './icons.svg#missing',
    './unrelated.svg',
    'Missing',
  ]) {
    assert.throws(() => read(binding))
  }
})

test('aliased Lucide exports read only installed literals and include license and evidence', (t) => {
  const pkg = 'node_modules/.pnpm/lucide/node_modules/lucide-react'
  const { root, read } = fixture(t, {
    'src/App.tsx': "import { FlagIcon as Logo, Unsafe } from 'lucide-react'",
    [pkg + '/LICENSE']: 'ISC License',
    [pkg + '/dist/esm/lucide-react.mjs']: `
       export { default as FlagIcon } from './icons/flag.mjs'
       export { default as Unsafe } from './icons/unsafe.mjs'`,
    [pkg + '/dist/esm/icons/flag.mjs']: `
       throw Error('must not run')
       const __iconNode = [['path', { d: 'M2 3L10 2.1z', key: 'k' }]]
       const Flag = createLucideIcon('flag', __iconNode)`,
    [pkg + '/dist/esm/icons/unsafe.mjs']:
      "const Unsafe = createLucideIcon('unsafe', [['path',{ d: run() }]])",
  })
  fs.symlinkSync('.pnpm/lucide/node_modules/lucide-react', path.join(root, 'node_modules/lucide-react'))
  const { vector, files, notice } = read('Logo')
  assert.deepEqual(vector.children, [line])
  assert.equal(vector.attrs['stroke-width'], '2')
  assert.ok(files.includes('node_modules/lucide-react/dist/esm/icons/flag.mjs'))
  assert.equal(notice, 'ISC License')
  assert.throws(() => read('Unsafe'), /dynamic/)
})

test('react-icons reads only the selected GenIcon function and refuses external modules', (t) => {
  const module = 'node_modules/react-icons/fi/index.mjs'
  const source = `export function FiLogo(props) {
    return GenIcon({tag:"svg",attr:{viewBox:"0 0 24 24",fill:"none",stroke:"currentColor"},
      child:[{tag:"path",attr:{d:"M2 3L10 2.1z"},child:[]}]})(props)
  }`
  const { root, read } = fixture(t, {
    'src/App.tsx': "import { FiLogo as Logo } from 'react-icons/fi'",
    [module]: source,
    ['../' + module]: source,
  })
  assert.deepEqual(read('Logo').vector.children, [line])
  fs.symlinkSync('../../node_modules', path.join(root, 'src/node_modules'))
  assert.throws(() => read('Logo'))
})

test('Feather and Heroicons createElement bundles retain static geometry without props or events', (t) => {
  const { read } = fixture(t, {
    'src/App.tsx': `import { Trash2 as TrashIcon } from 'react-feather'
      import { MailIcon } from '@heroicons/react/24/outline'`,
    'node_modules/react-feather/dist/icons/trash-2.js': `
      const Trash2 = forwardRef(function(props, ref) {
        return React.createElement("svg", _extends({ref: ref, width:size, height:size, viewBox:"0 0 24 24",
          stroke: color, fill:"none", strokeWidth: 2}, rest),
          React.createElement("path", { d:"M2 3L10 2.1z" }))
      })`,
    'node_modules/@heroicons/react/24/outline/esm/MailIcon.js': `
      function MailIcon({title, titleId, ...props}, svgRef) {
        return React.createElement("svg", { viewBox:"0 0 24 24", stroke:"currentColor",
            "aria-labelledby":titleId, ...props, ref:svgRef },
          title ? React.createElement("title", { id:titleId }, title) : null,
          React.createElement("path", {d:"M2 3L10 2.1z"}))
      }`,
  })
  assert.deepEqual(read('TrashIcon').vector.children, [line])
  assert.equal(read('TrashIcon').vector.attrs.stroke, 'currentColor')
  assert.deepEqual(read('MailIcon').vector, icon)
})

test('static JSX dictionaries retain fragment paths and their declared stroke', (t) => {
  const { read } = fixture(t, {
    'src/App.tsx': `const draw=(kids, tint)=><svg viewBox="0 0 12 12" stroke={tint}>{kids}</svg>
 const symbols={ok:draw(<><path d="M1 1L4 3"/><circle cx="3" cy="5" r="2"/></>,"#abcdef"), bad:draw(<path d={dynamic}/>,"red")}`,
  })
  const { vector } = read('symbols.ok')
  assert.equal(vector.attrs.stroke, '#abcdef')
  assert.equal(vector.children.length, 2)
  assert.throws(() => read('symbols.bad'))
})
test('animated icon packages retain only their static geometry', (t) => {
  const { read } = fixture(t, {
    'src/App.tsx': "import {ArrowIcon as Next} from '@animateicons/react/lucide/arrow-icon'",
    'node_modules/@animateicons/react/dist/icons/lucide/arrow-icon.js':
      'import {a} from "../../chunk-A1.js";export{a as ArrowIcon}',
    'node_modules/@animateicons/react/dist/chunk-A1.js':
      'const x=n(m.svg,{width:q,viewBox:"0 0 20 20",animate:k,children:n(m.path,{d:"M0 0L1 2",variants:v})});x.displayName="ArrowIcon"',
  })
  assert.deepEqual(read('Next').vector.children, [{ tag: 'path', attrs: { d: 'M0 0L1 2' } }])
})
test('a cited wrapper instance takes its geometry only from the matching JSX location', (t) => {
  const { read } = fixture(t, {
    'src/App.tsx': `function Glyph({children,strokeWidth}){return <svg viewBox="0 0 20 20" strokeWidth={strokeWidth}>{children}</svg>}
 const item=<Glyph><path d="M0 0L4 4"/></Glyph>`,
  })
  assert.equal(read('Glyph@2').vector.children[0].attrs.d, 'M0 0L4 4')
  assert.throws(() => read('Glyph@1'))
})
test('Lucide data object export uses its declared size', (t) => {
  const { read } = fixture(t, {
    'src/App.tsx': "import { Star } from 'lucide-react'",
    'node_modules/lucide-react/dist/esm/icons/star.js':
      "const data={name:'star',size:20,node:[['path',{d:'M0 0L2 2'}]]};const Star=createLucideIcon(data)",
  })
  assert.equal(read('Star').vector.viewBox, '0 0 20 20')
})
test('cited icon variants select literal shape data and only bounded numeric transforms', (t) => {
  const { root } = fixture(t, {
    'src/App.tsx': `const marks={short:{d:"M0 1L2 3",transform:"translate(1 1) scale(1.5)"}} as const
 function Logo({variant}){const value=marks[variant];return <svg viewBox="0 0 20 20"><g transform={value.transform}><path d={value.d}/></g></svg>}`,
  })
  assert.equal(
    readVector(root, 'src/App.tsx', 'Logo', { variant: 'short' }).vector.children[0].attrs.transform,
    'translate(1 1) scale(1.5)',
  )
  assert.throws(() => readVector(root, 'src/App.tsx', 'Logo', { variant: 'long' }))
  assert.throws(() => checkVector({ ...icon, attrs: { transform: 'translate(url(x))' } }))
})
test('static JSON artwork fields and repeated primitives never execute source code', (t) => {
  const { root } = fixture(t, {
    'src/App.tsx': `import art from './assets/list.json'
 function Badge(){return <svg viewBox={art.box}><rect {...art.tile}/>{art.points.map(pt=><circle {...pt}/>)}</svg>}`,
    'src/assets/list.json': JSON.stringify({
      box: '0 0 10 10',
      tile: { x: 1, y: 1, width: 4, height: 4 },
      points: [{ cx: 2, cy: 3, r: 1 }],
    }),
  })
  assert.equal(readVector(root, 'src/App.tsx', 'Badge', {}).vector.children[1].attrs.r, '1')
})
