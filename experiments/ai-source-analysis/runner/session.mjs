// 분석 단위는 분석자가 정한다. 저장된 입력과 의존성 지문으로만 재사용 여부를 판단한다.
import { prepareVisuals } from './visual.mjs'
import { progress, orphans } from './quality.mjs'
import { render } from '../renderer/render.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { hash, json, write, writeArtifact, resolveFile, list } from './files.mjs'
import { groups, checkUnit, validate } from './check.mjs'

const contract = hash(
  JSON.stringify(
    [
      'prompts/ANALYSIS.md',
      'prompts/VISUALIZATION.md',
      'prompts/OUTPUT.md',
      'prompts/VALIDATION.md',
      'schemas/storyboard.schema.json',
    ].map((f) => hash(fs.readFileSync(new URL('../' + f, import.meta.url)))),
  ),
)
const optional = (file, otherwise) => (fs.existsSync(file) ? json(file) : otherwise)
const digest = (value) => hash(JSON.stringify(value))
export function init(work, project, model, revision = 'local') {
  if (!model || fs.existsSync(path.join(work, 'session.json')))
    throw Error('Provide model and new work directory')
  const relative = path.relative(fs.realpathSync(project), path.resolve(work))
  if (!relative.startsWith('..' + path.sep) && !relative.startsWith('.'))
    throw Error('Keep work outside the input or use a hidden directory')
  fs.mkdirSync(path.join(work, 'units'), { recursive: true })
  write(path.join(work, 'session.json'), {
    root: fs.realpathSync(project),
    model,
    mode: 'direct',
    started: new Date(),
    revision,
  })
}

// 단위 사이의 순환 의존성을 허용하지 않는다. 공통 참조에 쓰인 파일도 입력에 포함한다.
function collect(work) {
  const session = json(path.join(work, 'session.json'))
  const cache = optional(path.join(work, 'draft.json'), null)
  const ids = new Map(),
    refs = new Map(),
    inputs = new Map()
  const board = Object.fromEntries(groups.map((g) => [g, []]))
  const dir = path.join(work, 'units')
  for (const f of fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .sort()) {
    const u = json(path.join(dir, f))
    checkUnit(u)
    if (f !== u.id + '.json') throw Error('Wrong unit filename ' + f)
    ids.set(u.id, u)
    if (u.project) {
      if (board.project) throw Error('Multiple projects')
      board.project = u.project
    }
    for (const key of groups) board[key].push(...(u[key] || []))
    for (const s of u.sources || []) refs.set(s.id, s)
  }
  // 보드와 단위가 같은 엘리먼트를 공유하므로 실제 사용 자산의 지문도 기존 단위 키에 포함된다.
  prepareVisuals(session.root,board)
  function fileKey(f) {
    if (!inputs.has(f)) {
      try {
        const body = fs.readFileSync(resolveFile(session.root, f))
        inputs.set(f, { hash: hash(body), lines: body.toString().split('\n').length })
      } catch {
        inputs.set(f, { hash: null, lines: 0 })
      }
    }
    return inputs.get(f)
  }
  const found = new Map(),
    pending = new Set()
  function key(id) {
    if (found.has(id)) return found.get(id)
    const u = ids.get(id)
    if (!u || pending.has(id)) throw Error('Missing or cyclic unit ' + id)
    pending.add(id)
    const files = new Set([...u.files, ...(u.sources || []).map((s) => s.file)])
    for (const g of groups)
      for (const row of u[g] || [])
        for (const r of row.sourceRefs || []) {
          if (refs.has(r)) files.add(refs.get(r).file)
        }
    const names = [...files].sort()
    const deps = u.dependsOn.map((d) => key(d).key)
    const hashes = names.map((n) => fileKey(n).hash)
    const listing = u.project ? digest(list(session.root)) : null
    const fingerprint = digest([
      contract,
      session.model,
      session.mode,
      session.settings || {},
      listing,
      u,
      names,
      hashes,
      deps,
    ])
    const entry = { id, key: fingerprint, files: names, dependsOn: u.dependsOn }
    found.set(id, entry)
    pending.delete(id)
    return entry
  }
  const units = [...ids.keys()].map(key)
  const reuse = [],
    stale = [],
    checkpoints = [],
    invalidCheckpoints = []
  for (const u of units) {
    if (cache?.keys?.[u.id] === u.key) reuse.push(u.id)
    else {
      stale.push(u.id)
      const check = optional(path.join(work, 'checkpoint-' + u.id + '.json'), null)
      if (check?.key === u.key) checkpoints.push(u.id)
      else if (check) invalidCheckpoints.push(u.id)
    }
  }
  const removed = Object.keys(cache?.keys || {}).filter((id) => !ids.has(id))
  const saved = path.join(work, 'storyboard.json')
  const draftHit =
    !!cache &&
    stale.length === 0 &&
    !removed.length &&
    fs.existsSync(saved) &&
    hash(fs.readFileSync(saved)) === cache.hash &&
    json(saved).metadata.revision === session.revision
  // 인증은 분석 입력과 HTML이 모두 유지되는 동안에만 유효하다.
  const receipt = optional(path.join(work, 'completed.json'), null)
  const artifact = draftHit ? validate(json(saved)) : null
  const htmlHash = artifact ? hash(render(artifact)) : null
  const html = path.join(work, 'storyboard.html')
  const htmlCurrent = !!(htmlHash && fs.existsSync(html) && hash(fs.readFileSync(html)) === htmlHash)
  const hit = !!(
    htmlCurrent &&
    draftHit &&
    receipt &&
    receipt.boardHash === cache.hash &&
    receipt.htmlHash === htmlHash &&
    approved(artifact, receipt)
  )
  const pages =
    artifact?.metadata.progress.map((p) => (hit ? { ...p, stage: 'verified' } : p)) ??
    board.routes
      .filter((r) => !r.redirect)
      .map((r) => ({
        routeRef: r.id,
        stage: board.screens.some((p) => p.routeRef === r.id) ? 'source' : 'pending',
      }))
  return {
    session,
    board,
    inputs,
    cache,
    units,
    saved,
    report: {
      reuse,
      stale,
      removed,
      checkpoints,
      invalidCheckpoints,
      hit,
      draftHit,
      boardHash: draftHit ? cache.hash : null,
      htmlHash,
      htmlCurrent,
      orphanActions: orphans(board),
      pages,
    },
  }
}
export const inspect = (work) => collect(work).report
export function stage(work, id) {
  const { units, inputs } = collect(work)
  const unit = units.find((u) => u.id === id)
  if (!unit || unit.files.some((f) => !inputs.get(f).hash)) throw Error('Missing unit or input ' + id)
  write(path.join(work, 'checkpoint-' + unit.id + '.json'), unit)
}
function log(work) {
  const file = path.join(work, 'reads.ndjson')
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((s) => JSON.parse(s))
    : []
}
function usage(work, session, inputs, sources) {
  const calls = log(work)
  const visits = calls.flatMap((c) => c.visited)
  for (const [name, last] of new Map(visits.map((v) => [v.file, v.hash]))) {
    if (inputs.has(name) && inputs.get(name).hash !== last)
      throw Error('Source changed after reading ' + name)
  }
  const readLines = new Map()
  for (const visit of visits) {
    if (inputs.get(visit.file)?.hash !== visit.hash) continue
    if (!readLines.has(visit.file)) readLines.set(visit.file, new Set())
    const seen = readLines.get(visit.file)
    for (const line of visit.lines) seen.add(line)
  }
  for (const source of sources) {
    const seen = readLines.get(source.file)
    for (let n = source.line; n <= (source.end ?? source.line); n++) {
      if (!seen?.has(n)) throw Error('Unread citation ' + source.id + ' ' + source.file + ' line ' + n)
    }
  }
  const current = calls.slice(session.previousReads ?? 0)
  const recent = current.flatMap((r) => r.visited)
  return {
    sessions: session.sessions ?? 1,
    inputTokens: session.inputTokens ?? null,
    outputTokens: session.outputTokens ?? null,
    readOperations: current.length,
    sourceBytes: recent.reduce((n, c) => n + c.bytes, 0),
    returnedBytes: current.reduce((n, c) => n + c.bytes, 0),
    distinctFiles: new Set(recent.map((c) => c.file)).size,
    retries: session.retries ?? 0,
    timeouts: session.timeouts ?? 0,
    failures: session.failures ?? 0,
  }
}
// 초안은 부분 재사용할 수 있지만 원본 대조와 브라우저 검증을 통과해야 완료된다.
export function finish(work) {
  const { board, inputs, session, units, report, cache, saved } = collect(work)
  const html = path.join(work, 'storyboard.html')
  if (report.draftHit) {
    const savedBoard = validate(json(saved))
    if (!report.htmlCurrent) writeArtifact(html, render(savedBoard))
    return savedBoard
  }
  if (
    report.invalidCheckpoints.length ||
    (cache && report.stale.some((id) => !report.checkpoints.includes(id)))
  )
    throw Error('Review and stage changed units before finalizing: ' + report.stale)
  validate(board, true)
  for (const [name, file] of inputs) if (!file.hash) throw Error('Missing or excluded source ' + name)
  const sources = new Map()
  for (const s of board.sources) {
    const meta = inputs.get(s.file)
    if ((s.end ?? s.line) > meta.lines)
      throw Error('Out of range ' + s.id + ' ' + s.file + ' max ' + meta.lines)
    sources.set(s.id, [s, meta.hash])
  }
  const sourceHashes = Object.fromEntries([...inputs].map(([f, v]) => [f, v.hash]))
  const componentHashes = Object.fromEntries(
    board.components.map((c) => [c.id, digest(c.sourceRefs.map((id) => sources.get(id)))]),
  )
  const metadata = {
    model: session.model,
    revision: session.revision,
    mode: session.mode,
    started: session.started,
    finished: new Date().toISOString(),
    contractHash: contract,
    units,
    sourceHashes,
    componentHashes,
    usage: usage(work, session, inputs, board.sources),
    progress: progress(board),
  }
  const result = validate({ schemaVersion: '1.1', metadata, ...board })
  write(saved, result)
  writeArtifact(html, render(result))
  write(path.join(work, 'draft.json'), {
    keys: Object.fromEntries(units.map((u) => [u.id, u.key])),
    hash: hash(fs.readFileSync(saved)),
  })
  return result
}
// 보고서의 진위와 독립성은 QA 담당자의 책임이다. 코드는 누락과 버전 불일치를 차단한다.
function approved(board, receipt) {
  const pages = board.metadata.progress
  const checks = ['jsx', 'children', 'lists', 'styles', 'actions', 'conditions', 'desktop', 'mobile']
  if (
    orphans(board).length ||
    receipt.tool !== 'Playwright MCP' ||
    typeof receipt.reviewer !== 'string' ||
    !receipt.reviewer.trim() ||
    !Array.isArray(receipt.pages) ||
    !pages.length ||
    pages.length !== receipt.pages.length
  )
    return false
  return pages.every((p) => {
    const row = receipt.pages.find((x) => x.routeRef === p.routeRef)
    return (
      p.stage === 'visualized' &&
      !p.issues.length &&
      typeof row?.evidence === 'string' &&
      !!row.evidence.trim() &&
      checks.every((k) => row[k] === true)
    )
  })
}
export function accept(work, receipt) {
  const { report, saved } = collect(work)
  if (
    !report.draftHit ||
    !report.htmlCurrent ||
    report.boardHash !== receipt.boardHash ||
    report.htmlHash !== receipt.htmlHash ||
    !approved(json(saved), receipt)
  )
    throw Error('Incomplete or stale QA evidence')
  write(path.join(work, 'completed.json'), receipt)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [op, work, ...args] = process.argv.slice(2)
  if (op === 'start') {
    const root = fs.realpathSync(work)
    const model = process.env.STORYBOARD_MODEL || 'Codex'
    const target = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../.work',
      digest([root, model]).slice(0, 20),
    )
    if (!fs.existsSync(path.join(target, 'session.json'))) init(target, root, model)
    const status = inspect(target)
    const task = status.hit
      ? 'Reuse accepted board without analysis.'
      : status.draftHit && !status.htmlCurrent
        ? 'Run finish to regenerate the HTML, then verify it.'
        : status.draftHit
          ? 'Reuse assembled draft. Check outstanding page issues and independent verification.'
          : 'Analyze all pending and affected pages with direct source reads. Stage units, finish draft, render, request independent QA.'
    console.log(
      JSON.stringify(
        {
          work: target,
          task,
          instructions: ['ANALYSIS', 'VISUALIZATION', 'OUTPUT', 'VALIDATION'].map(
            (x) => 'prompts/' + x + '.md',
          ),
          ...status,
        },
        null,
        2,
      ),
    )
  } else if (op === 'accept') accept(work, json(args[0]))
  else if (op === 'init') init(work, ...args)
  else if (op === 'stage') for (const id of args) stage(work, id)
  else if (op === 'status') console.log(JSON.stringify(inspect(work), null, 2))
  else if (op === 'finish') {
    const before = inspect(work)
    console.log(JSON.stringify({ before, metadata: finish(work).metadata.usage }, null, 2))
  } else
    throw Error(
      'start ROOT | accept WORK REPORT | init WORK ROOT MODEL [REV] | status WORK | stage WORK ID ... | finish WORK',
    )
}
