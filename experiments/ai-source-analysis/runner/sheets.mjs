import postcss from 'postcss'
import { readFile } from 'node:fs/promises'
import { __unstable__loadDesignSystem as loadDesignSystem } from 'tailwindcss'
import { isSafeStyle } from './safe.mjs'

const words = (s) => s.trim().split(/\s+/).filter(Boolean)
// 도구에 설치된 기본 테마만 읽는다. 원본의 설정, 플러그인, 스타일시트 경로는 전달하지 않는다.
const defaultTheme = await readFile(new URL(import.meta.resolve('tailwindcss/theme.css')), 'utf8')
const utilities = await loadDesignSystem(defaultTheme)

// 알 수 없는 선택자 일부를 지우면 전혀 다른 요소까지 일치하므로 규칙 전체를 제외한다.
function selector(raw, theme) {
  if (raw.length > 512) return
  raw = raw
    .replace(/:(?:local|global)\(([\w.-]+)\)/g, '$1')
    .replace(/\[disabled\]/gi, ':disabled')
    .replace(/:(?:active|disabled)\b/gi, (state) => state.toLowerCase())
  const scope = raw.match(
    /^(?::root|html|body)?(?:\.(dark|light)|\[data-theme=["']?(dark|light)["']?\])(?=\s|$)/,
  )
  if (scope && (scope[1] ?? scope[2]) !== theme) return
  const prefix = scope?.[0] ?? raw.match(/^(?::root|html|body)(?=\s|$)/)?.[0]
  if (prefix === raw) return { root: true }
  if (prefix) raw = raw.slice(prefix.length).trim()
  const pseudo = raw.match(/::?(before|after)$/)?.[1]
  if (pseudo) raw = raw.replace(/::?(before|after)$/, '').trim()
  const parts = words(raw.replaceAll('>', ' > '))
  let weight = scope ? 100 : 0
  const chain = []
  let direct = false
  for (const part of parts) {
    if (part === '>') {
      if (direct || !chain.length) return
      direct = true
      continue
    }
    if (!/^(?:\*|[a-z][\w-]*)?(?:\.[\w-]+|:active|:disabled)*$/i.test(part)) return
    const tag = part.match(/^[a-z][\w-]*/i)?.[0].toLowerCase()
    const classes = [...part.matchAll(/\.([\w-]+)/g)].map((m) => m[1])
    const active = part.includes(':active')
    const disabled = part.includes(':disabled')
    weight += (classes.length + active + disabled) * 100 + Boolean(tag)
    chain.push({
      direct,
      matches: (node) =>
        (!tag || tag === node.tag) &&
        (!active || node.active) &&
        (!disabled || node.disabled) &&
        classes.every((c) => node.classes.has(c)),
    })
    direct = false
  }
  if (direct || !chain.length) return
  return {
    weight,
    pseudo,
    matches(nodes) {
      let index = nodes.length - 1
      for (let i = chain.length - 1; i >= 0; i--) {
        if (i !== chain.length - 1 && !chain[i + 1].direct)
          while (index >= 0 && !chain[i].matches(nodes[index])) index--
        if (index < 0 || !chain[i].matches(nodes[index--])) return false
      }
      return true
    },
  }
}

function parse(text, file) {
  // 입력 시트의 파싱 실패는 호출자가 CSS 미확인으로 표시할 수 있도록 전달한다.
  const scss = /\.scss$/i.test(file)
  if (scss) text = text.replace(/(^|[;{} \t])\/\/[^\n]*/gm, '$1').replace(/#\{\s*(\$[\w-]+)\s*\}/g, '$1')
  // 대상 파일의 sourceMappingURL도 열지 않는다.
  const root = postcss.parse(text, { map: false })
  if (scss) {
    // 같은 파일의 최상위 단순 상수만 치환한다. mixin, import, 계산식은 실행하지 않는다.
    const tokens = new Map()
    root.walkDecls((decl) => {
      if (decl.value.length <= 2048 && decl.value.includes('$'))
        decl.value = decl.value.replace(/\$[\w-]+/g, (key) => tokens.get(key) ?? key)
      if (decl.parent === root && decl.prop.startsWith('$') && decl.value.length < 500)
        tokens.set(decl.prop, decl.value)
    })
  }
  return root.nodes
}

function declarations(nodes) {
  return nodes
    .filter((n) => n.type === 'decl')
    .map(({ prop, value, important }) => ({
      key: prop.startsWith('--')
        ? prop
        : prop.toLowerCase().replace(/-([a-z])/g, (_, c) => c.toUpperCase()),
      value,
      important: Boolean(important),
    }))
}

// JSX에 나열한 순서 대신 Tailwind가 실제 CSS 규칙을 생성하는 순서를 사용한다.
function orderedUtilities(classes, globals) {
  const candidates = []
  for (let token of classes) {
    if (
      token.length > 160 ||
      !/^[\w.:!%/-]+(?:\[[\w.#%(),+*/-]+\])?!?$/.test(token) ||
      /url|expression|image-set/i.test(token)
    )
      continue
    // 사용자 지정 색상도 기본 유틸리티와 같은 기준으로 정렬한다. 값은 컴파일러에 전달하지 않는다.
    const color = token.match(/^((?:[\w-]+:)*(?:bg|border|text)-)([\w-]+)(\/\d+)?$/)
    if (
      color &&
      globals.has('--color-' + color[2]) &&
      !utilities.resolveThemeValue('--color-' + color[2])
    ) {
      token = color[1] + '[color:var(--color-' + color[2] + ')]' + (color[3] ?? '')
    }
    candidates.push(token)
  }
  return utilities
    .getClassOrder(candidates)
    .filter(([, order]) => order !== null)
    .sort(([, a], [, b]) => Number(a - b))
    .map(([token]) => token)
}

// 단일 유틸리티에서 생성된 선언과 기본값만 취한다. 복합/동적 변형은 적용하지 않는다.
function utility(token, options) {
  let nodes
  try {
    const [css] = utilities.candidatesToCss([token])
    if (!css) return []
    nodes = parse(css)
  } catch {
    return []
  }
  const decls = []
  for (let node of nodes) {
    if (node.name === 'property') {
      const initial = node.nodes.find((d) => d.prop === 'initial-value')
      if (initial)
        decls.push({ key: node.params, value: initial.value, initial: true, important: false })
      continue
    }
    while (node?.name === 'media' && media(node.params, options)) node = node.nodes[0]
    if (node?.type === 'rule' && /^\.(?:\\.|[\w-])+$/.test(node.selector))
      decls.push(...declarations(node.nodes))
  }
  return decls
}

function media(query, { width, height, dark = false }) {
  return query
    .toLowerCase()
    .split(',')
    .some((q) =>
      q
        .trim()
        .replace(/\s+/g, ' ')
        .split(' and ')
        .every((term) => {
          if (/^(?:(?:only )?screen|all)$/.test(term)) return true
          if (!term.startsWith('(') || !term.endsWith(')')) return false
          const expr = term.slice(1, -1).replace(/\s+/g, '')
          if (expr === 'prefers-color-scheme:' + (dark ? 'dark' : 'light')) return true
          if (expr === 'orientation:' + (width > height ? 'landscape' : 'portrait')) return true
          const range = expr.match(/^(min-|max-)?(width|height)(:|>=?|<=?)([\d.]+)(px|r?em)$/)
          if (!range) return false
          const [, bound, axis, op, value, unit] = range
          const size = axis === 'width' ? width : height
          const limit = Number(value) * (unit === 'px' ? 1 : 16)
          if (bound === 'min-' || op === '>=') return size >= limit
          if (bound === 'max-' || op === '<=') return size <= limit
          return op === '>' ? size > limit : op === '<' ? size < limit : size === limit
        }),
    )
}

// 중첩된 대체 값의 괄호와 쉼표를 보존하고 순환 참조나 과도한 문자열 확장은 중단한다.
function computed(value, vars, { width, height, safeArea = {} }) {
  let budget = 64
  function expand(input, path = []) {
    if (!input || input.length > 2048 || --budget < 0) return
    const start = input.search(/\bvar\(/)
    if (start < 0) return input
    let depth = 1
    let end = start + 4
    for (; end < input.length && depth; end++) {
      if (input[end] === '(') depth++
      if (input[end] === ')') depth--
    }
    const match = input
      .slice(start + 4, end - 1)
      .trim()
      .match(/^(--[\w-]+)(?:\s*,\s*([\s\S]*))?$/)
    if (depth || !match) return
    const [, token, fallback] = match
    const raw = path.includes(token) ? undefined : vars.get(token)
    const replacement = (raw && expand(raw, [...path, token])) ?? fallback
    if (replacement === undefined) return
    return expand(input.slice(0, start) + replacement + input.slice(end), path)
  }
  const result = expand(value)
  if (!result || /[$\x60]/.test(result)) return
  return result
    .replace(/\s+/g, ' ')
    .trim()
    .replace(
      /env\(\s*safe-area-inset-(top|right|bottom|left)\s*(?:,[^()]*)?\)/g,
      (_, side) => (Number(safeArea[side]) || 0) + 'px',
    )
    .replace(/(?<![\w.])(\d+(?:\.\d+)?|\.\d+)[sld]?v(w|h)\b/gi, (raw, num, axis) => {
      const size = axis.toLowerCase() === 'w' ? width : height
      return Number.isFinite(size) ? Number(((size * num) / 100).toFixed(4)) + 'px' : raw
    })
}

function inline(decls, vars, options) {
  const style = {}
  for (const { key, value } of decls) {
    if (key.startsWith('--')) continue
    let val = computed(value, vars, options)
    if (!val) continue
    if (key === 'position' && val.toLowerCase() === 'fixed') val = 'absolute'
    if (!isSafeStyle(key, val)) continue
    // 단축 속성 뒤에 다시 지정된 개별 속성이 인라인에서도 마지막에 적용되도록 한다.
    delete style[key]
    style[key] = val
  }
  return style
}

function generated(decls, inherited, options) {
  const content = decls.findLast((d) => d.key === 'content')
  if (!content) return
  const vars = new Map(inherited)
  for (const { key, value } of decls) if (key.startsWith('--')) vars.set(key, value)
  const literal = computed(content.value, vars, options)?.match(
    /^(["'])([^"'\\<>{}\x00-\x1f]{0,240})\1$/,
  )
  if (!literal) return
  const style = inline(decls, vars, options)
  return literal[2] ? { style, text: literal[2] } : { style }
}

/**
 * 전달된 스타일시트에서 보드 크기와 테마에 맞는 정적 규칙만 수집한다.
 * 반환 함수는 JSX 클래스, 태그, 바깥쪽부터 나열한 조상 클래스 및 상태를 기준으로
 * 우선순위를 적용하고 보드에 허용된 인라인 스타일만 반환한다.
 */
export function createSheet(sources, options = {}) {
  const rules = []
  const roots = []
  let tailwind = options.tailwind
  const cache = new Map()
  const theme = options.dark ? 'dark' : 'light'
  function collect(nodes, parents = [], depth = 0) {
    if (depth > 24) return
    // 중첩 규칙 앞뒤의 선언을 분리해야 같은 우선순위의 뒤쪽 값이 유지된다.
    const selectors = parents.map((raw) => selector(raw, theme)).filter(Boolean)
    let pending = []
    function flush() {
      if (!pending.length) return
      const decls = declarations(pending)
      for (const rule of selectors) {
        if (rule.root) roots.push(...decls)
        else rules.push({ ...rule, decls })
      }
      pending = []
    }
    for (const node of nodes) {
      if (node.type === 'decl') {
        pending.push(node)
        continue
      }
      if (node.type === 'comment') continue
      flush()
      if (
        node.type === 'atrule' &&
        (node.name === 'tailwind' ||
          (node.name === 'import' && /^["']tailwindcss(?:\/[\w.-]+)?["']/.test(node.params)))
      )
        tailwind = true
      if (node.type === 'atrule' && node.nodes) {
        if (node.name === 'layer' || (node.name === 'media' && media(node.params, options)))
          collect(node.nodes, parents, depth + 1)
        if (node.name === 'theme') roots.push(...declarations(node.nodes))
      }
      if (node.type !== 'rule') continue
      // 중첩된 선택자 목록이 조합될 때 규칙 수가 기하급수적으로 늘어나지 않게 한다.
      if (node.selector.length > 4096) continue
      const children = node.selectors
      if (children.length * (parents.length || 1) > 128 || children.some((s) => s.split('&').length > 3))
        continue
      const nested = parents.length
        ? parents.flatMap((p) =>
            children.map((s) => (s.includes('&') ? s.replaceAll('&', () => p) : p + ' ' + s)),
          )
        : children
      if (nested.every((s) => s.length <= 512)) collect(node.nodes, nested, depth + 1)
    }
    flush()
  }
  for (const { text, file } of sources) collect(parse(text, file))
  rules.sort((a, b) => a.weight - b.weight)
  const priority = (a, b) => a.important - b.important
  const globals = new Map(
    roots
      .sort(priority)
      .filter((d) => d.key.startsWith('--'))
      .map((d) => [d.key, d.value]),
  )
  if (tailwind) {
    for (const node of parse(defaultTheme).filter((n) => n.name === 'theme'))
      for (const { key, value } of declarations(node.nodes))
        if (!globals.has(key)) globals.set(key, value)
  }
  const scopes = rules.filter((r) => !r.pseudo && r.decls.some((d) => d.key.startsWith('--')))
  return (classes = '', { tag, ancestors = [], active = false, disabled = false } = {}) => {
    const nodes = []
    const vars = new Map(globals)
    function cascade(matching) {
      const decls = matching.flatMap((r) => r.decls).sort(priority)
      for (const { key, value, initial } of decls)
        if (key.startsWith('--') && !(initial && vars.has(key))) vars.set(key, value)
      return decls
    }
    for (const s of ancestors) {
      nodes.push({ classes: new Set(words(s)) })
      cascade(scopes.filter((r) => r.matches(nodes)))
    }
    nodes.push({ tag, classes: new Set(words(classes)), active, disabled })
    const matching = rules.filter((r) => r.matches(nodes))
    const base = []
    if (tailwind) {
      const candidates = orderedUtilities(nodes.at(-1).classes, globals)
      for (const candidate of candidates) {
        const variants = candidate.split(':')
        if ((!active && variants.includes('active')) || (!disabled && variants.includes('disabled')))
          continue
        const token = variants.filter((part) => part !== 'active' && part !== 'disabled').join(':')
        if (!cache.has(token)) cache.set(token, utility(token, options))
        base.push(...cache.get(token))
      }
    }
    if (base.length) {
      matching.unshift({ weight: 100, decls: base })
      matching.sort((a, b) => a.weight - b.weight)
    }
    const decls = cascade(matching.filter((r) => !r.pseudo))
    const result = { style: inline(decls, vars, options) }
    for (const pseudo of ['before', 'after']) {
      const pseudoDecls = matching
        .filter((r) => r.pseudo === pseudo)
        .flatMap((r) => r.decls)
        .sort(priority)
      const element = generated(pseudoDecls, vars, options)
      if (element) result[pseudo] = element
    }
    return result
  }
}
