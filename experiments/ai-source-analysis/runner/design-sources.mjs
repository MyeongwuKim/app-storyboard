import { packageReader } from './vectors.mjs'
import fs from 'node:fs'
import ts from 'typescript'
import { parseStyles } from './sheets.mjs'
import { resolveFile } from './files.mjs'

// 정적 import로 확인된 패키지만 연다. export 조건식이나 JS 설정은 실행하지 않는다.
const barePackage = /^(?:@[\w-]+\/)?[\w-][\w.-]*$/
function packageSheet(root, parent, request) {
  const match = barePackage.test(request) ? [request, request] : request.match(/^((?:@[\w-]+\/)?[\w-][\w.-]*)\/([\w./-]+\.css)$/i)
  if (!match || (match[2] && !match[2].split('/').every((p) => p && !p.startsWith('.') && p !== 'node_modules'))) return
  const [, pkg, name] = match
  const files = []
  const read = packageReader(root, parent, pkg, files)
  const meta = JSON.parse(read(['package.json'], false, 250000))
  const target = name
    ? meta.exports?.['./' + name] ?? name
    : meta.style ?? meta.exports?.['.'] ?? (typeof meta.exports === 'string' ? meta.exports : meta.main)
  if (typeof target !== 'string') return
  const file = target.replace(/^\.\//, '')
  if (
    !/^[\w./-]+\.css$/i.test(file) ||
    !file.split('/').every((p) => p && !p.startsWith('.') && p !== 'node_modules')
  )
    return
  const text = read([file])
  const full = files.at(-1)
  return { file: full, text, read, base: full.slice(0, -file.length) }
}

const sheet = /\.(?:css|scss)$/i
const moduleSheet = /\.module\.(?:css|scss)$/i
const fontName = (v) => v.trim().replace(/^(['"])(.*)\1$/, '$2')

// 호출부의 스타일 import만 해석한다. 스크립트와 번들러 설정은 로드하지 않는다.
function imports(text, file) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX)
  return source.statements.flatMap((n) => {
    if (!ts.isImportDeclaration(n) || n.importClause?.isTypeOnly || !ts.isStringLiteral(n.moduleSpecifier))
      return []
    const request = n.moduleSpecifier.text
    const bare = !n.importClause && barePackage.test(request)
    if (!sheet.test(request) && !bare) return []
    const line = source.getLineAndCharacterOfPosition(n.moduleSpecifier.getStart(source)).line + 1
    return [{ request, alias: n.importClause?.name?.text, line, bare }]
  })
}

function fonts(root, file) {
  const result = []
  root.walkAtRules('font-face', (rule) => {
    if (rule.parent !== root) return
    const def = Object.fromEntries(rule.nodes.filter((n) => n.type === 'decl').map((n) => [n.prop, n.value]))
    const family = fontName(def['font-family'] || '')
    if (!family || family.length > 120 || !def.src) return
    const choices = [...def.src.matchAll(/url\(\s*["']?([^"'()\s]+\.woff2?)["']?\s*\)/gi)].map((m) => m[1])
    const request = choices.find((s) => s.endsWith('.woff2')) || choices[0]
    const weight = def['font-weight'] || 'normal',
      style = def['font-style'] || 'normal'
    if (!/^(?:normal|bold|\d{1,4}(?:\s+\d{1,4})?)$/.test(weight) || !/^(normal|italic|oblique)$/.test(style))
      return
    const range = def['unicode-range']
    result.push({
      family,
      request,
      file,
      weight,
      style,
      ...(range?.length <= 2048 && /^[Uu+0-9A-Fa-f?,\s-]+$/.test(range) ? { range } : {}),
    })
  })
  return result
}

// 한 번의 조립 내에서 동일한 시트와 import 트리를 공유한다. 디스크에서 CSS를 읽을 때마다 기존 파일 경계를 적용한다.
export function styleSources(root, localPath, digest, record, refs, packages) {
  const requests = new Map()
  const parsed = new Map(),
    modules = new Map(),
    sets = new Map()
  // 보드에서 이미 인용한 진입점과 그 진입점이 함께 가져온 시트를 연결한다.
  const entries = []
  for (const site of new Set(refs.values())) {
    if (!/\.[cm]?[tj]sx?$/i.test(site)) continue
    try {
      const text = fs.readFileSync(resolveFile(root, site), 'utf8')
      if (!/\b(?:createRoot|hydrateRoot|ReactDOM\.render)\s*\(/.test(text)) continue
      const deps = imports(text, site)
      modules.set(site, deps)
      entries.push({ site, deps })
    } catch {
      /* 접근할 수 없는 입력은 해당 인용을 검증할 때 처리한다. */
    }
  }
  function parse(file) {
    if (!parsed.has(file)) {
      const text = packages.get(file)?.text ?? fs.readFileSync(resolveFile(root, file), 'utf8')
      const tree = parseStyles(text, file)
      const deps = []
      for (const n of tree.nodes)
        if (n.type === 'atrule' && n.name === 'import') {
          if (/^["']tailwindcss(?:\/[\w.-]+)?["']/.test(n.params)) continue
          deps.push(n.params.match(/^(?:url\(\s*)?["']?([^"'\s()]+)["']?(?:\s*\))?$/)?.[1] || '')
        }
      parsed.set(file, { file, text, fonts: fonts(tree, file), deps })
    }
    return parsed.get(file)
  }
  return (importer, cited, classes = '') => {
    let uses = []
    if (importer && /\.[cm]?[tj]sx?$/i.test(importer)) {
      if (!modules.has(importer))
        modules.set(importer, imports(fs.readFileSync(resolveFile(root, importer), 'utf8'), importer))
      uses = modules.get(importer)
    }
    const bindings = new Set()
    const resolved = classes
      .replace(/(?:^|\s)([\w$]+)\.([\w-]+)(?=\s|$)/g, (token, key, local) => {
        if (!uses.some((x) => x.alias === key && moduleSheet.test(x.request)))
          throw Error('Unresolved CSS module')
        bindings.add(key)
        return ' ' + local
      })
      .trim()
    const key = JSON.stringify([importer, cited, [...bindings]])
    if (!sets.has(key)) {
      const seen = new Set(),
        stack = new Set(),
        sources = [],
        failures = new Set()
      function fail(parent, reason) {
        failures.add(reason)
        record({ kind: 'sheet', importer: parent, status: 'failed', reason })
      }
      function resolve(parent, request, depth, bare = false) {
        // 패키지 메타데이터를 열기 전에 중첩 및 요청 수 한도를 적용한다.
        if (depth > 16 || seen.size + stack.size >= 96 || packages.size >= 256)
          return fail(parent, 'Cyclic or excessive CSS imports')
        // 로컬 SCSS에서 확장자와 밑줄을 생략한 import는 유일한 후보만 사용한다.
        if (/\.scss$/i.test(parent) && !packages.has(parent) && /^(?:\.{1,2}\/)*(?:[\w-]+\/)*[\w-]+(?:\.scss)?$/.test(request)) {
          const stem = request.replace(/\.scss$/, '')
          const candidates = new Set([stem, stem.replace(/(^|\/)(?!_)([\w-]+)$/, '$1_$2')])
          const valid = []
          for (const name of candidates) {
            const file = localPath(root, parent, './' + name + '.scss')
            try {
              resolveFile(root, file)
              valid.push(file)
            } catch { /* 누락되었거나 프로젝트 범위를 벗어난 후보는 읽지 않는다. */ }
          }
          if (valid.length !== 1) return fail(parent, 'Missing or ambiguous SCSS import')
          visit(parent, valid[0], depth)
          return valid[0]
        }
        if (/^(?:https?:)?\/\//i.test(request)) return fail(parent, 'External stylesheet required')
        if ((!bare && !sheet.test(request)) || /[\\?#:\0]/.test(request))
          return fail(parent, 'Unsupported CSS import')
        if (bare || (!/^[./~]/.test(request) && request.includes('/') && !packages.has(parent))) {
          const key = JSON.stringify([parent, request])
          if (!requests.has(key)) {
            try {
              requests.set(key, packageSheet(root, parent, request))
            } catch (error) {
              requests.set(key, { reason: error.message === 'Invalid icon: package not installed'
                ? 'Local package not installed' : 'Unavailable package CSS' })
            }
          }
          const pkg = requests.get(key)
          if (pkg?.file) {
            packages.set(pkg.file, pkg)
            visit(parent, pkg.file, depth)
            return
          }
          // CSS 내부 상대 경로와 프로젝트 별칭은 기존 파일 경계 검사로 계속 확인한다.
          if (bare || (!sheet.test(parent) && !request.startsWith('@')))
            return fail(parent, pkg?.reason || 'Unsupported package stylesheet')
        }
        const ref = /^[./@~]/.test(request) ? request : './' + request
        const file = localPath(root, parent, ref)
        if (!file || !sheet.test(file)) return fail(parent, 'Unresolved CSS import')
        if (packages.has(parent)) {
          const { base, read } = packages.get(parent)
          if (
            !file.startsWith(base) ||
            !/^[\w./-]+\.css$/i.test(file.slice(base.length)) ||
            file
              .slice(base.length)
              .split('/')
              .some((part) => part.startsWith('.') || part === 'node_modules')
          )
            return fail(parent, 'Invalid package CSS')
          if (!packages.has(file)) {
            try {
              packages.set(file, { file, base, read, text: read([file.slice(base.length)]) })
            } catch {
              return fail(parent, 'Unresolved package CSS')
            }
          }
        }
        visit(parent, file, depth)
      }
      function visit(parent, file, depth) {
        if (depth > 16 || seen.size + stack.size >= 96 || stack.has(file))
          return fail(parent, 'Cyclic or excessive CSS imports')
        try {
          if (!sheet.test(file)) throw Error()
          if (!packages.has(file)) resolveFile(root, file)
          const source = parse(file)
          record({ kind: 'sheet', importer: parent, file, hash: digest(file), status: 'loaded' })
          if (seen.has(file)) return
          stack.add(file)
          const partials = new Map()
          for (const dep of source.deps) {
            const imported = resolve(file, dep, depth + 1)
            if (imported && seen.has(imported)) partials.set(dep, imported)
          }
          stack.delete(file)
          sources.push({ ...source, partials })
          seen.add(file)
        } catch {
          fail(parent, 'Missing, excluded or malformed stylesheet')
        }
      }
      for (const { site, deps } of entries) {
        if (
          deps.some(
            ({ request }) => request.startsWith('.') && cited.includes(localPath(root, site, request)),
          )
        )
          for (const { request, bare } of deps) if (!bare && !/^[./]/.test(request)) resolve(site, request, 0)
      }
      // 파일 대신 import 행을 인용한 경우 해당 범위의 정적 스타일 의존성만 허용한다.
      for (const ref of cited) {
        if (typeof ref === 'string') {
          visit(importer || ref, ref, 0)
          continue
        }
        const { file, line, end = line } = ref
        if (!modules.has(file)) modules.set(file, imports(fs.readFileSync(resolveFile(root, file), 'utf8'), file))
        const deps = modules.get(file).filter(d => d.line >= line && d.line <= end)
        if (!deps.length) fail(file, 'No static CSS import; runtime styling unverified')
        for (const { request, bare } of deps) resolve(file, request, 0, bare)
      }
      for (const { request, alias, bare } of uses)
        if (!bare && (!moduleSheet.test(request) || bindings.has(alias))) resolve(importer, request, 0)
      sets.set(key, { sources, failures: [...failures] })
    }
    return { ...sets.get(key), classes: resolved }
  }
}

// 참조한 글꼴 패밀리만 포함한다. 선언되지 않은 로컬 폰트나 시스템 글꼴은 복사하지 않는다.
export function matchingFonts(sources, e, computed) {
  const family = (style) =>
    Object.entries(style || {})
      .filter(([k]) => k === 'fontFamily' || k === 'font')
      .at(-1)?.[1]
  const css = (family(e.style) || family(computed.style) || '').toLowerCase()
  if (!css) return []
  const clean = css
    .replaceAll(/['"]/g, '')
    .split(',')
    .map((t) => t.trim())
  return sources
    .flatMap((s) => s.fonts)
    .filter((f) =>
      clean.some((t) => t === f.family.toLowerCase() || t.endsWith(' ' + f.family.toLowerCase())),
    )
}
