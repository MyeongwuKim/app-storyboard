import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import postcss from 'postcss'
import { allowedName, resolveFile, hash } from './files.mjs'
import { createSheet } from './sheets.mjs'
import { readVector } from './vectors.mjs'

// 캐시는 한 프로세스 안에서만 공유한다. 파일 해시는 조립할 때마다 다시 확인한다.
const cache = new Map()
function remember(key, value) {
  if (cache.size >= 128) cache.delete(cache.keys().next().value)
  cache.set(key, value)
  return value
}

function localPath(root, importer, request) {
  const dir = path.posix.dirname(importer)
  if (/^\.\.?\//.test(request)) return path.posix.join(dir, request)
  if (!/^\/|^@|^~/.test(request)) return
  for (let folder = dir; ; folder = path.posix.dirname(folder)) {
    if (request.startsWith('/')) {
      const rel = path.posix.join(folder, 'public', request)
      if (allowedName(rel + '.css') && fs.existsSync(path.join(root, rel))) return rel
    } else
      for (const name of ['tsconfig.json', 'jsconfig.json']) {
        const rel = path.posix.join(folder, name)
        if (!fs.existsSync(path.join(root, rel))) continue
        const text = fs.readFileSync(resolveFile(root, rel), 'utf8')
        const config = ts.parseConfigFileTextToJson(rel, text).config?.compilerOptions
        for (const [key, values] of Object.entries(config?.paths || {})) {
          if (key.endsWith('*') && request.startsWith(key.slice(0, -1)) && typeof values?.[0] === 'string')
            return path.posix.join(
              folder,
              config.baseUrl || '.',
              values[0].replace('*', request.slice(key.length - 1)),
            )
        }
      }
    if (folder === '.') break
  }
}

// 입력 파일에서 명시적으로 참조한 디자인 자산만 허용한다. 디렉터리 전체를 수집하지 않는다.
function staticAsset(root, importer, binding, font) {
  const text = fs.readFileSync(resolveFile(root, importer), 'utf8')
  let request
  if (/\.(?:css|s[ac]ss)$/i.test(importer)) {
    postcss.parse(text, { map: false }).walkDecls((d) => {
      if (!/^(?:src|background|background-image)$/i.test(d.prop)) return
      for (const m of d.value.matchAll(/url\(\s*(["']?)([^"'()\s]+)\1\s*\)/gi)) {
        if (m[2] === binding) request = /^[./]/.test(binding) ? binding : './' + binding
      }
    })
  } else if (/\.[cm]?[jt]sx?$/i.test(importer)) {
    const source = ts.createSourceFile(importer, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX)
    for (const s of source.statements)
      if (
        ts.isImportDeclaration(s) &&
        !s.importClause?.isTypeOnly &&
        (s.importClause?.name?.text === binding || s.moduleSpecifier.text === binding)
      )
        request = s.moduleSpecifier.text
    function visit(n) {
      if (ts.isJsxAttribute(n) && n.name.text === 'src') {
        const val =
          n.initializer && ts.isJsxExpression(n.initializer) ? n.initializer.expression : n.initializer
        if (val && ts.isStringLiteralLike(val) && val.text === binding) request = binding
      }
      ts.forEachChild(n, visit)
    }
    if (!request) visit(source)
  }
  const ext = font ? /\.woff2?$/i : /\.(?:png|webp|jpe?g)$/i
  if (!request || /[\\:\0?#]|^\/\//.test(request) || !ext.test(request)) throw Error('Unresolved asset')
  const rel = localPath(root, importer, request)
  if (
    !rel ||
    !ext.test(rel) ||
    !allowedName(rel + '.css') ||
    !/(?:^|\/)(?:assets?|public|images?|icons?|fonts?|logos?|static|resources)\//i.test(rel) ||
    /(?:^|\/)(?:uploads?|user[-_]?data|private|accounts?|avatars?|photos?|storage|secrets?|profiles?)(?:\/|[_.-])/i.test(
      rel,
    )
  )
    throw Error('Excluded asset')
  const file = path.join(root, rel)
  if (fs.realpathSync(file) !== file || !fs.statSync(file).isFile() || fs.statSync(file).size > 2200000)
    throw Error('Unsafe asset')
  return rel
}
function readBinary(root, importer, rel, font) {
  const body = fs.readFileSync(path.join(root, rel)),
    magic = body.subarray(0, 4).toString('ascii')
  const type = font
    ? magic === 'wOF2'
      ? 'font/woff2'
      : magic === 'wOFF'
        ? 'font/woff'
        : null
    : body.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      ? 'image/png'
      : body.subarray(0, 3).toString('hex') === 'ffd8ff'
        ? 'image/jpeg'
        : magic === 'RIFF' && body.subarray(8, 12).toString() === 'WEBP'
          ? 'image/webp'
          : null
  if (!type || !(font ? /\.woff2?$/i : /\.(?:png|webp|jpe?g)$/i).test(rel))
    throw Error('Unsupported asset format')
  return { data: 'data:' + type + ';base64,' + body.toString('base64'), files: [importer, rel] }
}

/** 분석자가 지정한 JSX 바인딩과 스타일 근거를 오프라인 DOM용 정보로 바꾼다. 화면과 전환은 다루지 않는다. */
export function prepareVisuals(root, board) {
  const usage = { lookups: 0, hits: 0, assets: 0, issues: [] }
  if (!board.elements.some((e) => e.visual)) return usage
  root = fs.realpathSync(root)
  const refs = new Map(board.sources.map((s) => [s.id, s.file]))
  const sheets = new Map(),
    fingerprints = new Map(),
    assets = new Map()
  const size = { width: board.project?.width, height: board.project?.height }
  const digest = (file) => {
    if (!fingerprints.has(file)) {
      const full = fs.realpathSync(path.join(root, file))
      if (
        !full.startsWith(root + path.sep) ||
        !fs.statSync(full).isFile() ||
        fs.statSync(full).size > 5000000
      )
        throw Error('Unsafe resource')
      fingerprints.set(file, hash(fs.readFileSync(full)))
    }
    return fingerprints.get(file)
  }
  function resource(importer, mode, binding, props) {
    const binary = mode === 'icon' ? null : staticAsset(root, importer, binding, mode === 'font')
    const key = JSON.stringify([root, importer, mode, binding, binary, props])
    usage.lookups++
    const cached = cache.get(key)
    let fresh = false
    if (cached) {
      try {
        fresh = cached.files.every(
          (f, i) => cached.paths[i] === fs.realpathSync(path.join(root, f)) && cached.hashes[i] === digest(f),
        )
      } catch {
        /* 대상이 이동했으면 원본 import를 다시 확인한다. */
      }
    }
    if (fresh) {
      usage.hits++
      return cached
    }
    const item =
      mode === 'icon'
        ? readVector(root, importer, binding, props)
        : readBinary(root, importer, binary, mode === 'font')
    item.paths = item.files.map((f) => fs.realpathSync(path.join(root, f)))
    item.hashes = item.files.map(digest)
    return remember(key, item)
  }
  const generated = new Set()
  for (const e of board.elements) {
    const v = e.visual
    if (!v) continue
    const computed = (e.computed = {})
    const files = []
    const fail = (type) => {
      computed.issue = [computed.issue, type + ' 미확인'].filter(Boolean).join(' · ')
      usage.issues.push({ element: e.id, type })
    }
    function cited(id) {
      if (!e.sourceRefs.includes(id) || !refs.has(id)) throw Error('Missing visual source')
      return refs.get(id)
    }
    if (v.sheets?.length) {
      try {
        const names = v.sheets.map(cited)
        for (const f of names) if (!/\.(css|scss|sass)$/i.test(f)) throw Error('Unsupported sheet')
        const options = { ...size, dark: v.dark, safeArea: v.safeArea }
        const key = JSON.stringify([names, options])
        usage.lookups++
        if (!sheets.has(key)) {
          const paths = names.map((file) => resolveFile(root, file))
          const signature = hash(JSON.stringify([options, names, names.map(digest)]))
          if (cache.has(signature)) {
            usage.hits++
            sheets.set(key, cache.get(signature))
          } else {
            const sources = names.map((file, i) => ({ file, text: fs.readFileSync(paths[i], 'utf8') }))
            sheets.set(key, remember(signature, createSheet(sources, options)))
          }
        } else usage.hits++
        Object.assign(computed, sheets.get(key)(v.classes || '', { ...v, tag: v.icon ? 'svg' : e.tag }))
        files.push(...names.map(digest))
      } catch {
        fail('CSS')
      }
    }
    for (const [mode, field] of [
      ['icon', 'assetRef'],
      ['image', 'assetRef'],
      ['background', 'backgroundRef'],
      ['font', 'fontRef'],
    ]) {
      const binding = v[mode]
      if (!binding) continue
      delete e[field]
      try {
        const { vector, data, notice, hashes } = resource(
          cited(v.sourceRef || e.sourceRefs[0]),
          mode,
          binding,
          e.props,
        )
        const id = 'visual-' + hash(JSON.stringify(vector || data))
        files.push(...hashes)
        if (!assets.has(id)) {
          const item = {
            id,
            sourceRefs: [],
            name: binding,
            ...(vector ? { vector } : { data }),
            ...(notice ? { notice } : {}),
          }
          assets.set(id, item)
        }
        const asset = assets.get(id)
        asset.sourceRefs = [...new Set([...asset.sourceRefs, ...e.sourceRefs])]
        generated.add(id)
        e[field] = id
      } catch {
        fail(mode)
      }
    }
    computed.digest = hash(JSON.stringify(files))
  }
  const previous = new Set(
    board.elements.filter((e) => e.visual).flatMap((e) => [e.assetRef, e.fontRef, e.backgroundRef]),
  )
  board.assets = board.assets.filter(
    (a) =>
      !generated.has(a.id) &&
      (!/^visual-[a-f0-9]{64}$/.test(a.id) ||
        previous.has(a.id) ||
        board.elements.some((e) => !e.visual && [e.assetRef, e.fontRef, e.backgroundRef].includes(a.id))),
  )
  board.assets.push(...assets.values())
  usage.assets = assets.size
  return usage
}
