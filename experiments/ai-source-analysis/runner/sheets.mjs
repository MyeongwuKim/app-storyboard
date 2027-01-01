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
  if (raw.length > 512 || raw.includes('\0')) return
  raw = raw
    .replace(/:(?:local|global)\(([\w.-]+)\)/g, '$1')
    .replace(/\[disabled\]/gi, ':disabled')
    .replace(/:(?:active|disabled)\b/gi, (state) => state.toLowerCase())
  const scope = raw.match(
    /^(?::root|html|body)?(?:\.(dark|light)|\[data-theme\s*=\s*["']?([\w-]+)["']?\])(?=\s|$)/,
  )
  if (scope && (scope[1] ?? scope[2]) !== theme) {
    if (scope[1] || ['light', 'dark'].includes(scope[2])) return
    return selectorForAncestor(raw)
  }
  return selectorForAncestor(raw, scope)
}

function selectorForAncestor(raw, scope) {
  // 마지막 두 요소 사이의 인접 형제 결합자만 허용한다.
  const adjacent = raw.match(/^([^+]+)\s*\+\s*([^+>\s]+)$/)
  if (adjacent) {
    const left = selectorForAncestor(adjacent[1].trim(), scope)
    const right = selectorForAncestor(adjacent[2])
    if (!left?.matches || left.pseudo || !right?.matches) return
    return {
      weight: left.weight + right.weight,
      pseudo: right.pseudo,
      matches(nodes) {
        const previous = nodes.at(-1)?.previous
        return !!previous && right.matches(nodes) && left.matches([...nodes.slice(0, -1), previous])
      },
    }
  }
  const prefix = scope?.[0] ?? raw.match(/^(?::root|html|body)(?=\s|$)/)?.[0]
  if (prefix === raw) return { root: true, body: raw === 'body' }
  if (prefix) raw = raw.slice(prefix.length).trim()
  const pseudo = raw.match(/::?(before|after)$/)?.[1]
  if (pseudo) raw = raw.replace(/::?(before|after)$/, '').trim()
  // 속성 안의 공백이나 마침표가 조상 구분자나 클래스명으로 해석되지 않도록 분리한다.
  const attributes = []
  raw = raw.replace(
    /\[\s*((?:data|aria)-[\w-]+)\s*(?:=\s*(?:"([^"\\]*)"|'([^'\\]*)'|([\w-]+))\s*)?\]/gi,
    (_, key, double, single, bare) => {
      const value = double ?? single ?? bare
      attributes.push(
        (attrs) => attrs && Object.hasOwn(attrs, key) && (value === undefined || attrs[key] === value),
      )
      return '\0' + (attributes.length - 1) + '\0'
    },
  )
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
    if (!/^(?:\*|[a-z][\w-]*)?(?:\.[\w-]+|:active|:disabled|\0\d+\0)*$/i.test(part)) return
    const tag = part.match(/^[a-z][\w-]*/i)?.[0].toLowerCase()
    const classes = [...part.matchAll(/\.([\w-]+)/g)].map((m) => m[1])
    const tests = [...part.matchAll(/\0(\d+)\0/g)].map((m) => attributes[m[1]])
    const active = part.includes(':active')
    const disabled = part.includes(':disabled')
    weight += (classes.length + tests.length + active + disabled) * 100 + Boolean(tag)
    chain.push({
      direct,
      matches: (node) =>
        (!tag || tag === node.tag) &&
        (!active || node.active) &&
        (!disabled || node.disabled) &&
        tests.every((matches) => matches(node.attrs)) &&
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

export function parseStyles(text, file, imports) {
  // 입력 시트의 파싱 실패는 호출자가 CSS 미확인으로 표시할 수 있도록 전달한다.
  const scss = /\.scss$/i.test(file)
  if (scss) text = text.replace(/(^|[;{} \t])\/\/[^\n]*/gm, '$1').replace(/#\{\s*(\$[\w-]+)\s*\}/g, '$1')
  // 대상 파일의 sourceMappingURL도 열지 않는다.
  const root = postcss.parse(text, { map: false })
  if (scss) {
    // 정적으로 확인한 로컬 상수만 선언 순서에 따라 적용한다. mixin이나 계산식은 실행하지 않는다.
    const tokens = new Map()
    root.walk((decl) => {
      if (imports && decl.parent === root && decl.type === 'atrule' && decl.name === 'import') {
        const key = decl.params.match(/^["']([^"']+)["']$/)?.[1]
        for (const [name, value] of imports.get(key) || []) tokens.set(name, value)
      }
      if (decl.type !== 'decl') return
      if (decl.value.length <= 2048 && decl.value.includes('$'))
        decl.value = decl.value.replace(/\$[\w-]+/g, (key) => tokens.get(key) ?? key)
      if (decl.parent === root && decl.prop.startsWith('$') && decl.value.length < 500)
        tokens.set(decl.prop, decl.value)
    })
  }
  return root
}
const parse = (text, file) => parseStyles(text, file).nodes

function declarations(nodes, file) {
  return nodes
    .filter((n) => n.type === 'decl')
    .map(({ prop, value, important }) => ({
      file,
      key: prop.startsWith('--') ? prop : prop.toLowerCase().replace(/-([a-z])/g, (_, c) => c.toUpperCase()),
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
    if (color && globals.has('--color-' + color[2]) && !utilities.resolveThemeValue('--color-' + color[2])) {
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
      if (initial) decls.push({ key: node.params, value: initial.value, initial: true, important: false })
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
function computed(value, vars, { width, height, safeArea = {} }, used) {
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
    const resolved = raw && expand(raw, [...path, token])
    if (resolved) used?.add(token)
    const replacement = resolved ?? fallback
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
    .replace(/(?<![\w.])(\d+(?:\.\d+)?|\.\d+)[sld]?v(w|h|min|max)\b/gi, (raw, num, axis) => {
      const size = {
        w: width,
        h: height,
        min: Math.min(width, height),
        max: Math.max(width, height),
      }[axis.toLowerCase()]
      return Number.isFinite(size) ? Number(((size * num) / 100).toFixed(4)) + 'px' : raw
    })
}

// 단일 로컬 url만 호출자에게 넘긴다. 경로 확인과 자산 읽기는 시트 해석에서 수행하지 않는다.
function localBackground(value, file) {
  if (!file) return
  const match = /(?:^|\s)url\(\s*(["']?)([^"'()\\:?#%,<>\x00-\x1f]+?)\1\s*\)(?=$|[\s/])/i.exec(value)
  if (!match) return
  const request = match[2].trim()
  if (!request || request.startsWith('//') || (!match[1] && /\s/.test(request))) return
  const rest = value.replace(match[0], ' ').trim()
  if (rest && (/[(),]/.test(rest) || !isSafeStyle('background', rest))) return
  return { background: { file, request }, rest }
}

function inline(decls, vars, options, references) {
  const style = {}
  const result = { style }
  for (const { key, value, file, inherited } of decls) {
    if (key.startsWith('--')) continue
    const used = value.includes('var(') ? new Set() : undefined
    let val = inherited ? value : computed(value, vars, options, used)
    if (!val) continue
    if (key === 'background' || key === 'backgroundImage') {
      delete result.background
      const local = localBackground(val, file)
      if (local && (key === 'background' || !local.rest)) {
        result.background = local.background
        delete style.backgroundImage
        val = local.rest
        if (key === 'background') delete style.background
        if (!val) continue
      }
    }
    // 카드 경계 안에서 고정할 수 있는 렌더러에만 원래 위치 방식을 알린다.
    const fixed = key === 'position' && val.toLowerCase() === 'fixed'
    if (fixed) val = 'absolute'
    if (!isSafeStyle(key, val)) continue
    if (fixed) result.frameFixed = true
    else if (key === 'position') delete result.frameFixed
    // 단축 속성 뒤에 다시 지정된 개별 속성이 인라인에서도 마지막에 적용되도록 한다.
    delete style[key]
    style[key] = val
    if (used?.size) references.set(key, used)
    else if (!inherited) references.delete(key)
  }
  return result
}

function generated(decls, inherited, options, tokens) {
  const content = decls.findLast((d) => d.key === 'content')
  if (!content) return
  const vars = new Map(inherited)
  for (const { key, value } of decls) if (key.startsWith('--')) vars.set(key, value)
  const used = new Set()
  const literal = computed(content.value, vars, options, used)?.match(
    /^(["'])([^"'\\<>{}\x00-\x1f]{0,240})\1$/,
  )
  if (!literal) return
  const references = new Map()
  const result = inline(decls, vars, options, references)
  for (const name of used) tokens.add(name)
  for (const group of references.values()) for (const name of group) tokens.add(name)
  if (literal[2]) result.text = literal[2]
  return result
}

const inheritedText = new Set([
  'color',
  'font',
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'letterSpacing',
  'lineHeight',
  'textAlign',
  'textTransform',
  'whiteSpace',
  'wordBreak',
  'wordSpacing',
])

/**
 * 전달된 스타일시트에서 보드 크기와 테마에 맞는 정적 규칙만 수집한다.
 * 반환 함수는 대상의 클래스·태그·상태·dataAttrs와 바깥쪽부터 짝지은 ancestors와
 * ancestorAttrs를 대조한다. 적용한 변수 이름은 tokens에, 검증할 로컬 배경은
 * background에 분리하고 원본의 고정 위치는 frameFixed로 표시한다.
 */
export function createSheet(sources, options = {}) {
  const rules = []
  const roots = [], body = []
  let tailwind = options.tailwind
  const cache = new Map()
  const theme = options.theme ?? (options.dark ? 'dark' : 'light')
  function collect(nodes, file, parents = [], depth = 0) {
    if (depth > 24) return
    // 중첩 규칙 앞뒤의 선언을 분리해야 같은 우선순위의 뒤쪽 값이 유지된다.
    const selectors = parents.map((raw) => selector(raw, theme)).filter(Boolean)
    let pending = []
    function flush() {
      if (!pending.length) return
      const decls = declarations(pending, file)
      for (const rule of selectors) {
        if (rule.body) body.push(...decls)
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
          collect(node.nodes, file, parents, depth + 1)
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
      if (nested.every((s) => s.length <= 512)) collect(node.nodes, file, nested, depth + 1)
    }
    flush()
  }
  // 서로 다른 시트가 함께 인용돼도 실제로 import한 시트의 상수만 전달한다.
  const constants = new Map()
  for (const { text, file, partials } of sources) {
    const imports = new Map()
    for (const [request, source] of partials || []) imports.set(request, constants.get(source))
    const { nodes } = parseStyles(text, file, imports)
    if (/\.scss$/i.test(file)) {
      const values = new Map()
      for (const node of nodes)
        if (node.type === 'decl' && node.prop.startsWith('$') && node.value.length < 500 &&
            /^[#\w. %(),+-]+$/.test(node.value) && !/url\s*\(/i.test(node.value)) values.set(node.prop, node.value)
      constants.set(file, values)
    }
    collect(nodes, file)
  }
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
      for (const { key, value } of declarations(node.nodes)) if (!globals.has(key)) globals.set(key, value)
  }
  const scopes = rules.filter(
    (r) => !r.pseudo && r.decls.some((d) => d.key.startsWith('--') || inheritedText.has(d.key)),
  )
  return (
    classes = '',
    {
      tag,
      ancestors = [],
      dataAttrs,
      ancestorAttrs = [],
      ancestorTags = [],
      previous,
      active = false,
      disabled = false,
      iconTokens = [],
      nested = false,
      includeBody = false,
    } = {},
  ) => {
    const nodes = []
    const vars = new Map(globals)
    const references = new Map()
    const inherited = new Map()
    // 상위 요소의 글자색·글꼴은 해당 위치에서 계산한다. 하위 요소의 변수 재정의로
    // 이미 결정된 상속값을 다시 치환하거나 여백과 배치 속성을 복사하지 않는다.
    function inherit(decls) {
      // 실제 부모가 같은 스타일시트를 적용할 때는 DOM 상속을 사용한다.
      if (nested) return
      const text = decls.filter((d) => inheritedText.has(d.key))
      if (!text.length) return
      const { style } = inline(text, vars, options, references)
      for (const [key, value] of Object.entries(style)) inherited.set(key, { key, value, inherited: true })
    }
    inherit(roots)
    function cascade(matching) {
      const decls = matching.flatMap((r) => r.decls).sort(priority)
      for (const { key, value, initial } of decls)
        if (key.startsWith('--') && !(initial && vars.has(key))) vars.set(key, value)
      return decls
    }
    for (const [index, s] of ancestors.entries()) {
      nodes.push({ tag: ancestorTags[index], classes: new Set(words(s)), attrs: ancestorAttrs[index] })
      inherit(cascade(scopes.filter((r) => r.matches(nodes))))
    }
    nodes.push({ tag, classes: new Set(words(classes)), active, disabled, attrs: dataAttrs, previous })
    const matching = rules.filter((r) => r.matches(nodes))
    const base = []
    if (tailwind) {
      const candidates = orderedUtilities(nodes.at(-1).classes, globals)
      for (const candidate of candidates) {
        const variants = candidate.split(':')
        if ((!active && variants.includes('active')) || (!disabled && variants.includes('disabled'))) continue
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
    const result = inline([...inherited.values(), ...decls], vars, options, references)
    // 개별 카드의 루트 요소와 문서 본문을 분리한다. 원본 URL과 고정 배치 플래그는 전달하지 않는다.
    if (includeBody && body.length) {
      const { style } = inline(body.sort(priority), globals, options, new Map())
      if (Object.keys(style).length) result.bodyStyle = style
    }
    const tokens = new Set()
    for (const group of references.values()) for (const name of group) tokens.add(name)
    for (const pseudo of ['before', 'after']) {
      const pseudoDecls = matching
        .filter((r) => r.pseudo === pseudo)
        .flatMap((r) => r.decls)
        .sort(priority)
      const element = generated(pseudoDecls, vars, options, tokens)
      if (element) result[pseudo] = element
    }
    for (const key of iconTokens) {
      const value = computed('var(' + key + ')', vars, options, tokens)
      if (value && isSafeStyle('color', value)) (result.paint ??= {})[key] = value
    }
    if (tokens.size) result.tokens = [...tokens]
    return result
  }
}
