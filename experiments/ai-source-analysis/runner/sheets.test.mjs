import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSheet } from './sheets.mjs'

const viewport = { width: 390, height: 844, safeArea: { bottom: 34 } }
const sheet = (text, options = {}, file = 'view.css') =>
  createSheet([{ file, text }], { ...viewport, ...options })

test('resolve only matching classes, tag, ancestry and state in cascade order', () => {
  const resolve = sheet(`
    button.item { color: black; position: fixed }
    .item { color: gray }
    .list .item:active { color: blue }
    .list > .item:disabled { opacity: .5 }
    .item:hover, .item + .item { margin: 1px }
    .item.featured { color: green !important }
  `)
  const options = { tag: 'button', ancestors: ['list', 'row'], active: true, disabled: true }
  assert.deepEqual(resolve('item', options), {
    style: { position: 'absolute', color: 'blue' },
    frameFixed: true,
  })
  assert.equal(resolve('featured item', options).style.color, 'green')
  assert.equal(resolve('item', { ...options, ancestors: ['list'] }).style.opacity, '.5')
  assert.deepEqual(resolve('item', { tag: 'button' }).style, { color: 'black', position: 'absolute' })
})

test('theme tokens, safe area, ancestor variables and media use board dimensions', () => {
  const css = `
    :root { --accent: green; --pad: 12px }
    [data-theme="dark"] { --accent: yellow }
    .tray { --space: calc(var(--pad) + env(safe-area-inset-bottom)) }
    .item { color: var(--accent); padding: var(--space, 0); height: 50dvh }
    @media screen and (max-width: 30em) { .item { gap: 2px } }
    @media (prefers-color-scheme: dark) { .item { background: black } }
    @media (min-width: 600px) { .item { margin: auto } }
    @media print { .item { display: none } }
  `
  assert.deepEqual(sheet(css, { dark: true })('item', { ancestors: ['tray'] }).style, {
    color: 'yellow',
    padding: 'calc(12px + 34px)',
    height: '422px',
    gap: '2px',
    background: 'black',
  })
  assert.deepEqual(sheet(css, { width: 900 })('item').style, {
    color: 'green',
    padding: '0',
    height: '422px',
    margin: 'auto',
  })
})

test('static SCSS module nesting, theme selectors and generated content', () => {
  const resolve = sheet(
    `
    // no Sass code runs
    $radius: 8px;
    .panel {
      &__tab { border-radius: $radius }
      :global(.icon) {
        &::before { content: ""; position: absolute; backdrop-filter: blur(12px) }
        &::after { content: "New"; transform: translateY(-1px) }
      }
      @media (min-width: 700px) { &__tab { display: none } }
    }
    .dark .panel__tab { color: snow }
    .light .panel__tab { color: black }
  `,
    { dark: true },
    'panel.module.scss',
  )
  assert.deepEqual(resolve('panel__tab').style, { borderRadius: '8px', color: 'snow' })
  assert.deepEqual(resolve('icon', { ancestors: ['panel'] }), {
    style: {},
    before: { style: { position: 'absolute', backdropFilter: 'blur(12px)' } },
    after: { style: { transform: 'translateY(-1px)' }, text: 'New' },
  })
  assert.deepEqual(resolve('icon'), { style: {} })
})

test('generate utilities only for Tailwind sheets, using project token overrides and viewport', () => {
  const classes =
    'flex p-4 gap-1.5 rounded-lg bg-red-500 dark:bg-blue-500 md:hidden shadow-sm w-[37px] hover:opacity-0'
  assert.deepEqual(sheet('')(classes), { style: {} })
  const resolve = sheet(
    `
    @import "tailwindcss";
    @theme { --color-red-500: #aa0000; --color-blue-500: #0000aa }
  `,
    { dark: true },
  )
  const { style } = resolve(classes)
  assert.equal(style.display, 'flex')
  assert.equal(style.width, '37px')
  assert.equal(style.backgroundColor, '#0000aa')
  assert.equal(style.opacity, undefined)
  assert.match(style.boxShadow, /1px 3px/)
  assert.match(style.padding, /0\.25rem \* 4/)
  assert.match(style.gap, /0\.25rem \* 1\.5/)
  assert.deepEqual(resolve('bg-[url(https://example.org/x)] [color:expression(run)]'), { style: {} })
})

test('responsive utilities use Tailwind breakpoint order regardless of JSX class order', () => {
  const resolve = sheet('@import "tailwindcss";', { width: 1280 })
  assert.equal(resolve('lg:flex md:block sm:hidden').style.display, 'flex')
  assert.equal(resolve('md:hidden sm:inline').style.display, 'none')
  assert.equal(resolve('sm:hidden md:block lg:flex').style.display, 'flex')
})

test('a malformed input sheet signals a parse failure even alongside valid rules', () => {
  assert.throws(() => sheet('.action { display: none'), { name: 'CssSyntaxError' })
  assert.throws(
    () =>
      createSheet(
        [
          { file: 'broken.css', text: '.card { broken' },
          { file: 'valid.css', text: '.card { width: 20px }' },
        ],
        viewport,
      ),
    { name: 'CssSyntaxError' },
  )
})

test('reject network, executable CSS, unknown values and unsupported selectors without losing safe styles', () => {
  const resolve = createSheet(
    [
      {
        file: 'widget.module.scss',
        text: String.raw`
      @import 'https://example.org/theme.css';
      @use 'sass:math';
      @font-face { font-family: "Local"; src: url("font.woff") }
      @keyframes move { to { top: 0 } }
      @supports (display: grid) { .card { display: grid } }
      :root { --a: var(--b); --b: var(--a); --external: url(https://example.org/x) }
      .card {
        padding-top: var(--a);
        color: var(--a, var(--missing, rgba(30, 40, 50, .5)));
        background: var(--external);
        background-image: image-set("external.png" 2x);
        filter: u\72l("x");
        width: expression(alert(1));
        margin: $unknown;
        border-color: var(--undefined);
        animation: move 1s;
        box-shadow: 0 4px 12px rgb(0 0 0 / 10%);
        &::before { content: url(/file.svg); height: 40px }
        &::after { content: attr(data-label); height: 30px }
      }
      .card:nth-child(2), .card:is(:hover), #root .card { padding: 9px }
      /*# sourceMappingURL=file:///unknown.map */
    `,
      },
    ],
    viewport,
  )
  assert.deepEqual(resolve('card'), {
    style: { color: 'rgba(30, 40, 50, .5)', boxShadow: '0 4px 12px rgb(0 0 0 / 10%)' },
  })
})

test('custom Tailwind color names are local to the sheet and state utilities respect the UI', () => {
  const resolve = sheet(`
    @import "tailwindcss";
    @theme { --color-brand: #da0; --color-muted: #eee; }
  `)
  const classes = 'bg-brand disabled:bg-muted active:underline focus:font-bold'
  assert.deepEqual(resolve(classes).style, { backgroundColor: '#da0' })
  assert.deepEqual(resolve(classes, { disabled: true }).style, { backgroundColor: '#eee' })
  assert.deepEqual(resolve(classes, { active: true }).style, {
    backgroundColor: '#da0',
    textDecorationLine: 'underline',
  })
  assert.deepEqual(sheet('@import "tailwindcss";')('bg-brand').style, {})
})

test('SCSS interpolation preserves neighboring declarations and source order inside nested media', () => {
  const resolve = sheet(
    `
    $size: 16px;
    :root { --base: #{$size} }
    .title {
      font-size: var(--base);
      @media screen { color: red }
      color: blue;
      border: #{$missing};
    }
  `,
    {},
    'title.scss',
  )
  assert.deepEqual(resolve('title').style, { fontSize: '16px', color: 'blue' })
})

test('element resets stay below utilities and later longhands follow shorthand declarations', () => {
  const resolve = sheet(`
    @import "tailwindcss";
    * { padding: 0 }
    div { display: block }
    .panel { margin-left: 1px; margin: 0; margin-left: 4px; }
  `)
  const { style } = resolve('panel flex p-[12px]', { tag: 'div' })
  assert.deepEqual(style, { display: 'flex', padding: '12px', margin: '0', marginLeft: '4px' })
  assert.ok(Object.keys(style).indexOf('marginLeft') > Object.keys(style).indexOf('margin'))
})

test('active and disabled declarations cannot leak onto an idle control', () => {
  const resolve = sheet('.action:ACTIVE { opacity: .8 } .action[disabled] { opacity: .3 }')
  assert.deepEqual(resolve('action').style, {})
  assert.deepEqual(resolve('action', { active: true }).style, { opacity: '.8' })
  assert.deepEqual(resolve('action', { disabled: true }).style, { opacity: '.3' })
})

test('data and aria attributes constrain both ancestor and generated state styles', () => {
  const resolve = sheet(`
    .menu[data-mode="compact"] > button[aria-selected = "true"][data-id] { color: blue }
    .menu[data-mode="compact"] > button[aria-selected="true"]::after { content: "✓" }
    .menu[data-mode="wide"] button, button[aria-selected="false"]:active { color: red }
    button:not([data-id]), button[data-id^="x"], [data-id]1 { display: none }
  `)
  const options = {
    tag: 'button',
    ancestors: ['menu'],
    ancestorAttrs: [{ 'data-mode': 'compact' }],
    dataAttrs: { 'aria-selected': 'true', 'data-id': '' },
  }
  assert.deepEqual(resolve('', options), { style: { color: 'blue' }, after: { style: {}, text: '✓' } })
  assert.deepEqual(resolve('', { ...options, dataAttrs: {} }), { style: {} })
  assert.deepEqual(resolve('', { ...options, ancestorAttrs: [] }), { style: {} })
})

test('expose only the winning matched local background separately from safe CSS', () => {
  const resolve = createSheet(
    [
      { file: 'styles/theme.css', text: '.hero { background-image: url(../base.jpg) }' },
      {
        file: 'styles/panel.css',
        text: `
        .hero[data-large] { background: url("../assets/large image.png") center / cover no-repeat }
        .hero.reset { background: #fff }
        .hero.remote { background-image: url("https://example.org/a") }
        .hero.broken { background-image: url(//example.org/a) }
        .hero.nested { background-image: image-set(url("test.png") 2x) }
        .icon::before { content: ''; background-image: url('/img/icon.svg') }
      `,
      },
    ],
    viewport,
  )
  assert.deepEqual(resolve('hero'), {
    style: {},
    background: { file: 'styles/theme.css', request: '../base.jpg' },
  })
  assert.deepEqual(resolve('hero', { dataAttrs: { 'data-large': '' } }), {
    style: { background: 'center / cover no-repeat' },
    background: { file: 'styles/panel.css', request: '../assets/large image.png' },
  })
  for (const state of ['remote', 'reset', 'broken', 'nested'])
    assert.equal(resolve('hero ' + state).background, undefined)
  assert.deepEqual(resolve('icon').before, {
    style: {},
    background: { file: 'styles/panel.css', request: '/img/icon.svg' },
  })
})

test('inherit text styles from theme and ancestors and report only applied variables', () => {
  const resolve = sheet(
    `
    @import 'tailwindcss';
    @theme inline { --color-accent: var(--accent) }
    :root { --accent: red; --unused: silver; color: black; padding: 10px }
    :root[data-theme="dark"] { --accent: #abc; font-family: "Brand" }
    .list[data-state=open] { font-size: 18px; color: var(--unused); gap: 2px }
    .item::before { content: ""; border-color: var(--accent) }
  `,
    { dark: true },
  )
  const context = { ancestors: ['list'], ancestorAttrs: [{ 'data-state': 'open' }] }
  const item = resolve('item text-accent', context)
  assert.deepEqual(item.style, { color: '#abc', fontFamily: '"Brand"', fontSize: '18px' })
  assert.deepEqual(item.before.style, { borderColor: '#abc' })
  assert.deepEqual(item.tokens.sort(), ['--accent', '--color-accent'])
  assert.deepEqual(resolve('label', context).tokens, ['--unused'])
})

test('preserve only winning fixed positions and convert viewport and safe-area units in pseudo elements', () => {
  const resolve = sheet(`
    .dock { position: fixed; width: 100dvw; bottom: env(safe-area-inset-bottom) }
    .dock.static { position: relative }
    .dock::before { content: ''; position: fixed; top: -10svh; height: 5vmin }
  `)
  const dock = resolve('dock')
  assert.equal(dock.frameFixed, true)
  assert.deepEqual(dock.style, { position: 'absolute', width: '390px', bottom: '34px' })
  assert.deepEqual(dock.before, {
    frameFixed: true,
    style: { position: 'absolute', top: '-84.4px', height: '19.5px' },
  })
  assert.equal(resolve('dock static').frameFixed, undefined)
})

test('named root themes select the original CSS variables without leaking into sibling frames', () => {
  const css = ':root{--ink:black}[data-theme="warm"]{--ink:brown}.card{color:var(--ink)}'
  assert.equal(sheet(css, { theme: 'warm' })('card').style.color, 'brown')
  assert.equal(sheet(css)('card').style.color, 'black')
})
