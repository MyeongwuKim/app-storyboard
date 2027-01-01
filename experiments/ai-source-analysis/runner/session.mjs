export {snapshotUnits} from './orchestrate.mjs'
import {serviceMap,resumePlan,saveUnit} from './orchestrate.mjs'
// 분석 단위는 분석자가 정한다. 저장된 입력과 의존성 지문으로만 재사용 여부를 판단한다.
import { detectDevices } from './devices.mjs'
import { prepareVisuals } from './visual.mjs'
import { progress, orphans, reviewContinuity } from './quality.mjs'
import { render } from '../renderer/render.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { boundary, readStats, hash, json, write, writeArtifact, resolveFile, list } from './files.mjs'
import { indexProject, planChanges } from './impact.mjs'
import { groups, prepareUnit, validate } from './check.mjs'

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
// navigation은 선택 필드다. 이 조합만 직전 계약의 중단 기록을 읽고 새 체크포인트는 현 계약으로 쓴다.
const preNavigation = '70b07f4bf65ee122a58e25babb7d338b5b078b77ed154dcd0a9577f18c945c41'
const navigation = '982a518b2afcbb644a6adbf3eff7b443e581154b906e689e9db90352c0810714'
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
  // 기존 지문 형식은 그대로 읽는다. 새 분석부터 목록 변경과 개별 화면의 인용을 분리한다.
  // 1.1의 추가 필드는 선택 사항이다. 이 명시적 버전 조합만 기존 입력 지문과 호환된다.
  const oldBoard = path.join(work, 'storyboard.json')
  const prior = cache && fs.existsSync(oldBoard) && hash(fs.readFileSync(oldBoard)) === cache.hash
    ? (cache.inputContract || json(oldBoard).metadata?.contractHash) : null
  const inputContract = contract === navigation &&
    [preNavigation,
     'f17885dbff732379fdbf9bbde4a127249b81d57e7f08866ae5725697c2777dc4',
     'da287fea2191a999fd2f80a0fee2dd69a77d8ba0112472b9a8f747cfc91a22d4',
     '7ace5fded1e8e7b21f4bc241a2c1fcf6a1af9f468b6abc5b3aee0df62598c4ee',
      '3af208ee531fa1dd8c8ceb74b5849159aee6f26170bd01b9949ffdf9b3e414f6'].includes(prior) ? prior : contract
  const scoped = !cache || !!cache.scoped
  const projectIndex = indexProject(session.root, cache?.index)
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
    prepareUnit(u)
    if (f !== u.id + '.json') throw Error('Wrong unit filename ' + f)
    ids.set(u.id, u)
    if (u.project) {
      if (board.project) throw Error('Multiple projects')
      board.project = u.project
    }
    for (const key of groups) board[key].push(...(u[key] || []))
    for (const s of u.sources || []) refs.set(s.id, s)
  }
  // 프로그램이 만든 스타일과 바이너리가 원본 분석 단위의 지문을 바꾸지 않도록 조립 전에 기록한다.
  const declarations = new Map([...ids].map(([id, u]) => [id, digest(u)]))
  if (board.project && !board.project.devices)
    board.project = {...board.project, devices:detectDevices(session.root,board)}
  prepareVisuals(session.root, board)
  const visualFiles = new Set(
    (board.design?.resources || []).flatMap((r) =>
      r.status === 'loaded'
        ? [r.file, ...(r.dependencies || []).map((d) => d.file)].filter((f) => /\.(?:s?css|svg)$/i.test(f))
        : [],
    ),
  )
  const designKey = digest([board.project?.devices, board.design, board.elements.filter((e) => e.visual).map((e) => [e.computed,e.variants])])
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
    // AI가 지정한 기기 근거는 기존 단위와 동일하게 접근 범위와 줄 번호·내용 지문을 검사한다.
    for (const {file,line} of u.project?.devices?.references || []) {
      if (!fileKey(file).hash || line > fileKey(file).lines) throw Error('Invalid device evidence ' + file)
      files.add(file)
    }
    for (const g of groups)
      for (const row of u[g] || [])
        for (const r of row.sourceRefs || []) {
          if (scoped && u.project && g === 'screens' && !u.sources?.some(s => s.id === r)) continue
          if (refs.has(r)) files.add(refs.get(r).file)
        }
    const names = [...files].sort()
    const deps = u.dependsOn.map((d) => key(d).key)
    // 같은 시트를 수동 스타일, 상태 설명 등의 근거로 인용한 경우에는 재검토가 필요하다.
    const automatic = new Set()
    const manual = new Set()
    for (const group of groups)
      for (const row of u[group] || [])
        for (const ref of row.sourceRefs || []) {
          const file = refs.get(ref)?.file
          if (
            group === 'elements' &&
            ((row.visual?.sheets?.includes(ref) &&
              !Object.keys(row.style || {}).length &&
              !row.styleRefs?.length) ||
              (row.visual?.sourceRef === ref &&
                (row.visual.icon || row.visual.font || row.visual.background)))
          )
            automatic.add(file)
          else manual.add(file)
        }
    const hashes = names.map((n) => {
      const input = fileKey(n)
      return visualFiles.has(n) && automatic.has(n) && !manual.has(n) && input.hash ? 'design' : input.hash
    })
    const listing = u.project && !scoped ? digest(list(session.root)) : null
    const fingerprint = digest([
      inputContract,
      session.model,
      session.mode,
      session.settings || {},
      listing,
      declarations.get(id),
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
  // 명시한 단위 키 외에도 직접 인용하지 않은 import 대상의 변경을 반영한다.
  const impact = planChanges(cache?.index, projectIndex, units, board)
  const indirect = new Set(impact.affected)
  // 새 파일이 라우트를 제공하는지는 목록 담당 단위에서 확인한다. 무관한 형제까지 전파하지 않는다.
  if (impact.changes.some(c => !c.design && c.kind !== 'modified'))
    for (const u of ids.values()) if (u.project) indirect.add(u.id)
  // 단위 키가 그대로라도 가져온 함수가 변경됐으면 이전의 수동 검토를 재사용하지 않는다.
  const reviewKey = digest(impact.changes.filter(c => !c.design).map(c => [c, projectIndex.files[c.file]?.hash]))
  const reuse = [],
    stale = [],
    checkpoints = [],
    invalidCheckpoints = []
  for (const u of units) {
    if (cache?.keys?.[u.id] === u.key && !indirect.has(u.id)) reuse.push(u.id)
    else {
      stale.push(u.id)
      const check = optional(path.join(work, 'checkpoint-' + u.id + '.json'), null)
      if (check?.key === u.key && (!indirect.has(u.id) || check.reviewKey === reviewKey)) checkpoints.push(u.id)
      else if (check) invalidCheckpoints.push(u.id)
    }
  }
  const removed = Object.keys(cache?.keys || {}).filter((id) => !ids.has(id))
  const saved = path.join(work, 'storyboard.json')
  const sourceHit =
    !!cache &&
    stale.length === 0 &&
    !removed.length &&
    fs.existsSync(saved) &&
    hash(fs.readFileSync(saved)) === cache.hash &&
    json(saved).metadata.revision === session.revision
  const designOnly = sourceHit && cache.designKey !== designKey
  // 이미 안전 검사를 거친 자산 지문끼리 비교한다. 바이너리를 텍스트 읽기 허용 목록에 넣지 않는다.
  if (designOnly) {
    const resources = b => new Map((b.design?.resources || []).filter(r => r.file && r.hash)
      .map(r => [r.file, r.hash]))
    const before = resources(json(saved)), after = resources(board)
    const known = new Set(impact.changes.map(change => change.file))
    for (const file of new Set([...before.keys(), ...after.keys()])) {
      if (!known.has(file) && before.get(file) !== after.get(file))
        impact.changes.push({kind: !after.has(file) ? 'removed' : !before.has(file) ? 'added' : 'modified', file, design:true})
    }
  }
  const draftHit = sourceHit && !designOnly
  // 인증은 분석 입력과 HTML이 모두 유지되는 동안에만 유효하다.
  const receipt = optional(path.join(work, 'completed.json'), null)
  const artifact = draftHit ? validate(json(saved)) : null
  const htmlHash = artifact ? hash(render(artifact, cache.explorer)) : null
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
    projectIndex,
    inputContract,
    reviewKey,
    scoped,
    cache,
    units,
    saved,
    designKey,
    report: {
      sourceReads: readStats(work),
      needsIndex: draftHit && !cache.index,
      inputKey: digest(projectIndex.files),
      plan: { ...impact, affected: stale, reuse, branch: projectIndex.branch, commit: projectIndex.commit,
        lastUpdate: cache?.explorer?.plan?.updated ?? null },
      reuse,
      stale,
      removed,
      checkpoints,
      invalidCheckpoints,
      hit,
      draftHit,
      designOnly,
      boardHash: draftHit ? cache.hash : null,
      htmlHash,
      htmlCurrent,
      orphanActions: orphans(board),
      pages,
    },
  }
}
export function resume(store,work,normalize,target) {
  return resumePlan(store,work,indexProject(json(path.join(work,'session.json')).root),contract,normalize,target,
    contract===navigation ? [preNavigation] : [])
}
export const inspect = (work) => collect(work).report
export function stage(work, id) {
  const { units, inputs, reviewKey } = collect(work)
  const unit = units.find((u) => u.id === id)
  if (!unit || unit.files.some((f) => !inputs.get(f).hash)) throw Error('Missing unit or input ' + id)
  write(path.join(work, 'checkpoint-' + unit.id + '.json'), { ...unit, reviewKey })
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
  const gaps = []
  for (const source of sources) {
    const seen = readLines.get(source.file)
    for (let n = source.line; n <= (source.end ?? source.line); n++) {
      if (!seen?.has(n)) {
        gaps.push(source.id + ' ' + source.file + ' line ' + n + ' (end ' + (source.end ?? source.line) + ')')
        break
      }
    }
  }
  if (gaps.length) throw Error('Unread citation ' + gaps.slice(0,12).join(', '))
  const current = calls.slice(boundary(work,session.previousReads ?? 0)).filter((c) => c.op !== 'design-refresh')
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
// 예측을 공개하기 전에 각 표본에 실제로 읽은 원본 행이 있는지 별도 세션에서 확인한다.
export function verifySample(work,root) {
  if(typeof root!=='string'||root!==json(path.join(work,'session.json')).root)throw Error('Unexpected QA root')
  const samples=json(path.join(work,'truth.json'))?.samples
  if(!Array.isArray(samples)||!samples.length)throw Error('Expected independent samples')
  const visits=log(work).filter(c=>['read','read-new','search'].includes(c.op)).flatMap(c=>c.visited)
  for(const item of samples){
    if(typeof item?.expected!=='string'||!item.expected.trim()||!Number.isSafeInteger(item.line)||item.line<1)
      throw Error('Malformed independent sample')
    const digest=hash(fs.readFileSync(resolveFile(root,item.file)))
    if(!visits.some(v=>v.file===item.file && v.hash===digest && v.lines.includes(item.line)))
      throw Error('Missing independent source read')
  }
}

// 모델이 종료되기 전에 원문 대조가 빠진 단위만 찾는다. 판정 기준은 실제 조립과 공유한다.
export function checkDraft(work) {
  const {board,inputs,session} = collect(work)
  validate(board,true)
  const map = serviceMap(work,board)
  usage(work,session,inputs,board.sources)
  return {checked:board.sources.length, review:reviewContinuity(board,map)}
}

// 초안은 부분 재사용할 수 있지만 원본 대조와 브라우저 검증을 통과해야 완료된다.
export function finish(work, previousPlan) {
  const { board, inputs, projectIndex, inputContract, scoped, session, units, report, cache, saved, designKey } = collect(work)
  const html = path.join(work, 'storyboard.html')
  if (report.draftHit) {
    // 이전 버전의 초안에는 직접 인용한 파일만 있다. 최초 재사용 시점부터 간접 입력을 추적한다.
    if (!cache.index) write(path.join(work, 'draft.json'), { ...cache, index: projectIndex })
    const savedBoard = validate(json(saved))
    if (!report.htmlCurrent) writeArtifact(html, render(savedBoard, cache.explorer))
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
    contractHash: report.designOnly ? json(saved).metadata.contractHash : contract,
    units,
    sourceHashes,
    componentHashes,
    // 디자인만 갱신하면 기존 분석의 사용량을 보존한다. 새 소스 조회로 기록하지 않는다.
    usage: report.designOnly
      ? validate(json(saved)).metadata.usage
      : usage(work, session, inputs, board.sources),
    progress: progress(board),
  }
  const result = validate({ schemaVersion: '1.1', metadata, ...board })
  // 계획은 뷰어용 부가 정보다. 기존 1.1 분석 데이터와 독립 검증 기준을 변경하지 않는다.
  const plan = previousPlan || report.plan
  const explorer = { map:serviceMap(work,result), plan: { ...plan, updated: metadata.finished,
    commit: projectIndex.commit, branch: projectIndex.branch,
    affected: units.filter(u => !plan.reuse.includes(u.id)).map(u => u.id) } }
  const markup = render(result, explorer)
  if (report.designOnly) {
    // 자동 수집으로 다시 읽은 디자인 파일의 근거만 별도 기록한다. 후속 JSX 변경 시
    // 기존 분석자가 읽은 소스와 이 기록을 구분하고 AI 조회량에서는 제외한다.
    const previous = json(saved).metadata.sourceHashes
    const visited = []
    for (const [file, meta] of inputs) {
      if (previous[file] === meta.hash) continue
      const lines = board.sources
        .filter((s) => s.file === file)
        .flatMap((s) => Array.from({ length: (s.end ?? s.line) - s.line + 1 }, (_, i) => s.line + i))
      visited.push({ file, hash: meta.hash, lines, bytes: fs.statSync(resolveFile(session.root, file)).size })
    }
    if (visited.length)
      fs.appendFileSync(
        path.join(work, 'reads.ndjson'),
        JSON.stringify({ at: new Date(), op: 'design-refresh', visited, bytes: 0 }) + '\n',
      )
    const backup = fs.mkdtempSync(path.join(work, 'design-history-'))
    for (const file of ['draft.json', 'storyboard.json', 'storyboard.html', 'completed.json']) {
      const src = path.join(work, file)
      if (fs.existsSync(src) && fs.lstatSync(src).isFile()) fs.copyFileSync(src, path.join(backup, file))
    }
  }
  write(saved, result)
  writeArtifact(html, markup)
  write(path.join(work, 'draft.json'), {
    designKey,
    index: projectIndex,
    inputContract,
    scoped,
    explorer,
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
  else if (op === 'save') saveUnit(work, JSON.parse(fs.readFileSync(0,'utf8')))
  else if (op === 'stage') for (const id of args) stage(work, id)
  else if (op === 'check') console.log(JSON.stringify(checkDraft(work)))
  else if (op === 'status') console.log(JSON.stringify(inspect(work), null, 2))
  else if (op === 'finish') {
    const before = inspect(work)
    console.log(JSON.stringify({ before, metadata: finish(work).metadata.usage }, null, 2))
  } else
    throw Error(
      'start ROOT | accept WORK REPORT | init WORK ROOT MODEL [REV] | check WORK | status WORK | stage WORK ID ... | finish WORK',
    )
}
