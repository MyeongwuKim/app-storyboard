import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { allowedName, resolveFile } from './files.mjs'

function requireIcon(ok, reason = 'unsupported SVG geometry') {
  if (!ok) throw Error('Invalid icon: ' + reason)
}

const geometry = {
  svg: [],
  g: [],
  path: ['d'],
  circle: ['cx', 'cy', 'r'],
  ellipse: ['cx', 'cy', 'rx', 'ry'],
  rect: ['x', 'y', 'width', 'height', 'rx', 'ry'],
  line: ['x1', 'y1', 'x2', 'y2'],
  polyline: ['points'],
  polygon: ['points'],
}
const paint = /^(?:none|currentColor|transparent|black|white|#[\da-f]{3,4}|#[\da-f]{6}|#[\da-f]{8})$/i
const oklch = /^oklch\(\d{1,3}(?:\.\d{1,6})?% \d(?:\.\d{1,6})? -?\d{1,3}(?:\.\d{1,6})?\)$/
// 반복 참조를 독립 도형으로 펼친 뒤의 예산이다. 각 그룹은 여전히 최대 128개 자식만 허용한다.
const maxVectorNodes = 384
const numeric = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?/y

function numberAt(s, offset) {
  numeric.lastIndex = offset
  const value = Number(numeric.exec(s)?.[0])
  requireIcon(Math.abs(value) <= 100000)
  return value
}
function numbers(s) {
  requireIcon(typeof s === 'string' && s.length <= 16384)
  return s
    .trim()
    .split(/\s*,\s*|\s+/)
    .map((token) => {
      const num = numberAt(token, 0)
      requireIcon(numeric.lastIndex === token.length)
      return num
    })
}

// SVG는 좌표 사이 공백과 반복 명령을 생략할 수 있고 원호의 두 플래그는 한 자리씩 읽는다.
function checkPath(s) {
  const arity = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 }
  requireIcon(/^\s*[Mm]/.test(s))
  let command,
    count = 0
  for (let i = 0; i < s.length; ) {
    const c = s[i].toLowerCase()
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (Object.hasOwn(arity, c)) {
      requireIcon(!command || (count && count % arity[command] === 0))
      command = c === 'z' ? undefined : c
      count = 0
      i++
    } else {
      requireIcon(command)
      if (c === ',') {
        requireIcon(count)
        do {
          i++
        } while (i < s.length && /\s/.test(s[i]))
      }
      if (command === 'a' && [3, 4].includes(count % 7)) {
        requireIcon(s[i] === '0' || s[i] === '1')
        i++
      } else {
        const n = numberAt(s, i)
        if (command === 'a' && count % 7 < 2) requireIcon(n >= 0)
        i = numeric.lastIndex
      }
      count++
    }
  }
  requireIcon(!command || (count && count % arity[command] === 0))
}

function record(o) {
  return o && typeof o === 'object' && Object.getPrototypeOf(o) === Object.prototype
}

/** 보드에 저장하거나 렌더링하기 전에 좌표·색·도형만 허용하고 한 아이콘의 깊이와 총량을 제한한다. */
export function checkVector(vector) {
  let nodes = 0,
    bytes = 0
  function checkNode(node, depth) {
    requireIcon(depth <= 8 && ++nodes <= maxVectorNodes && record(node) && record(node.attrs))
    const tag = depth ? node.tag : 'svg'
    requireIcon(typeof tag === 'string' && Object.hasOwn(geometry, tag) && (!depth || tag !== 'svg'))
    const group = tag === 'svg' || tag === 'g'
    const fields = [depth ? 'tag' : 'viewBox', 'attrs', ...(group ? ['children'] : [])]
    requireIcon(Object.keys(node).length === fields.length && fields.every((k) => Object.hasOwn(node, k)))
    for (const [key, value] of Object.entries(node.attrs)) {
      requireIcon(typeof value === 'string' && value.length <= 16384 && (bytes += value.length) <= 65536)
      if (key === 'fill' || key === 'stroke' || key === 'color')
        requireIcon(paint.test(value) || oklch.test(value))
      else if (depth && key === 'clip-path') {
        const matched = value.match(/^path\("([^"]+)"\)$/)
        requireIcon(matched)
        checkPath(matched[1])
      } else if (!depth && key === 'preserveAspectRatio')
        requireIcon(/^(?:none|x(?:Min|Mid|Max)Y(?:Min|Mid|Max)(?: (?:meet|slice))?)$/.test(value))
      else if (key === 'transform') {
        requireIcon(
          value.length < 256 && /^(?:(?:translate|rotate|scale|skew[XY])\([^()]+\)\s*)+$/.test(value),
        )
        for (const [, fn, params] of value.matchAll(/(\w+)\(([^()]+)\)/g)) {
          const args = numbers(params)
          if (fn.startsWith('skew')) requireIcon(args.length === 1 && Math.abs(args[0]) < 90)
          else requireIcon((fn === 'rotate' ? [1, 3] : [1, 2]).includes(args.length))
        }
      } else if (key === 'stroke-linecap') requireIcon(/^(butt|round|square)$/.test(value))
      else if (key === 'stroke-linejoin') requireIcon(/^(miter|round|bevel)$/.test(value))
      else if (key === 'fill-rule' || key === 'clip-rule') requireIcon(/^(nonzero|evenodd)$/.test(value))
      else if (
        ['opacity', 'fill-opacity', 'stroke-opacity', 'stroke-width', 'stroke-miterlimit'].includes(key)
      ) {
        const [n, next] = numbers(value)
        requireIcon(next === undefined && n >= 0 && n <= (key.endsWith('opacity') ? 1 : 1000))
      } else {
        requireIcon(geometry[tag].includes(key))
        if (key === 'd') checkPath(value)
        else {
          const values = numbers(value)
          if (key === 'points') requireIcon(values.length >= 4 && values.length % 2 === 0)
          else requireIcon(values.length === 1 && (!/^(r[xy]?|width|height)$/.test(key) || values[0] >= 0))
        }
      }
    }
    if (group) {
      requireIcon(Array.isArray(node.children) && node.children.length > 0 && node.children.length <= 128)
      for (const child of node.children) checkNode(child, depth + 1)
    } else if (tag === 'path') requireIcon(node.attrs.d)
    else if (tag === 'polygon' || tag === 'polyline') requireIcon(node.attrs.points)
  }
  requireIcon(record(vector) && typeof vector.viewBox === 'string' && vector.viewBox.length <= 100)
  const box = numbers(vector.viewBox)
  requireIcon(box.length === 4 && box[2] > 0 && box[3] > 0)
  checkNode(vector, 0)
  return nodes
}

function parse(code, jsx = false) {
  const source = ts.createSourceFile(
    'icon',
    code,
    ts.ScriptTarget.Latest,
    true,
    jsx ? ts.ScriptKind.TSX : ts.ScriptKind.JS,
  )
  requireIcon(!source.parseDiagnostics.length, 'syntax')
  return source.statements
}
function literal(n) {
  if (n && (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n))) return n.text
  if (
    n &&
    ts.isPrefixUnaryExpression(n) &&
    n.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(n.operand)
  )
    return '-' + n.operand.text
  throw Error('Invalid icon: dynamic expression')
}
function properties(object) {
  requireIcon(ts.isObjectLiteralExpression(object))
  return Object.fromEntries(
    object.properties.map((p) => {
      requireIcon(ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)))
      return [p.name.text, p.initializer]
    }),
  )
}

// 기존 허용 목록의 6자리 HEX로 정확히 변환할 수 있는 정적 RGB만 다룬다.
function staticPaint(value) {
  if (typeof value !== 'string') return value
  const match = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i.exec(value)
  if (!match) return value
  const channels = match.slice(1).map(Number)
  requireIcon(channels.every(n => n <= 255))
  return '#' + channels.map(n => n.toString(16).padStart(2, '0')).join('')
}
function shape(tag, raw, children) {
  const attrs = Object.fromEntries(
    Object.entries(raw)
      .filter(
        ([key]) =>
          !['key', 'id', 'className', 'class', 'aria-hidden', 'role', 'focusable', 'data-slot'].includes(key),
      )
      .map(([key, val]) => [
        key === 'preserveAspectRatio' ? key : key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()),
        ['fill', 'stroke', 'color'].includes(key) ? staticPaint(val) : val,
      ]),
  )
  if (tag === 'svg' || tag === 'symbol') {
    const { 'view-box': viewBox, xmlns, version, width, height, ...styles } = attrs
    requireIcon(version === undefined || version === '1.0' || version === '1.1')
    requireIcon(!xmlns || xmlns === 'http://www.w3.org/2000/svg')
    return { viewBox: viewBox ?? '0 0 ' + width + ' ' + height, attrs: styles, children }
  }
  return { tag, attrs, ...(children.length ? { children } : {}) }
}
const opening = (node) => (ts.isJsxElement(node) ? node.openingElement : node)
const reactFragment = (type) =>
  ts.isPropertyAccessExpression(type) && type.expression.text === 'React' && type.name.text === 'Fragment'
function jsxShape(node, depth = 0, xml = false, args = new Map(), local) {
  requireIcon(depth <= 8 && (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)))
  const { tagName, attributes } = opening(node)
  if (local) requireIcon(--local.remaining >= 0 && attributes.properties.length <= 32)
  const keys = local && new Set()
  const use = local && tagName.text === 'use'
  const attrs = []
  let href
  for (const p of attributes.properties) {
    if (!xml && ts.isJsxSpreadAttribute(p) && depth === 0) continue
    if (!xml && ts.isJsxAttribute(p) && p.name.text === 'aria-hidden' && !p.initializer) continue
    requireIcon(ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && p.initializer)
    const key = p.name.text
    if (keys) {
      requireIcon(key.length <= 128)
      const normalized = key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())
      requireIcon(!keys.has(normalized))
      keys.add(normalized)
    }
    if (!xml && depth === 0 && (['className', 'width', 'height', 'ref'].includes(key) || /^aria-/.test(key)))
      continue
    const expr = p.initializer
    const val = !xml && ts.isJsxExpression(expr) ? expr.expression : expr
    if (local && key === 'clipPath') {
      requireIcon(ts.isTemplateExpression(val) && val.head.text === 'url(#' && val.templateSpans.length === 1)
      const part = val.templateSpans[0]
      requireIcon(part.literal.text === ')' && ts.isIdentifier(part.expression))
      const d = local.clips.get(part.expression.text)
      requireIcon(d)
      attrs.push([key, 'path("' + d + '")'])
      continue
    }
    if (local && key === 'id') {
      requireIcon(local.definitions.has(node))
      continue
    }
    if (use && key === 'href') {
      requireIcon(!href && val)
      href = val
      continue
    }
    if (key === 'strokeWidth' && val && ts.isIdentifier(val) && val.text === key && args.has('children'))
      continue
    if (use && key === 'transform' && val && ts.isTemplateExpression(val)) {
      attrs.push([key, numericTransform(val, args)])
      continue
    }
    let value = literal(val && ts.isIdentifier(val) && args.has(val.text) ? args.get(val.text) : val)
    if (local && ['fill', 'stroke', 'color'].includes(key) && /^var\(--[\w-]+\)$/.test(value))
      value = local.colors.get(value.slice(4, -1))
    attrs.push([key, value])
  }
  function childrenOf(nodes, level) {
    requireIcon(level <= 8)
    if (local) requireIcon((local.visits -= nodes.length) >= 0)
    return nodes.flatMap((n) => {
      if ((ts.isJsxText(n) && !n.text.trim()) || (ts.isJsxExpression(n) && !xml && !n.expression)) return []
      if (!xml && ts.isJsxFragment(n)) return childrenOf(n.children, level + 1)
      if (!xml && ts.isJsxElement(n) && reactFragment(opening(n).tagName)) {
        requireIcon(!opening(n).attributes.properties.length)
        return childrenOf(n.children, level + 1)
      }
      if (ts.isJsxExpression(n) && ts.isIdentifier(n.expression) && args.has(n.expression.text)) {
        const arg = args.get(n.expression.text)
        return (Array.isArray(arg) ? arg : ts.isJsxFragment(arg) ? arg.children : [arg])
          .filter((c) => !ts.isJsxText(c) || c.text.trim())
          .map((c) => jsxShape(c, level + 1))
      }
      if (local?.slot === n) return childrenOf(local.fragment.children, level + 1)
      if (local && local.blocks.has(n)) return []
      if (local && ts.isJsxExpression(n)) return repeatedUse(n.expression, level + 1, local)
      return [jsxShape(n, level + 1, xml, undefined, local)]
    })
  }
  if (use) {
    requireIcon(href && !node.children?.length)
    return shape('g', Object.fromEntries(attrs), [local.expand(href, depth + 1)])
  }
  return shape(tagName.text, Object.fromEntries(attrs), childrenOf(node.children ?? [], depth))
}

// 숫자 리터럴 배열의 값과 인덱스만 transform에 대입한다. 결과는 일반 SVG와 같은 좌표 검사를 거친다.
function numericTransform(expr, args) {
  function operand(n) {
    const v = ts.isIdentifier(n) ? args.get(n.text) : n
    requireIcon(v && ts.isNumericLiteral(v) && Number(v.text) <= 100000)
    return Number(v.text)
  }
  requireIcon(expr.templateSpans.length <= 8 && expr.end - expr.pos <= 512)
  let value = expr.head.text
  for (const { expression: n, literal: suffix } of expr.templateSpans) {
    const product = ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AsteriskToken
    value += (product ? operand(n.left) * operand(n.right) : operand(n)) + suffix.text
    requireIcon(value.length < 256)
  }
  return value
}
function repeatedUse(expr, depth, local) {
  requireIcon(
    ts.isCallExpression(expr) &&
      ts.isPropertyAccessExpression(expr.expression) &&
      expr.expression.name.text === 'map' &&
      expr.arguments.length === 1,
  )
  const list = expr.expression.expression,
    cb = expr.arguments[0]
  requireIcon(
    ts.isArrayLiteralExpression(list) &&
      list.elements.length > 0 &&
      list.elements.length <= 64 &&
      ts.isArrowFunction(cb) &&
      cb.parameters.length === 2 &&
      cb.parameters.every(
        (p) => ts.isIdentifier(p.name) && !p.initializer && !p.dotDotDotToken && !local.ids.has(p.name.text),
      ),
  )
  const [item, index] = cb.parameters.map((p) => p.name.text)
  const body = ts.isParenthesizedExpression(cb.body) ? cb.body.expression : cb.body
  requireIcon(item !== index && ts.isJsxSelfClosingElement(body) && body.tagName.text === 'use')
  return list.elements.map((n, i) => {
    requireIcon(ts.isNumericLiteral(n))
    const values = new Map([
      [item, n],
      [index, ts.factory.createNumericLiteral(i)],
    ])
    return jsxShape(body, depth, false, values, local)
  })
}

// 같은 SVG의 직계 defs 안에서만 대상을 찾는다. useId의 실행 결과 대신 해당 지역 상수의 이름을 구분자로 쓴다.
function inlineSvg(root, source, props, resolveFragment) {
  const nodes = root.children.filter((n) => !ts.isJsxText(n) || n.text.trim())
  const slot =
    nodes.length === 1 && ts.isJsxSelfClosingElement(nodes[0]) && /^[A-Z]/.test(nodes[0].tagName.text)
      ? nodes[0]
      : null
  let fragment
  if (slot) {
    requireIcon(!slot.attributes.properties.length)
    const info = imported(source, slot.tagName.text)
    requireIcon(info && resolveFragment)
    source = resolveFragment(info[0])
    fragment = returned(component(source, info[1]))
    requireIcon(ts.isJsxFragment(fragment))
  }
  const contents = fragment || root
  const blocks = new Set(
    contents.children.filter((n) => ts.isJsxElement(n) && opening(n).tagName.text === 'defs'),
  )
  const clips = new Map()
  if (
    !blocks.size &&
    !props &&
    !slot &&
    !contents.children.some((n) => ts.isJsxElement(n) && opening(n).tagName.text === 'clipPath')
  )
    return jsxShape(root)
  const ids = new Set()
  const hooks = new Set()
  for (const s of source) {
    if (!ts.isImportDeclaration(s) || s.moduleSpecifier.text !== 'react' || s.importClause?.isTypeOnly)
      continue
    for (const ref of s.importClause?.namedBindings?.elements ?? [])
      if (!ref.isTypeOnly && (ref.propertyName ?? ref.name).text === 'useId') hooks.add(ref.name.text)
  }
  let scope = contents.parent
  while (scope && !ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent
  for (const s of scope.statements) {
    if (!ts.isVariableStatement(s) || !(s.declarationList.flags & ts.NodeFlags.Const) || s.end > contents.pos)
      continue
    for (const d of s.declarationList.declarations) {
      const call = d.initializer
      if (!call || !ts.isCallExpression(call) || call.arguments.length || !ts.isIdentifier(call.expression))
        continue
      if (hooks.has(call.expression.text) && ts.isIdentifier(d.name)) ids.add(d.name.text)
    }
  }
  function key(value, link) {
    requireIcon(value)
    if (ts.isStringLiteralLike(value)) {
      const id = link ? value.text.slice(1) : value.text
      requireIcon((!link || value.text.startsWith('#')) && /^[\w.-]{1,128}$/.test(id))
      return id
    }
    if (link) {
      requireIcon(
        ts.isTemplateExpression(value) &&
          value.head.text === '#' &&
          value.templateSpans.length === 1 &&
          value.templateSpans[0].literal.text === '',
      )
      value = value.templateSpans[0].expression
    }
    requireIcon(ts.isIdentifier(value) && ids.has(value.text))
    return ':' + value.text
  }
  const targets = new Map()
  for (const block of blocks) {
    requireIcon(!opening(block).attributes.properties.length)
    for (const n of block.children) {
      if (ts.isJsxText(n) && !n.text.trim()) continue
      requireIcon(ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n))
      const { tagName, attributes } = opening(n)
      requireIcon(Object.hasOwn(geometry, tagName.text) && tagName.text !== 'svg')
      const matches = attributes.properties.filter((p) => p.name?.text === 'id')
      requireIcon(matches.length === 1 && matches[0].initializer)
      const init = matches[0].initializer
      const id = key(ts.isJsxExpression(init) ? init.expression : init, false)
      requireIcon(!targets.has(id) && targets.size < 128)
      targets.set(id, n)
    }
  }
  // 컴포넌트 내부 useId 하나에 연결되는 단일 경로만 허용한다. URL과 ID는 내보내지 않는다.
  for (const node of contents.children) {
    if (!ts.isJsxElement(node) || opening(node).tagName.text !== 'clipPath') continue
    const attrs = opening(node).attributes.properties
    requireIcon(
      attrs.length === 1 &&
        attrs[0].name?.text === 'id' &&
        attrs[0].initializer &&
        ts.isJsxExpression(attrs[0].initializer),
    )
    const id = attrs[0].initializer.expression
    const children = node.children.filter((n) => !ts.isJsxText(n) || n.text.trim())
    requireIcon(id && ts.isIdentifier(id) && ids.has(id.text) && !clips.has(id.text) && children.length === 1)
    const path = jsxShape(children[0], 1)
    requireIcon(path.tag === 'path' && Object.keys(path.attrs).length === 1 && path.attrs.d)
    checkPath(path.attrs.d)
    clips.set(id.text, path.attrs.d)
    blocks.add(node)
  }
  const active = new Set(),
    visited = new Set()
  const local = {
    slot,
    fragment,
    clips,
    blocks,
    definitions: new Set(targets.values()),
    remaining: maxVectorNodes,
    // 공백, 주석, Fragment도 반복될 수 있어 도형 수와 별도로 순회 횟수를 제한한다.
    visits: 4096,
    ids,
    colors: new Map(Object.entries(props ?? {})),
    expand(href, depth) {
      const target = targets.get(key(href, true))
      requireIcon(target && !active.has(target), 'missing or cyclic local reference')
      active.add(target)
      visited.add(target)
      const result = jsxShape(target, depth, false, undefined, local)
      active.delete(target)
      return result
    },
  }
  const result = jsxShape(root, 0, false, undefined, local)
  requireIcon(visited.size === targets.size)
  return result
}
function svg(code, id) {
  const statements = parse(code.replace(/^\s*<\?xml[^>]*\?>/, '').replace(/<!--[\s\S]*?-->/g, ''), true)
  requireIcon(statements.length === 1 && ts.isExpressionStatement(statements[0]))
  let node = statements[0].expression
  requireIcon(ts.isJsxElement(node) && opening(node).tagName.text === 'svg')
  if (id) {
    const symbols = []
    function visit(n) {
      if (!ts.isJsxElement(n)) return
      const el = opening(n)
      if (
        el.tagName.text === 'symbol' &&
        el.attributes.properties.some((a) => a.name?.text === 'id' && a.initializer?.text === id)
      )
        symbols.push(n)
      else if (el.tagName.text === 'svg' || el.tagName.text === 'defs') n.children.forEach(visit)
    }
    visit(node)
    requireIcon(symbols.length === 1, 'missing or ambiguous symbol')
    node = symbols[0]
  }
  return jsxShape(node, 0, true)
}

function component(statements, name) {
  for (const s of statements) {
    if (name === 'default' && ts.isExportAssignment(s))
      return ts.isIdentifier(s.expression) ? component(statements, s.expression.text) : s.expression
    if (
      ts.isFunctionDeclaration(s) &&
      (s.name?.text === name ||
        (name === 'default' && s.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)))
    )
      return s
    if (ts.isVariableStatement(s)) {
      const variable = s.declarationList.declarations.find((d) => d.name.text === name)
      if (variable) return variable.initializer
    }
  }
  throw Error('Invalid icon: missing definition')
}
function returned(fn) {
  requireIcon(fn?.body)
  let value = fn.body
  if (ts.isBlock(value)) {
    const returns = value.statements.filter(ts.isReturnStatement)
    requireIcon(returns.length === 1)
    value = returns[0].expression
  }
  while (ts.isParenthesizedExpression(value)) value = value.expression
  return value
}
function imported(statements, name) {
  for (const s of statements) {
    const clause = ts.isImportDeclaration(s) && s.importClause
    if (!clause || clause.isTypeOnly) continue
    if (clause.name?.text === name) return [s.moduleSpecifier.text, 'default']
    const found = clause.namedBindings?.elements?.find((e) => !e.isTypeOnly && e.name.text === name)
    if (found) return [s.moduleSpecifier.text, found.propertyName?.text ?? name]
  }
}

// 경로를 직접 지정한 경우에도 import나 JSX의 실제 자산 참조를 확인한다.
function referencesSvg(statements, request) {
  function visit(node) {
    if (ts.isImportDeclaration(node)) return node.moduleSpecifier.text === request
    if (ts.isJsxAttribute(node) && ['href', 'xlinkHref', 'src'].includes(node.name.text)) {
      const n = node.initializer
      const value = n && ts.isJsxExpression(n) ? n.expression : n
      return value && ts.isStringLiteralLike(value) && value.text === request
    }
    return ts.forEachChild(node, visit)
  }
  return statements.some(visit)
}

// pnpm 패키지 링크는 저장소 내부의 동일 패키지로만 허용한다. 개별 파일의 우회 링크는 허용하지 않는다.
export function packageReader(root, importer, pkg, files) {
  let dir = path.posix.dirname(importer)
  while (true) {
    const relative = path.posix.join(dir, 'node_modules', pkg)
    const full = path.join(root, relative)
    if (fs.existsSync(full)) {
      const base = fs.realpathSync(full)
      requireIcon(
        base.startsWith(root + path.sep) && base.endsWith(path.sep + path.join('node_modules', pkg)),
        'package outside project',
      )
      return function read(paths, optional = false, limit = 2500000) {
        for (const file of paths) {
          const target = path.join(base, file)
          if (!fs.existsSync(target)) continue
          requireIcon(target.startsWith(base + path.sep) && fs.realpathSync(target) === target)
          const stat = fs.statSync(target)
          requireIcon(stat.isFile() && stat.size <= limit, 'package file too large')
          files.push(relative + '/' + file)
          return fs.readFileSync(target, 'utf8')
        }
        requireIcon(optional, 'missing package file')
      }
    }
    requireIcon(dir !== '.', 'package not installed')
    dir = path.posix.dirname(dir)
  }
}

function attributes(expr) {
  return Object.fromEntries(Object.entries(properties(expr)).map(([key, n]) => [key, literal(n)]))
}
function genIcon(node, depth = 0) {
  requireIcon(depth <= 8)
  const { tag, attr, child } = properties(node)
  const attrs = attributes(attr)
  if (!depth) attrs.fill ??= 'currentColor'
  return shape(literal(tag), attrs, child?.elements.map((c) => genIcon(c, depth + 1)) ?? [])
}

function lucide(read, name) {
  const index = read(['dist/esm/lucide-react.mjs', 'dist/esm/lucide-react.js'], true, 2500000)
  const entry =
    index &&
    parse(index).find(
      (s) => ts.isExportDeclaration(s) && s.exportClause?.elements?.some((e) => e.name.text === name),
    )
  const spec = entry?.moduleSpecifier?.text
  if (index) requireIcon(/^\.\/icons\/[a-z0-9-]+\.m?js$/.test(spec), 'unknown Lucide export')
  const stem = kebab(name)
  const code = read(
    spec
      ? ['dist/esm/' + spec.slice(2)]
      : ['dist/esm/icons/' + stem + '.mjs', 'dist/esm/icons/' + stem + '.js'],
  )
  const statements = parse(code)
  const call = statements
    .filter(ts.isVariableStatement)
    .flatMap((s) => [...s.declarationList.declarations])
    .map((d) => d.initializer)
    .find((n) => n && ts.isCallExpression(n) && n.expression.text === 'createLucideIcon')
  let list = call?.arguments[1],
    size = '24'
  if (call?.arguments.length === 1) {
    const arg = call.arguments[0]
    const data = properties(ts.isIdentifier(arg) ? component(statements, arg.text) : arg)
    list = data.node
    if (data.size) size = literal(data.size)
  }
  if (list && ts.isIdentifier(list)) list = component(statements, list.text)
  requireIcon(list && ts.isArrayLiteralExpression(list), 'missing Lucide geometry')
  const children = list.elements.map((tuple) => {
    requireIcon(ts.isArrayLiteralExpression(tuple) && tuple.elements.length === 2)
    return shape(literal(tuple.elements[0]), attributes(tuple.elements[1]), [])
  })
  return {
    viewBox: '0 0 ' + size + ' ' + size,
    attrs: {
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    },
    children,
  }
}

const callee = (node) => node.expression.name?.text ?? node.expression.text
function reactElement(expr, depth = 0) {
  requireIcon(depth <= 8 && ts.isCallExpression(expr) && callee(expr) === 'createElement')
  const [type, props, ...children] = expr.arguments
  let object = props
  if (!depth && ts.isCallExpression(props) && ['_extends', 'assign'].includes(callee(props)))
    object = props.arguments.find((n) => ts.isObjectLiteralExpression(n) && n.properties.length)
  requireIcon(object && ts.isObjectLiteralExpression(object))
  const pairs = []
  for (const p of object.properties) {
    if (!depth && ts.isSpreadAssignment(p)) continue
    requireIcon(ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)))
    const key = p.name.text
    if (!depth && ['width', 'height', 'ref', 'aria-labelledby'].includes(key)) continue
    const value = p.initializer
    pairs.push([
      key,
      !depth && key === 'stroke' && ts.isIdentifier(value) && value.text === 'color'
        ? 'currentColor'
        : literal(value),
    ])
  }
  // Heroicons는 접근성용 title을 조건부로 전달한다. 이 노드는 표시할 도형에서 제외한다.
  return shape(
    literal(type),
    Object.fromEntries(pairs),
    children
      .filter(
        (n) =>
          !(
            ts.isConditionalExpression(n) &&
            ts.isCallExpression(n.whenTrue) &&
            n.whenTrue.arguments[0]?.text === 'title' &&
            n.whenFalse.kind === ts.SyntaxKind.NullKeyword
          ),
      )
      .map((n) => reactElement(n, depth + 1)),
  )
}

const kebab = (name) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([a-zA-Z])(\d)/g, '$1-$2')
    .toLowerCase()

// 정적 객체 항목과 그 항목을 감싸는 지역 SVG 함수의 리터럴 인자만 치환한다.
function dictionary(source, binding) {
  const [id, key] = binding.split('.')
  const item = properties(component(source, id))[key]
  requireIcon(item)
  if (!ts.isCallExpression(item)) return jsxShape(item)
  requireIcon(ts.isIdentifier(item.expression))
  const draw = component(source, item.expression.text)
  const args = new Map(draw.parameters.map((p, i) => [p.name.text, item.arguments[i] || p.initializer]))
  return jsxShape(returned(draw), 0, false, args)
}

// 애니메이션 라이브러리의 단일 아이콘 번들에서 JSX 런타임에 전달되는 고정 도형만 읽는다.
function motionIcon(root, importer, request, name, files) {
  const read = packageReader(root, importer, '@animateicons/react', files)
  const entry = parse(read(['dist/icons/' + request.split('/').slice(2).join('/') + '.js']))
  const mod = entry.find((s) => ts.isImportDeclaration(s) && s.importClause)?.moduleSpecifier.text
  requireIcon(/^\.\.\/\.\.\/chunk-[A-Za-z0-9]+\.js$/.test(mod))
  const code = read(['dist/' + path.posix.basename(mod)])
  requireIcon(code.includes('.displayName="' + name + '"'))
  const roots = []
  function visit(n) {
    if (ts.isCallExpression(n) && n.arguments[0]?.name?.text === 'svg') roots.push(n)
    ts.forEachChild(n, visit)
  }
  parse(code).forEach(visit)
  requireIcon(roots.length === 1)
  function readNode(n, depth = 0) {
    requireIcon(depth < 9 && ts.isCallExpression(n))
    const [tag, props] = n.arguments
    const { children, ...attrs } = properties(props)
    const pairs = Object.entries(attrs).filter(
      ([k]) =>
        !['width', 'height', 'animate', 'initial', 'style', 'custom', 'variants', 'transition'].includes(k),
    )
    return shape(
      tag.name?.text || literal(tag),
      Object.fromEntries(pairs.map(([k, v]) => [k, literal(v)])),
      children
        ? (ts.isArrayLiteralExpression(children) ? children.elements : [children]).map((c) =>
            readNode(c, depth + 1),
          )
        : [],
    )
  }
  return { vector: readNode(roots[0]), notice: read(['LICENSE'], true, 16384) }
}
// MUI의 ESM 기본 내보내기에서 createSvgIcon에 전달한 리터럴만 읽는다.
// SvgIcon의 기본 좌표계와 채우기 색을 적용하고 Fragment는 자식의 순서만 유지한다.
function materialIcon(read, name) {
  const source = parse(read(['esm/' + name + '.js', name + '.js']))
  const call = source.find(ts.isExportAssignment)?.expression
  requireIcon(call && ts.isCallExpression(call) && call.expression.text === 'createSvgIcon')
  function childrenOf(node, depth = 0) {
    requireIcon(node && depth <= 8)
    if (ts.isArrayLiteralExpression(node)) {
      requireIcon(node.elements.length <= 128)
      return node.elements.flatMap((item) => childrenOf(item, depth + 1))
    }
    requireIcon(ts.isCallExpression(node) && /^_?jsxs?$/.test(node.expression.text))
    const [type, props] = node.arguments
    requireIcon(type && props)
    const { children, ...attrs } = properties(props)
    const childrenList = children ? childrenOf(children, depth + 1) : []
    if (reactFragment(type) || (ts.isIdentifier(type) && /^_?Fragment$/.test(type.text))) {
      requireIcon(!Object.keys(attrs).length)
      return childrenList
    }
    const values = Object.fromEntries(Object.entries(attrs).map(([key, expr]) => [key, literal(expr)]))
    return [shape(literal(type), values, childrenList)]
  }
  return shape('svg', { viewBox: '0 0 24 24', fill: 'currentColor' }, childrenOf(call.arguments[0]))
}
function installed(root, importer, request, name, files) {
  const material = /^@mui\/icons-material(?:\/([A-Z][A-Za-z0-9]*)(?:\.js)?)?$/.exec(request)
  if (material) {
    requireIcon(material[1] ? name === 'default' : /^[A-Z][A-Za-z0-9]*$/.test(name))
    const read = packageReader(root, importer, '@mui/icons-material', files)
    return { vector: materialIcon(read, material[1] ?? name), notice: read(['LICENSE'], true, 16384) }
  }
  requireIcon(
    /^[A-Za-z][A-Za-z0-9]*$/.test(name) &&
      /^(lucide-react|react-icons\/[a-z][a-z0-9]{0,9}|react-feather|@heroicons\/react\/(?:16|20|24)\/(?:outline|solid))$/.test(
        request,
      ),
    'unsupported icon package',
  )
  const pkg = request.startsWith('@') ? '@heroicons/react' : request.split('/')[0]
  const set = request.slice(pkg.length + 1)
  const read = packageReader(root, importer, pkg, files)
  let vector
  if (pkg === 'lucide-react') vector = lucide(read, name)
  else if (pkg === 'react-icons') {
    const statements = parse(read([set + '/index.mjs', set + '/index.esm.js', set + '/index.js']))
    const expr = returned(component(statements, name))
    requireIcon(
      ts.isCallExpression(expr) &&
        ts.isCallExpression(expr.expression) &&
        expr.expression.expression.text === 'GenIcon',
    )
    vector = genIcon(expr.expression.arguments[0])
  } else {
    const paths =
      pkg === 'react-feather'
        ? ['dist/icons/' + kebab(name) + '.js', 'dist/index.es.js', 'dist/index.js']
        : [set + '/esm/' + name + '.js', set + '/' + name + '.js']
    let fn = component(parse(read(paths)), name)
    if (ts.isCallExpression(fn) && callee(fn) === 'forwardRef') fn = fn.arguments[0]
    vector = reactElement(returned(fn))
  }
  return { vector, notice: read(['LICENSE', 'LICENSE.md', 'LICENSE.txt'], true, 16384) }
}

// SVG 전용 리터럴 데이터만 읽는다. 외부 호출이나 임의의 JS 표현식은 지원하지 않는다.
function dataVector(statements, name, props, load) {
  const fn = component(statements, name)
  const values = new Map(Object.entries(props))
  const lookup = (expr, env) => {
    if (ts.isIdentifier(expr)) {
      const key = expr.text
      if (!env.has(key)) {
        const [source] = imported(statements, key) || []
        requireIcon(source && /^\.\.?\//.test(source) && source.endsWith('.json'))
        env.set(key, load(source))
      }
      const value = env.get(key)
      return typeof value === 'function' ? value() : value
    }
    if (ts.isPropertyAccessExpression(expr)) {
      const data = lookup(expr.expression, env)
      requireIcon(record(data) && Object.hasOwn(data, expr.name.text))
      return data[expr.name.text]
    }
    if (ts.isTemplateExpression(expr)) {
      requireIcon(
        /^var\(--[\w-]+,\s*$/.test(expr.head.text) &&
          expr.templateSpans.length === 1 &&
          expr.templateSpans[0].literal.text === ')',
      )
      return lookup(expr.templateSpans[0].expression, env)
    }
    const raw = literal(expr)
    if (/^var\(--[\w-]+\)$/.test(raw)) return env.get(raw.slice(4, -1))
    return raw
  }
  function locals(body, env) {
    if (!ts.isBlock(body)) return
    for (const s of body.statements)
      if (ts.isVariableStatement(s))
        for (const d of s.declarationList.declarations) {
          const expr = d.initializer
          if (!expr) continue
          if (
            ts.isElementAccessExpression(expr) &&
            ts.isIdentifier(expr.expression) &&
            ts.isIdentifier(expr.argumentExpression)
          ) {
            let obj = component(statements, expr.expression.text)
            if (ts.isAsExpression(obj)) obj = obj.expression
            const k = env.get(expr.argumentExpression.text),
              variants = properties(obj)
            requireIcon(Object.hasOwn(variants, k))
            env.set(d.name.text, attributes(variants[k]))
          } else if (ts.isArrayBindingPattern(d.name)) {
            const scope = new Map(env)
            d.name.elements.forEach((it, i) => {
              if (ts.isBindingElement(it))
                env.set(it.name.text, () => {
                  const array = lookup(expr, scope)
                  requireIcon(Array.isArray(array))
                  return array[i]
                })
            })
          }
        }
  }
  let remaining = 128
  function nodes(n, env, depth) {
    requireIcon(n && depth <= 8 && --remaining >= 0)
    const sub = (c, scope = env) => nodes(c, scope, depth + 1)
    if (ts.isJsxText(n) && !n.text.trim()) return []
    if (ts.isParenthesizedExpression(n)) return sub(n.expression)
    if (ts.isJsxFragment(n)) return n.children.flatMap((c) => sub(c))
    if (ts.isJsxExpression(n)) {
      const v = n.expression
      if (!v) return []
      if (
        ts.isConditionalExpression(v) &&
        ts.isIdentifier(v.condition) &&
        v.whenFalse.kind === ts.SyntaxKind.NullKeyword &&
        ts.isJsxElement(v.whenTrue) &&
        opening(v.whenTrue).tagName.text === 'title'
      )
        return []
      if (
        ts.isBinaryExpression(v) &&
        v.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
        ts.isIdentifier(v.left)
      ) {
        const flag = env.get(v.left.text)
        requireIcon(flag === 'true' || flag === 'false')
        return flag === 'true' ? sub(v.right) : []
      }
      requireIcon(
        ts.isCallExpression(v) &&
          ts.isPropertyAccessExpression(v.expression) &&
          v.expression.name.text === 'map',
      )
      const items = lookup(v.expression.expression, env),
        cb = v.arguments[0]
      requireIcon(
        Array.isArray(items) && items.length <= 64 && ts.isArrowFunction(cb) && cb.parameters.length === 1,
      )
      return items.flatMap((it) => sub(cb.body, new Map(env).set(cb.parameters[0].name.text, it)))
    }
    requireIcon(ts.isJsxSelfClosingElement(n) || ts.isJsxElement(n))
    const { tagName, attributes: attrs } = opening(n),
      tag = tagName.text
    const raw = Object.create(null)
    for (const a of attrs.properties) {
      if (ts.isJsxSpreadAttribute(a)) {
        if (tag === 'svg' && ts.isIdentifier(a.expression)) continue
        const object = lookup(a.expression, env)
        requireIcon(record(object))
        Object.assign(raw, object)
        continue
      }
      const key = a.name.text
      if (
        ['key', 'ref', 'role', 'focusable', 'className'].includes(key) ||
        /^(aria-|data-)/.test(key) ||
        (tag === 'svg' && ['width', 'height'].includes(key))
      )
        continue
      requireIcon(a.initializer)
      raw[key] = lookup(ts.isJsxExpression(a.initializer) ? a.initializer.expression : a.initializer, env)
    }
    // 단일 리터럴 분기의 도형을 반환하는 로컬 자식만 인라인한다.
    if (/^[A-Z]/.test(tag)) {
      const body = component(statements, tag).body,
        scope = new Map(env)
      locals(body, scope)
      const sw = body.statements.find(ts.isSwitchStatement)
      requireIcon(sw && ts.isIdentifier(sw.expression) && Object.hasOwn(raw, sw.expression.text))
      const clauses = sw.caseBlock.clauses
      const branch =
        clauses.find((c) => ts.isCaseClause(c) && literal(c.expression) === raw[sw.expression.text]) ||
        clauses.find(ts.isDefaultClause)
      requireIcon(branch?.statements.length === 1 && ts.isReturnStatement(branch.statements[0]))
      return sub(branch.statements[0].expression, scope)
    }
    for (const [k, v] of Object.entries(raw)) {
      requireIcon(typeof v === 'string' || Number.isFinite(v))
      raw[k] = String(v)
    }
    return [
      shape(
        tag,
        raw,
        (n.children || []).flatMap((c) => sub(c)),
      ),
    ]
  }
  locals(fn.body, values)
  const [root] = nodes(returned(fn), values, 0)
  return root
}

/**
 * React 바인딩 또는 svg@행번호의 정적 도형을 구문 트리에서 읽는다.
 * 경로 검증 후 읽기를 시도할 때마다 files에 추가해 추출 실패 시에도 근거를 남긴다.
 */
export function readVector(root, importer, binding, props, files = [], resolveLocal) {
  root = fs.realpathSync(root)
  function read(name) {
    const full = resolveFile(root, name)
    files.push(name)
    return fs.readFileSync(full, 'utf8')
  }
  requireIcon(/\.[cm]?[jt]sx?$/.test(importer) && typeof binding === 'string' && binding.length <= 512)
  function local(file, statements, name) {
    if (props && Object.keys(props).length) {
      try {
        return jsxShape(returned(component(statements, name)))
      } catch {
        /* 바인딩이 필요한 도형만 데이터 경로로 처리한다. */
      }
    }
    if (props)
      return dataVector(statements, name, props, (request) => {
        const rel = path.posix.join(path.posix.dirname(file), request)
        requireIcon(
          /(?:^|\/)(?:assets|icons|images)\//.test(rel) &&
            !/(?:private|user|profile|upload|storage|account|photo|token)/i.test(rel),
        )
        return JSON.parse(read(rel))
      })
    return jsxShape(returned(component(statements, name)))
  }
  const code = read(importer)
  const source = parse(code, true)
  const info = imported(source, binding)
  const [request, name] = info ?? [binding, binding]
  let vector, notice
  if (/^\.\.?\//.test(request)) {
    const [file, fragment, extra] = request.split('#')
    const target = path.posix.join(path.posix.dirname(importer), file)
    requireIcon(extra === undefined && !file.includes('\\'))
    if (file.endsWith('.svg')) {
      requireIcon(info || referencesSvg(source, request), 'unreferenced SVG')
      vector = svg(read(target), fragment)
    } else {
      requireIcon(info && !fragment)
      const candidate = ['', '.tsx', '.jsx', '.ts', '.js', '/index.tsx', '/index.jsx']
        .map((ext) => target + ext)
        .find((p) => /\.[jt]sx?$/.test(p) && allowedName(p) && fs.existsSync(path.join(root, p)))
      requireIcon(candidate)
      vector = local(candidate, parse(read(candidate), true), name)
    }
  } else if (info && /^@animateicons\/react\/lucide\/[a-z0-9-]+$/.test(request)) {
    ;({ vector, notice } = motionIcon(root, importer, request, name, files))
  } else if (!info && /^\w+@\d+$/.test(binding)) {
    const [wrapper, line] = binding.split('@')
    const matches = []
    function visit(n) {
      if (
        ts.isJsxElement(n) &&
        opening(n).tagName.text === wrapper &&
        n.getSourceFile().getLineAndCharacterOfPosition(n.getStart()).line + 1 === Number(line)
      )
        matches.push(n)
      ts.forEachChild(n, visit)
    }
    source.forEach(visit)
    requireIcon(matches.length === 1)
    vector =
      wrapper === 'svg'
        ? inlineSvg(matches[0], source, props, (request) => {
            const file = resolveLocal?.(request, files)
            requireIcon(file, 'unresolved SVG fragment')
            return parse(read(file), true)
          })
        : jsxShape(
            returned(component(source, wrapper)),
            0,
            false,
            new Map([['children', Array.from(matches[0].children)]]),
          )
  } else if (!info && /^\w+\.\w+$/.test(binding)) {
    vector = dictionary(source, binding)
  } else if (info) {
    ;({ vector, notice } = installed(root, importer, request, name, files))
  } else {
    vector = local(importer, source, name)
  }
  checkVector(vector)
  return { vector, files, ...(notice ? { notice } : {}) }
}
