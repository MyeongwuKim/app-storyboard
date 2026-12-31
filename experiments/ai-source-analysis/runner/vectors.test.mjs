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

test('MUI default imports and named aliases preserve paths, arrays and fragments without running modules', (t) => {
  const pkg = 'node_modules/@mui/icons-material'
  const { read } = fixture(t, {
    'src/App.tsx': `import Logo from '@mui/icons-material/Flag'
      import { Flag as Alias, Layers as Pair, Group, Unsafe, Event } from '@mui/icons-material'
      import Escape from '@mui/icons-material/../other/Flag'`,
    [pkg + '/LICENSE']: 'MIT License',
    [pkg + '/esm/Flag.js']: `throw Error("must not run")
      export default createSvgIcon(_jsx("path",{d:"M2 3L10 2.1z"}), "Flag")`,
    [pkg + '/esm/Layers.js']: `export default createSvgIcon(_jsxs(React.Fragment, {
      children: [_jsx("path", {d:"M2 3L10 2.1z"}), _jsx("circle", {r:2, fillOpacity:".3"})]
    }), "Layers")`,
    [pkg + '/esm/Group.js']: `export default createSvgIcon([
      _jsx("g",{children:_jsx("path",{d:"M2 3L10 2.1z"})},"0"), _jsx("circle",{r:2},"1")
    ], "Group")`,
    [pkg + '/esm/Unsafe.js']: 'export default createSvgIcon(_jsx("path",{d:run()}), "Unsafe")',
    [pkg + '/esm/Event.js']:
      'export default createSvgIcon(_jsx("path",{d:"M2 3L1 1",onLoad:"run()"}), "Event")',
  })
  for (const binding of ['Logo', 'Alias']) {
    const { vector, files, notice } = read(binding)
    assert.deepEqual(vector, { ...icon, attrs: { fill: 'currentColor' } })
    assert.deepEqual(files, ['src/App.tsx', pkg + '/esm/Flag.js', pkg + '/LICENSE'])
    assert.equal(notice, 'MIT License')
  }
  assert.deepEqual(read('Pair').vector.children, [
    line,
    { tag: 'circle', attrs: { r: '2', 'fill-opacity': '.3' } },
  ])
  assert.deepEqual(read('Group').vector.children[0], { tag: 'g', attrs: {}, children: [line] })
  for (const binding of ['Unsafe', 'Event', 'Escape']) assert.throws(() => read(binding))
})

test('a failed extraction retains the verified file paths attempted before rejecting dynamic data', (t) => {
  const module = 'node_modules/@mui/icons-material/esm/Flag.js'
  const { root } = fixture(t, {
    'src/App.tsx': "import Flag from '@mui/icons-material/Flag'",
    [module]: 'export default createSvgIcon(_jsx("path", {d: run()}), "Flag")',
  })
  const files = []
  assert.throws(() => readVector(root, 'src/App.tsx', 'Flag', undefined, files), /dynamic/)
  assert.deepEqual(files, ['src/App.tsx', module])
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
test('svg@line selects a unique inline SVG inside JSX, preserving only static geometry', (t) => {
  const { read } = fixture(t, {
    'src/App.tsx': `const item = <button>
      <svg className="mark" viewBox="0 0 24 24" stroke="currentColor">
        <><path d="M2 3L10 2.1z"/></>
      </svg>
      <svg viewBox="0 0 12 12"><path d={run()}/></svg>
      <svg viewBox="0 0 12 12"><path d="M0 0L1 2" onClick={run}/></svg>
      <svg viewBox="0 0 1 1"><circle r="1"/></svg><svg viewBox="0 0 2 2"><circle r="2"/></svg>
    </button>`,
  })
  assert.deepEqual(read('svg@2'), { vector: icon, files: ['src/App.tsx'] })
  for (const n of [1, 3, 5, 6, 7]) assert.throws(() => read('svg@' + n))
})
test('inline SVG preserves its own viewBox across React fragments and accessibility props', (t) => {
  const { read } = fixture(t, {
    'src/App.tsx': `const entry = <span>
      <svg viewBox="0 0 32 18" width={64} height={36} aria-hidden={true}>
        <React.Fragment><path d="M2 3L10 2.1z"/></React.Fragment>
      </svg>
    </span>`,
  })
  assert.deepEqual(read('svg@2').vector, { viewBox: '0 0 32 18', attrs: {}, children: [line] })
})
test('inline use expands only local definitions, preserving transforms and no live links', (t) => {
  const { read } = fixture(t, {
    'src/App.tsx': `import { useId } from "react"
    function Scene() { const mark = useId()
      return <svg viewBox="0 0 20 30">
        <defs>
          <path id={mark} d="M2 3L10 2.1z"/>
          <g id="pair"><use href={\`#\${mark}\`} transform="scale(.5)"/><use href={\`#\${mark}\`}/></g>
        </defs>
        <use href="#pair" transform="translate(2 3)" />
      </svg>
    }`,
  })
  const { vector } = read('svg@3')
  assert.equal(vector.children.length, 1)
  assert.equal(vector.children[0].attrs.transform, 'translate(2 3)')
  assert.equal(JSON.stringify(vector).match(/M2 3L10/g).length, 2)
  assert.doesNotMatch(JSON.stringify(vector), /href|defs|use|"id"/)
})

test('inline use refuses unknown, external, cyclic, ambiguous or executable references', (t) => {
  const cases = [
    '<defs><path id="x" d="M1 2L3 4"/></defs><use href="other.svg#x"/>',
    '<defs><g id="x"><use href="#x"/></g></defs><use href="#x"/>',
    '<defs><g id="x"><use href="#y"/></g></defs><use href="#x"/>',
    '<defs><circle id="x" r="1"/><circle id="x" r="2"/></defs><use href="#x"/>',
    '<defs><circle id="x" r="1"/></defs><use href="#x" onLoad="run()"/>',
    '<defs><circle id="x" r="1"/></defs><use href={run()}/>',
    '<defs><circle id={x} r="1"/></defs><use href={`#${x}`}/>',
    '<defs><circle id="x" r="1"/></defs><use href="#x" transform="skewY(1 2)"/>',
    '<defs><circle id="x" r="1"/></defs><use href="#x" transform="skewY(90)"/>',
    '<defs><circle id="x" r="1"/></defs><use href="#x" transform="bad" transform="scale(2)"/>',
    '<defs><circle id="x" r="1"/></defs><use href="#x" style="fill:url(http://invalid)"/>',
    '<defs><circle id="x" r="1"/></defs><use href="https://invalid/#x"/>',
  ]
  const { read } = fixture(t, {
    'src/App.tsx': cases.map((body, i) => `const item${i} = <svg viewBox="0 0 5 5">${body}</svg>`).join('\n'),
  })
  cases.forEach((_, i) => assert.throws(() => read('svg@' + (i + 1))))
})
test('the expansion budget counts every referenced group and leaf before rendering', (t) => {
  const scene = (n) =>
    `<svg viewBox="0 0 20 20">
    <defs><g id="dots">${'<circle r="1"/>'.repeat(10)}</g></defs>
    ${'<use href="#dots"/>'.repeat(n)}
  </svg>`.replaceAll('\n', ' ')
  const { read } = fixture(t, {
    'src/App.tsx': `const first = ${scene(31)}\nconst second = ${scene(32)}`,
  })
  assert.equal(checkVector(read('svg@1').vector), 373)
  assert.throws(() => read('svg@2'))
})
test('inline geometry repeats bounded numeric literals with cited colors and inert transforms', (t) => {
  const svg = `<svg viewBox="0 0 12 12">
    <defs><circle id="x" r="1" fill="var(--tone)"/></defs>
    <g transform="skewY(-10)">
      {[1, .5].map((scale, i) => (
        <use key={scale} href="#x" transform={\`translate(\${i * 3} 0) scale(1 \${scale})\`} />
      ))}
    </g>
  </svg>`
  const cases = [
    svg,
    svg.replace('.5', 'run()'),
    svg.replace('i * 3', 'run(i)'),
    svg.replace('1, .5', Array(400).fill('1').join(',')),
  ]
  const { root } = fixture(t, {
    'src/App.tsx': cases.map((body, i) => `const a${i} = ${body.replaceAll('\n', ' ')}`).join('\n'),
  })
  const read = (n, color = '#876') => readVector(root, 'src/App.tsx', 'svg@' + n, { '--tone': color }).vector
  const second = read(1).children[0].children[1]
  assert.equal(second.attrs.transform, 'translate(3 0) scale(1 0.5)')
  assert.equal(second.children[0].attrs.fill, '#876')
  assert.throws(() => read(1, 'url(http://invalid)'))
  for (const n of [2, 3, 4]) assert.throws(() => read(n))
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

test('an inline illustration keeps its aspect ratio mode and resolved paint without defs', (t) => {
  const { root } = fixture(t, {
    'src/App.tsx':
      'const x=<svg viewBox="0 0 10 10" aria-hidden preserveAspectRatio="none"><circle r="1" fill="var(--tone)"/></svg>',
  })
  const vector = readVector(root, 'src/App.tsx', 'svg@1', { '--tone': '#345' }).vector
  assert.equal(vector.attrs.preserveAspectRatio, 'none')
  assert.equal(vector.children[0].attrs.fill, '#345')
  assert.throws(() => readVector(root, 'src/App.tsx', 'svg@1', { '--tone': 'url(#x)' }))
})

test('inline SVG metadata and literal RGB paint normalize without expanding the vector allowlist', t => {
  const { read } = fixture(t, {
    'src/App.tsx': `const card = <div>
      <svg version="1.1" viewBox="0 0 12 12" fill="rgb(0, 104, 255)"><path d="M2 3L10 2.1z"/></svg>
      <svg version="bad" viewBox="0 0 12 12"><circle r="1"/></svg>
      <svg viewBox="0 0 12 12" fill="rgb(256,0,0)"><circle r="1"/></svg>
      <svg viewBox="0 0 12 12" fill="rgb(0,0,0) url(#x)"><circle r="1"/></svg>
    </div>`,
  })
  assert.deepEqual(read('svg@2').vector, { viewBox:'0 0 12 12', attrs:{fill:'#0068ff'}, children:[line] })
  for (const n of [3, 4, 5]) assert.throws(() => read('svg@' + n))
})
