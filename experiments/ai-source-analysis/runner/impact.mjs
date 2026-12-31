import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { posix as path } from 'node:path'
import ts from 'typescript'
import { hash, list, resolveFile } from './files.mjs'

const design = /\.(?:css|scss|sass|less|svg)$/i
const script = /\.[cm]?[jt]sx?$/i
const config = /(?:^|\/)(?:ts|js)config(?:\.[^/]+)?\.json$/i
const base = '/project/'

// 저장소가 없거나 첫 커밋 전인 프로젝트도 파일 지문으로 비교한다.
function revision(root, ...args) {
  try {
    return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'rev-parse', ...args], {
      cwd: root, timeout: 2000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

// 설정 파일의 경로 매핑만 사용한다. extends, 플러그인과 프로젝트의 JS 설정을 로드하지 않는다.
function mappings(configs) {
  const options = new Map()
  for (const [file, body] of configs) {
    const raw = ts.parseConfigFileTextToJson(file, body.toString()).config?.compilerOptions
    if (!raw?.paths && typeof raw?.baseUrl !== 'string') continue
    const dir = path.dirname(base + file)
    const paths = Object.fromEntries(Object.entries(raw.paths || {}).filter(([key, targets]) =>
      key.split('*').length <= 2 && Array.isArray(targets) && targets.every((t) => typeof t === 'string'),
    ))
    options.set(dir, {
      paths, pathsBasePath: dir,
      ...(typeof raw.baseUrl === 'string' && { baseUrl: path.resolve(dir, raw.baseUrl) }),
    })
  }
  return (dir) => {
    while (dir !== '/' && !options.has(dir)) dir = path.dirname(dir)
    return options.get(dir)
  }
}

// TypeScript가 확인할 수 있는 경로를 이미 검증한 목록으로 한정한다.
function resolver(files, configs) {
  const options = mappings(configs)
  const local = (name) => name?.startsWith(base) && Object.hasOwn(files, name.slice(base.length))
  const host = { fileExists: local, readFile: () => undefined }
  return (file, body) => {
    const from = base + file
    const dir = path.dirname(from)
    const settings = { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, ...options(dir) }
    const parsed = ts.preProcessFile(body.toString(), true, true)
    const imports = new Set()
    for (const { fileName } of [...parsed.importedFiles, ...parsed.referencedFiles]) {
      const spec = fileName.split('?')[0]
      if (!spec || spec.includes('\\')) continue
      const relative = path.resolve(dir, spec)
      const target = spec.startsWith('.') && !script.test(spec) && local(relative)
        ? relative
        : ts.resolveModuleName(spec, from, settings, host).resolvedModule?.resolvedFileName
      if (local(target)) imports.add(target.slice(base.length))
    }
    return [...imports].sort()
  }
}

/** 허용된 원본의 지문과 직접 참조 경로를 기록한다. 파일 목록이나 경로 설정이 바뀌면 기존 import도 다시 해석한다. */
export function indexProject(root, previous = null) {
  root = fs.realpathSync(root)
  const read = (file) => fs.readFileSync(resolveFile(root, file))
  const names = list(root)
  const before = previous?.files || {}
  const configs = new Map(names.filter((f) => config.test(f)).map((f) => [f, read(f)]))
  const files = Object.fromEntries(names.map((name) => [name, {}]))
  const reuse = names.length === Object.keys(before).length &&
    names.every((f) => before[f] && (!configs.has(f) || before[f].hash === hash(configs.get(f))))
  const imports = resolver(files, configs)
  for (const file of names) {
    const body = configs.get(file) ?? read(file)
    const digest = hash(body)
    if (reuse && before[file].hash === digest) files[file] = before[file]
    else files[file] = { hash: digest, imports: script.test(file) ? imports(file, body) : [] }
  }
  const commit = revision(root, '--verify', 'HEAD')
  const branch = commit && revision(root, '--abbrev-ref', 'HEAD')
  return { files, branch: branch === 'HEAD' ? null : branch, commit }
}

// 양쪽에서 해시가 각각 한 번 나타날 때만 이동으로 묶는다. 같은 내용의 사본은 경로로 구별한다.
export function diff(before, after) {
  const removed = Object.keys(before).filter((file) => !after[file])
  const added = Object.keys(after).filter((file) => !before[file])
  const unique = (names, files) => {
    const index = new Map()
    for (const file of names) {
      const key = files[file].hash
      index.set(key, index.has(key) ? null : file)
    }
    return index
  }
  const old = unique(removed, before)
  const fresh = unique(added, after)
  const moved = new Set()
  const changes = []
  for (const file of added) {
    const key = after[file].hash
    const previous = fresh.get(key) && old.get(key)
    if (previous) {
      moved.add(previous)
      changes.push({ kind: 'renamed', file, previous, design: design.test(file) && design.test(previous) })
    } else changes.push({ kind: 'added', file, design: design.test(file) })
  }
  for (const file of removed)
    if (!moved.has(file)) changes.push({ kind: 'removed', file, design: design.test(file) })
  for (const file of Object.keys(after))
    if (before[file] && before[file].hash !== after[file].hash)
      changes.push({ kind: 'modified', file, design: design.test(file) })
  return changes.sort((a, b) => a.file.localeCompare(b.file))
}

function link(edges, from, to) {
  if (!edges.has(from)) edges.set(from, new Set())
  edges.get(from).add(to)
}

// Set 순회 중 새로 발견한 참조도 방문하고 순환 참조는 한 번만 처리한다.
function expand(edges, seeds) {
  const found = new Set(seeds)
  for (const id of found)
    for (const next of edges.get(id) || []) found.add(next)
  return found
}

// 공통 라우터에서 한 경로의 화면이나 진입 컴포넌트로 확인한 import만 역전파에서 제외한다.
// 이름을 바꾼 파일은 이전·현재 그래프 모두에서 같은 경로의 근거로 취급한다.
function pageImports(board, sources, changes) {
  const aliases = new Map(changes.filter((c) => c.kind === 'renamed').map((c) => [c.file, c.previous]))
  const original = (file) => aliases.get(file) ?? file
  const components = new Map((board.components || []).map((c) => [c.id, c]))
  const routers = new Map()
  const pages = new Map()
  function register(map, route, row) {
    for (const ref of row?.sourceRefs || []) {
      const file = sources.get(ref)
      if (file) link(map, original(file), route)
    }
  }
  for (const route of board.routes || []) {
    register(routers, route.id, route)
    register(pages, route.id, components.get(route.componentRef))
  }
  for (const screen of board.screens || []) {
    register(pages, screen.routeRef, screen)
    register(pages, screen.routeRef, components.get(screen.componentRef))
  }
  return (file, dependency) => {
    const routes = routers.get(original(file))
    const owners = pages.get(original(dependency))
    return routes?.size > 1 && owners?.size === 1 && routes.has(owners.values().next().value)
  }
}

/** 파일 변경을 이전·현재 import, 명시한 분석 단위 의존성, 화면 구성에 따라 전파한다. 디자인은 화면만 갱신한다. */
export function planChanges(previous, index, units = [], board = {}) {
  const changes = previous ? diff(previous.files, index.files) : []
  if (!changes.length) return { changes, affected: [], pages: [], files: [] }
  const sources = new Map((board.sources || []).map((s) => [s.id, s.file]))
  const pageImport = pageImports(board, sources, changes)
  const imports = new Map()
  for (const { files } of [previous, index])
    for (const [file, source] of Object.entries(files))
      for (const dependency of source.imports)
        if (!pageImport(file, dependency)) link(imports, dependency, file)
  // 경로 별칭이 바뀌면 소스 본문이 같아도 다른 모듈을 읽게 될 수 있다.
  const paths = (c) => c.previous ? [c.previous, c.file] : [c.file]
  const changed = changes.flatMap(paths)
  const analysis = changes.filter((c) => !c.design).flatMap(paths)
  if (changed.some((file) => config.test(file))) {
    const code = (source) => source.imports.filter((name) => !design.test(name))
    for (const [file, source] of Object.entries(index.files)) {
      const old = previous.files[file]
      if (!old || JSON.stringify(old.imports) === JSON.stringify(source.imports)) continue
      changed.push(file)
      if (JSON.stringify(code(old)) !== JSON.stringify(code(source))) analysis.push(file)
    }
  }
  const files = expand(imports, changed)
  const semantic = expand(imports, analysis)
  const dependents = new Map()
  for (const u of units) for (const id of u.dependsOn) link(dependents, id, u.id)
  const direct = units.filter((u) => u.files.some((file) => semantic.has(file)))
  const affected = expand(dependents, direct.map((u) => u.id))

  // 레이아웃, 중첩 요소와 데이터 근거가 실제로 쓰인 화면까지 추적한다. 이동 목적지는 포함하지 않는다.
  const owners = new Map()
  const entries = new Set((board.screens || []).map(s => s.componentRef))
  for (const [id, file] of sources) link(owners, file, id)
  for (const group of ['components', 'routes', 'layouts', 'screens', 'states', 'elements', 'actions',
    'dependencies', 'samples', 'styles', 'assets', 'transitions']) {
    for (const row of board[group] || []) {
      for (const ref of [...(row.sourceRefs || []), ...(row.upstreamRefs || []), ...(row.children || []).filter(id => !entries.has(id)), ...(row.states || []),
        ...(row.actionRefs || []), ...(row.styleRefs || []), row.componentRef, row.layoutRef,
        row.rootRef, row.routeRef, row.overlayRef, row.assetRef, row.repeatRef, row.dependencyRef])
        if (ref) link(owners, ref, row.id)
      for (const id of row.componentRefs || []) link(owners, row.id, id)
      // 전환의 목적지 근거가 출발점인 공통 메뉴의 소속 화면까지 오염시키지 않도록 한다.
    }
  }
  const reached = expand(owners, files)
  const pages = (board.screens || []).map((s) => s.id).filter((id) => reached.has(id))
  return { changes, affected: [...affected].sort(), pages: pages.sort(), files: [...files].sort() }
}
