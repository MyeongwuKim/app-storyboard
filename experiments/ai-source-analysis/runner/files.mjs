// 소스 내용을 해석하지 않고 분석자가 요청한 일반 텍스트 범위와 분량만 기록한다.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
export const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
export function write(file, data) {
  writeArtifact(file, JSON.stringify(data, null, 2) + '\n')
}
export function writeArtifact(file, body) {
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, body, { flag: 'wx', mode: 0o600 })
  fs.renameSync(tmp, file)
}
const allowed = /\.(?:[cm]?[jt]sx?|css|scss|sass|less|html|json|graphql|gql|proto|svg|yaml|yml)$/i
const skip =
  /^(?:\..*|node_modules|dist|build|coverage|results?|reports?|qa|qa-results|playwright-report|storyboard\.json|truth\.json|__snapshots__|__tests__|tests?|e2e|fixtures|.*\.(?:spec|test|stories)\..*|.*lock.*\.(?:json|yaml)|.*(?:secret|private-key|(?:credential|password)(?![a-z0-9]*(?:fields|form)\.[jt]sx$)).*)$/i
// Allow a form component file, never a credential-named directory.
const skipDir = (name) => skip.test(name) || /credential|password/i.test(name)
export function allowedName(name) {
  return (
    allowed.test(name) &&
    !name
      .split('/')
      .some((s, i, parts) => !s || s === '..' || (i === parts.length - 1 ? skip.test(s) : skipDir(s))) &&
    !name.includes('\\')
  )
}
export function resolveFile(root, name) {
  if (!allowedName(name)) throw Error('Excluded path ' + name)
  const full = path.join(root, name)
  if (fs.realpathSync(full) !== full || !fs.statSync(full).isFile() || fs.statSync(full).size > 2500000)
    throw Error('Unsafe or large source ' + name)
  return full
}
export function list(root, dir = '') {
  return fs
    .readdirSync(path.join(root, dir), { withFileTypes: true })
    .flatMap((f) => {
      const rel = path.posix.join(dir, f.name)
      if (skip.test(f.name) || f.isSymbolicLink()) return []
      if (f.isDirectory()) return skipDir(f.name) ? [] : list(root, rel)
      return f.isFile() && allowedName(rel) && fs.statSync(path.join(root, rel)).size <= 2500000 ? [rel] : []
    })
    .sort()
}
// 줄 번호와 입력 해시는 원본 기준으로 유지하고 모델에 보여 주는 텍스트만 마스킹한다.
function publicLines(body, file) {
  const hidden = /-----BEGIN [ A-Z]*PRIVATE KEY-----|"(?:cookies|origins)"\s*:\s*\[/
  if (hidden.test(body) || (/\.ya?ml$/i.test(file) &&
    /(?:pass(?:word|wd)|token|api[_-]?key|secret|cookie|authorization|credential|private[_-]?key)["']?\s*:/i.test(body))) return null
  return body
    .replace(/((?:pass(?:word|wd)|token|api[_-]?key|secret|cookie|authorization)["']?\s*[:=]\s*)(["'\x60])([^\r\n]*?)\2/gi, '$1$2[redacted]$2')
    .replace(/\b(?:eyJ[\w-]+\.[\w-]+\.[\w-]+|sk-(?:proj-)?[\w-]{18,}|gh[pousr]_\w{20,}|xox[bpar]-[\w-]{12,}|AKIA[A-Z0-9]{16})\b/g,'[redacted]')
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi,'[redacted-email]')
    .split('\n')
}
// 열람 기록은 데이터로만 다룬다. 기록 속 경로를 열거나 원문을 통계에 포함하지 않는다.
function* history(work, start) {
  const file = path.join(work, 'reads.ndjson')
  const info = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isFile() || info.nlink !== 1) throw Error('Unsafe read log')
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!raw || start-- > 0) continue
    let entry
    try { entry = JSON.parse(raw) } catch { throw Error('Invalid read log') }
    if (!['read', 'read-new', 'search', 'list'].includes(entry?.op)) continue
    if (!Array.isArray(entry.visited) || entry.visited.some(v =>
      typeof v?.file !== 'string' || typeof v.hash !== 'string' || !Array.isArray(v.lines) ||
      v.lines.some(n => !Number.isSafeInteger(n) || n < 1))) throw Error('Invalid read log')
    yield entry
  }
}

// 통계는 파일·해시·행 기준이며 이전 버전으로 돌아간 경우도 같은 내용으로 집계한다.
export function boundary(work, fallback=0) {
  const marker=path.join(work,'read-start.json')
  if(!fs.existsSync(marker))return fallback
  const start=json(marker)
  return Number.isSafeInteger(start)&&start>=0 ? start : fallback
}
export function readStats(work, start = boundary(work)) {
  const stats = { operations: 0, readLines: 0, uniqueLines: 0, repeatedLines: 0, skippedLines: 0, returnedBytes: 0 }
  const seen = new Map()
  for (const entry of history(work, start)) {
    stats.operations++
    if (Number.isSafeInteger(entry.bytes)) stats.returnedBytes += entry.bytes
    if (Number.isSafeInteger(entry.skipped)) stats.skippedLines += entry.skipped
    for (const visit of entry.visited) {
      const key = JSON.stringify([visit.file, visit.hash])
      if (!seen.has(key)) seen.set(key, new Set())
      const lines = seen.get(key)
      for (const n of visit.lines) {
        stats.readLines++
        if (lines.has(n)) stats.repeatedLines++
        else stats.uniqueLines++
        lines.add(n)
      }
    }
  }
  return stats
}

// 생략은 가장 최근에 반환한 버전에서만 허용한다. 디자인 갱신 기록은 읽기 근거가 아니다.
function latest(seen, file, digest) {
  if (seen.get(file)?.digest !== digest) seen.set(file, { digest, lines: new Set() })
  return seen.get(file).lines
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [work, op, ...args] = process.argv.slice(2)
  const { root, previousReads } = json(path.join(work, 'session.json'))
  const out = [],
    visited = []
  const seen = op === 'read-new' ? new Map() : null
  let skipped = 0
  if (seen) for (const entry of history(work, boundary(work, previousReads ?? 0))) {
    for (const visit of entry.visited) {
      const lines = latest(seen, visit.file, visit.hash)
      for (const n of visit.lines) lines.add(n)
    }
  }
  function read(spec, needle) {
    const [, file, start, end] = spec.match(/^([^:]+)(?::(\d+)(?:-(\d+))?)?$/) ?? []
    if (!file) throw Error('Use file[:start-end]')
    const body = fs.readFileSync(resolveFile(root, file), 'utf8')
    const lines = publicLines(body, file)
    if (!lines) {
      if (needle) return
      throw Error('Excluded sensitive source')
    }
    const a = Number(start || 1),
      b = Number(end || start || lines.length)
    if (a < 1 || a > b || a > lines.length) throw Error('Invalid range ' + spec)
    const shown = []
    const previous = seen && latest(seen, file, hash(body))
    for (let i = a; i <= Math.min(lines.length, b); i++) {
      if (needle && !lines[i - 1].toLowerCase().includes(needle.toLowerCase())) continue
      if (previous?.has(i)) {
        skipped++
        continue
      }
      previous?.add(i)
      shown.push(i)
    }
    if (!shown.length) return
    out.push('### ' + file, ...shown.map((i) => i + ' ' + lines[i - 1]))
    visited.push({
      file,
      hash: seen?.get(file).digest ?? hash(body),
      lines: shown,
      bytes: shown.reduce((n, i) => n + Buffer.byteLength(lines[i - 1]) + (i < lines.length ? 1 : 0), 0),
    })
  }
  if (op === 'read' || seen) args.forEach((a) => read(a))
  else if (op === 'list' || op === 'search') {
    const files = list(root).filter((f) =>
      f.toLowerCase().includes((args[op === 'list' ? 0 : 1] || '').toLowerCase()),
    )
    if (op === 'search' && args[0]) files.forEach((f) => read(f, args[0]))
    else out.push(...files)
  } else throw Error('list [path-fragment] | search literal [path-fragment] | read | read-new file[:first-last] ...')
  if (skipped) out.push('Skipped ' + skipped + ' previously returned lines. Use read to repeat.')
  const text = out.join('\n')
  fs.appendFileSync(
    path.join(work, 'reads.ndjson'),
    JSON.stringify({ at: new Date(), op, visited, bytes: Buffer.byteLength(text), skipped: skipped || undefined }) + '\n',
  )
  console.log(text)
}
