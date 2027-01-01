import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { allowedName, resolveFile, hash } from './files.mjs'
import { styleSources, matchingFonts } from './design-sources.mjs'
import { createSheet, parseStyles } from './sheets.mjs'
import { readVector } from './vectors.mjs'

// 캐시는 한 프로세스 안에서만 공유한다. 파일 해시는 조립할 때마다 다시 확인한다.
const cache = new Map()
// 다국어 글꼴의 작은 서브셋들이 시트와 아이콘을 전부 밀어내지 않도록 바이너리는 용량 기준으로 보관한다.
const binaries = new Map()
let binaryBytes = 0
function remember(key, value) {
  if (value.data) {
    binaryBytes += value.data.length - (binaries.get(key)?.data.length || 0)
    binaries.delete(key)
    binaries.set(key, value)
    while (binaryBytes > 32 * 1024 * 1024 || binaries.size > 1024) {
      const oldest = binaries.keys().next().value
      binaryBytes -= binaries.get(oldest).data.length
      binaries.delete(oldest)
    }
    return value
  }
  if (cache.size >= 128) cache.delete(cache.keys().next().value)
  cache.set(key, value)
  return value
}

function localPath(root, importer, request, configs) {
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
        configs?.push(rel)
        const main = ts.parseConfigFileTextToJson(rel, text).config
        const candidates = [main]
        for (const item of (Array.isArray(main?.references) ? main.references : []).slice(0, 16)) {
          if (typeof item?.path !== 'string' || !/^\.\/tsconfig[\w.-]*\.json$/.test(item.path)) continue
          const ref = path.posix.join(folder, item.path)
          if (fs.existsSync(path.join(root, ref))) configs?.push(ref)
          if (fs.existsSync(path.join(root, ref)))
            candidates.push(
              ts.parseConfigFileTextToJson(ref, fs.readFileSync(resolveFile(root, ref), 'utf8')).config,
            )
        }
        for (const project of candidates)
          for (const [key, values] of Object.entries(project?.compilerOptions?.paths || {})) {
            if (key.endsWith('*') && request.startsWith(key.slice(0, -1)) && typeof values?.[0] === 'string')
              return path.posix.join(
                folder,
                project.compilerOptions.baseUrl || '.',
                values[0].replace('*', request.slice(key.length - 1)),
              )
          }
      }
    if (folder === '.') break
  }
}

// 입력 파일에서 명시적으로 참조한 디자인 자산만 허용한다. 디렉터리 전체를 수집하지 않는다.
// JSX가 props로 받는 이미지도 호출부에 인용된 정적 require와 동일한 로컬 경로만 사용한다.
// 이름 일부나 주석에 의존하지 않으며 선언을 실행하지 않는다.
function imageDeclarations(root, sources) {
  const refs = new Map(sources.map(s => [s.id, s]))
  const files = new Map()
  return (target, ids) => {
    for (const id of ids) {
      const ref = refs.get(id)
      if (!ref?.line || !/\.[cm]?[jt]sx?$/i.test(ref.file)) continue
      if (!files.has(ref.file)) {
        const text = fs.readFileSync(resolveFile(root, ref.file), 'utf8')
        const source = ts.createSourceFile(ref.file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX)
        const uses = []
        function visit(node) {
          if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
              node.expression.text === 'require' && node.arguments.length === 1) {
            const arg = node.arguments[0]
            if (ts.isStringLiteral(arg) && /^\.\.?\//.test(arg.text))
              uses.push({
                path: localPath(root, ref.file, arg.text),
                line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
                end: source.getLineAndCharacterOfPosition(node.end).line + 1,
              })
          }
          ts.forEachChild(node, visit)
        }
        visit(source)
        files.set(ref.file, uses)
      }
      if (files.get(ref.file).some(u => u.path === target && u.line >= ref.line && u.end <= (ref.end ?? ref.line)))
        return ref.file
    }
  }
}

function staticAsset(root, importer, binding, font, packages, urls, evidence) {
  const pkg = packages.get(importer)
  const readText = () => pkg?.text ?? fs.readFileSync(resolveFile(root, importer), 'utf8')
  let request, declaration
  if (/\.(?:css|s[ac]ss)$/i.test(importer)) {
    if (!urls.has(importer)) {
      const values = new Set()
      parseStyles(readText(), importer).walkDecls((d) => {
        if (!/^(?:src|background|background-image)$/i.test(d.prop)) return
        for (const m of d.value.matchAll(/url\(\s*(?:"([^"()]+)"|'([^'()]+)'|([^"'()\s]+))\s*\)/gi)) {
          values.add(m[1] || m[2] || m[3])
        }
      })
      urls.set(importer, values)
    }
    if (urls.get(importer).has(binding)) request = /^[./@~]/.test(binding) ? binding : './' + binding
  } else if (/\.[cm]?[jt]sx?$/i.test(importer)) {
    const source = ts.createSourceFile(importer, readText(), ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX)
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
    if (!request && evidence && /^\.\.?\//.test(binding)) {
      declaration = evidence(localPath(root, importer, binding))
      if (declaration) request = binding
    }
  }
  const ext = font ? /\.woff2?$/i : /\.(?:png|webp|jpe?g)$/i
  if (!request || /[\\:\0?#]|^\/\//.test(request) || !ext.test(request)) throw Error('Unresolved asset')
  const rel = localPath(root, importer, request)
  if (
    !rel ||
    !ext.test(rel) ||
    (pkg
      ? !rel.startsWith(pkg.base) || !allowedName(rel.slice(pkg.base.length).replace(/^dist\//, '') + '.css')
      : !allowedName(rel + '.css')) ||
    (!pkg && !/(?:^|\/)(?:assets?|public|images?|icons?|fonts?|logos?|static|resources)\//i.test(rel)) ||
    /(?:^|\/)(?:users?|members?|customers?|people|patients?|contacts?|personal|attachments?|downloads?|uploads?|user[-_]?data|private|accounts?|avatars?|photos?|storage|secrets?|profiles?)(?:\/|[_.-])/i.test(
      rel,
    )
  )
    throw Error('Excluded asset')
  const file = path.join(root, rel)
  const real = pkg ? path.join(fs.realpathSync(path.join(root, pkg.base)), rel.slice(pkg.base.length)) : file
  if (
    !real.startsWith(root + path.sep) ||
    fs.realpathSync(file) !== real ||
    !fs.statSync(file).isFile() ||
    fs.statSync(file).size > 2200000
  )
    throw Error('Unsafe asset')
  return { rel, declaration }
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

// 공통 자식의 부모가 여럿이면 특정 호출 위치의 스타일을 다른 화면에 전파하지 않는다.
function ancestry(elements, device) {
  const tokens = e => (e.variants?.[device]?.classes ?? e.visual?.classes ?? '').split(/\s+/)
  const parents = new Map(), siblings = new Map()
  const byId = new Map(elements.map(e => [e.id, e]))
  for (const parent of elements) {
    const children = parent.variants?.[device]?.children ?? parent.children ?? []
    children.forEach((id, i) => {
      parents.set(id, [...(parents.get(id) || []), parent])
      siblings.set(id, [...(siblings.get(id) || []), byId.get(children[i - 1])])
    })
  }
  return id => {
    const ancestors = [], ancestorAttrs = [], ancestorTags = []
    const prior = siblings.get(id)
    let previous
    if (prior?.every(p => p && !p.visual?.visibleWhen && !p.repeatRef)) {
      const first = prior[0]
      previous = {
        tag: prior.every(p => p.tag === first.tag) ? first.tag : undefined,
        classes: new Set(tokens(first).filter(token => prior.every(p => tokens(p).includes(token)))),
      }
    }
    let layer = parents.get(id) || []
    while (layer.length && ancestors.length < 24) {
      const [first] = layer
      const common = tokens(first).filter(token => layer.every(p => tokens(p).includes(token)))
      const attrs = first.visual?.dataAttrs
      ancestorTags.unshift(layer.every(p => p.tag === first.tag) ? first.tag : undefined)
      ancestors.unshift(common.join(' '))
      ancestorAttrs.unshift(layer.every(p => JSON.stringify(p.visual?.dataAttrs) === JSON.stringify(attrs)) ? attrs : undefined)
      if (layer.some(p => !parents.has(p.id))) break
      layer = [...new Set(layer.flatMap(p => parents.get(p.id)))]
    }
    return {ancestors, ancestorAttrs, ancestorTags, previous}
  }
}

/** 분석자가 지정한 JSX 바인딩과 스타일 근거를 오프라인 DOM용 정보로 바꾼다. 화면과 전환은 다루지 않는다. */
export function prepareVisuals(root, board) {
  const usage = { lookups: 0, hits: 0, assets: 0, issues: [] }
  if (!board.elements.some((e) => e.visual)) return usage
  root = fs.realpathSync(root)
  const refs = new Map(board.sources.map((s) => [s.id, s.file]))
  const rootIds = new Set([...(board.states || []), ...(board.layouts || [])].map(row => row.rootRef))
  const citations = new Map(board.sources.map(s => [s.id, s]))
  const imported = id => /\.[cm]?[tj]sx?$/i.test(refs.get(id))
  const sheets = new Map(),
    fingerprints = new Map(),
    assets = new Map()
  const size = { width: board.project?.width, height: board.project?.height }
  const contexts = Object.entries({base:size,...board.project?.devices?.viewports})
    .map(([key, viewport]) => ({key, viewport, lineage:ancestry(board.elements,key)}))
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
  const records = new Map(),
    faces = new Map()
  const record = (entry) => records.set(JSON.stringify(entry), entry)
  const packages = new Map(),
    urls = new Map(),
    failedFaces = new Set()
  let embeddedBytes = 0
  const collectStyles = styleSources(root, localPath, digest, record, refs, packages)
  const declarations = imageDeclarations(root, board.sources)
  function resource(importer, mode, binding, props, attempts, evidence) {
    const { rel: binary, declaration } =
      mode === 'icon' ? {} : staticAsset(root, importer, binding, mode === 'font', packages, urls, evidence)
    if (binary) attempts.push(binary)
    const key = JSON.stringify([root, importer, mode, binding, binary, declaration, props])
    usage.lookups++
    const cached = (binary ? binaries : cache).get(key)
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
        ? readVector(root, importer, binding, props, attempts, (request, files) => {
            const module = localPath(root, importer, request, files)
            if (!module) return
            return ['', '.tsx', '.jsx', '.ts', '.js']
              .map((ext) => module + ext)
              .find(
                (file) =>
                  /\.[jt]sx?$/.test(file) && allowedName(file) && fs.existsSync(path.join(root, file)),
              )
          })
        : readBinary(root, importer, binary, mode === 'font')
    if (declaration && declaration !== importer) item.files.splice(1, 0, declaration)
    item.paths = item.files.map((f) => fs.realpathSync(path.join(root, f)))
    item.hashes = item.files.map(digest)
    return remember(key, item)
  }
  const generated = new Set()
  // 태그 선택자와 형제 선택자는 클래스가 없는 자식에도 적용된다. 모든 부모가 공유하는 import만 전달한다.
  const parents = new Map()
  for (const parent of board.elements) for (const id of parent.children || []) {
    if (!parents.has(id)) parents.set(id, [])
    parents.get(id).push(parent)
  }
  const scopes = new Map()
  function sharedImports(e, depth = 0) {
    if (scopes.has(e)) return scopes.get(e)
    if (depth >= 24) return []
    scopes.set(e, [])
    const paths = (parents.get(e.id) || []).map(parent => sharedImports(parent, depth + 1))
    const shared = paths[0]?.filter(id => paths.every(path => path.includes(id))) || []
    const result = e.visual?.sheets?.filter(id => imported(id) && e.sourceRefs.includes(id)) || shared
    scopes.set(e, result)
    return result
  }
  const parentSheets = new Map()
  for (const parent of board.elements)
    for (const id of parent.children || []) {
      if (!parentSheets.has(id)) parentSheets.set(id, [])
      parentSheets.get(id).push(parent.visual?.sheets || sharedImports(parent))
    }
  for (const e of board.elements) {
    const inherited = !e.visual && sharedImports(e)
    const v = e.visual || (inherited.length && {sheets: inherited})
    if (!v) continue
    for (const [key, branch] of Object.entries(e.variants || {})) {
      delete branch.computed
      if (!Object.keys(branch).length) delete e.variants[key]
    }
    if (e.variants && !Object.keys(e.variants).length) delete e.variants
    // 재조립 시 사라진 배경·폰트·아이콘의 이전 참조도 제거한다.
    if (e.backgroundRef?.startsWith('visual-')) delete e.backgroundRef
    if (e.assetRef?.startsWith('visual-')) delete e.assetRef
    if (e.fontRef?.startsWith('visual-')) delete e.fontRef
    const computed = (e.computed = {})
    const files = []
    let props = e.props
    const failures = new Set()
    const fail = (type) => {
      if (failures.has(type)) return
      failures.add(type)
      computed.issue = [computed.issue, type + ' 미확인'].filter(Boolean).join(' · ')
      usage.issues.push({ element: e.id, type })
    }
    function cited(id) {
      if (!e.sourceRefs.includes(id) || !refs.has(id)) throw Error('Missing visual source')
      return refs.get(id)
    }
    const importer = cited(v.sourceRef || e.sourceRefs[0])
    function attach(mode, site, binding) {
      const attempts = []
      try {
        const evidence = mode === 'image' ? target => declarations(target, e.sourceRefs) : undefined
        const item = resource(site, mode, binding, mode === 'icon' ? props : undefined, attempts, evidence)
        const { vector, data, notice, hashes } = item
        const id = 'visual-' + hash(JSON.stringify(vector || data))
        files.push(...hashes)
        if (!assets.has(id)) {
          const bytes = data?.length || JSON.stringify(vector).length
          if (assets.size >= 1024 || embeddedBytes + bytes > 32 * 1024 * 1024)
            throw Error('Asset budget exceeded')
          embeddedBytes += bytes
          assets.set(id, {
            id,
            sourceRefs: [],
            name: binding,
            ...(vector ? { vector } : { data }),
            ...(notice ? { notice } : {}),
          })
        }
        const asset = assets.get(id)
        asset.sourceRefs = [...new Set([...asset.sourceRefs, ...e.sourceRefs])]
        generated.add(id)
        const deps = item.files.map((file, i) => ({ file, hash: hashes[i] }))
        const source = deps.filter((d) => !/\/LICENSE(?:\.|$)/i.test(d.file)).at(-1)
        record({ kind: mode, importer: site, ...source, assetRef: id, status: 'loaded', dependencies: deps })
        return id
      } catch (error) {
        const reason =
          /^(?:Invalid icon: [\w .-]+|Asset budget exceeded|Unsupported asset format|Unsafe asset|Excluded asset|Unresolved asset)$/.test(
            error.message,
          )
            ? error.message
            : 'Unavailable or unsupported local resource'
        record({
          kind: mode,
          importer: site,
          status: 'failed',
          reason,
          elementRef: e.id,
          ...(attempts.length ? { file: attempts.at(-1) } : {}),
        })
        fail(mode)
      }
    }
    if (v.sheets?.length || v.classes) {
      try {
        const group = collectStyles(
          v.sourceRef || !v.sheets?.length ? importer : null,
          (v.sheets || []).map(id => {
            if (!inherited) cited(id)
            return imported(id) ? citations.get(id) : refs.get(id)
          }),
          v.classes,
        )
        const { sources, classes } = group
        if (group.failures.length) fail('CSS')
        if (!sources.length && !group.failures.length) throw Error('Missing stylesheet reference')
        const names = sources.map((s) => s.file)
        const includeBody = rootIds.has(e.id) && v.sheets?.some(imported) && names.some(name => packages.has(name))
        const hashes = names.map(digest)
        const nested = parentSheets.get(e.id)?.every((s) => s.some((id) => v.sheets?.includes(id)))
        const resolve = ({key:device,viewport,lineage}) => {
          const options = { ...viewport, theme:v.theme, dark:v.dark, safeArea:v.safeArea }
          const key = hash(JSON.stringify([options,names,hashes]))
          usage.lookups++
          if (sheets.has(key) || cache.has(key)) usage.hits++
          if (!sheets.has(key)) sheets.set(key, cache.get(key) || remember(key,createSheet(sources, options)))
          return sheets.get(key)(e.variants?.[device]?.classes ?? classes,{...(v.ancestors ? {} : lineage(e.id)),...v,nested,includeBody,tag:v.icon?'svg':e.tag})
        }
        const base = resolve(contexts[0])
        Object.assign(computed,base)
        if (computed.paint) {
          props = { ...computed.paint, ...props }
          delete computed.paint
        }
        if (classes) computed.classes = classes
        files.push(...hashes)
        for (const layer of [computed, computed.before, computed.after]) {
          if (!layer?.background) continue
          const { file, request } = layer.background
          delete layer.background
          if (layer === computed && v.background) continue
          const id = attach('background', file, request)
          if (id) (layer === computed ? e : layer).backgroundRef = id
        }
        if (!v.font)
          for (const face of matchingFonts(sources, e, computed)) {
            const { file, request, ...attrs } = face
            const key = JSON.stringify(face)
            if (failedFaces.has(key)) {
              fail('font')
              continue
            }
            if (!faces.has(key)) {
              const id = attach('font', file, request || '')
              if (id) faces.set(key, { ...attrs, assetRef: id })
              else failedFaces.add(key)
            }
            if (faces.has(key)) {
              const id = faces.get(key).assetRef
              files.push(id)
              computed.fontRefs = [...new Set([...(computed.fontRefs || []), id])]
            }
          }
        // 기기별 CSS만 저장한다. 같은 자산과 글꼴 데이터는 기본 레코드를 공유한다.
        for (const context of contexts.slice(1)) {
          const variant = resolve(context)
          if (JSON.stringify(variant) === JSON.stringify(base)) continue
          const alt = {...computed,style:variant.style || {}}
          delete alt.bodyStyle
          if (variant.bodyStyle) alt.bodyStyle = variant.bodyStyle
          if (e.variants?.[context.key]?.classes !== undefined) alt.classes = e.variants[context.key].classes
          for (const pseudo of ['before','after']) {
            delete alt[pseudo]
            if (!variant[pseudo]) continue
            const {background,...layer} = variant[pseudo]
            if (background) {
              const ref = attach('background',background.file,background.request)
              if (ref) layer.backgroundRef = ref
            }
            alt[pseudo] = layer
          }
          if (JSON.stringify(variant.background) !== JSON.stringify(base.background))
            alt.issue = '기기별 배경 미확인'
          e.variants ??= {}
          e.variants[context.key] ??= {}
          e.variants[context.key].computed = alt
        }
      } catch {
        record({
          kind: 'sheet',
          importer,
          status: 'failed',
          reason: 'Unresolved classes or stylesheet',
          elementRef: e.id,
        })
        fail('CSS')
      }
    }
    for (const [mode, field] of [
      ['icon', 'assetRef'],
      ['image', 'assetRef'],
      ['background', 'backgroundRef'],
      ['font', 'fontRef'],
    ]) {
      if (!v[mode]) continue
      delete e[field]
      const id = attach(mode, importer, v[mode])
      if (id) e[field] = id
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
  board.design = { resources: [...records.values()], fonts: [...faces.values()] }
  usage.assets = assets.size
  return usage
}
