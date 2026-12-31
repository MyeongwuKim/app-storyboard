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
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [work, op, ...args] = process.argv.slice(2)
  const { root } = json(path.join(work, 'session.json'))
  const out = [],
    visited = []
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
    for (let i = a; i <= Math.min(lines.length, b); i++)
      if (!needle || lines[i - 1].toLowerCase().includes(needle.toLowerCase())) shown.push(i)
    if (!shown.length) return
    out.push('### ' + file, ...shown.map((i) => i + ' ' + lines[i - 1]))
    visited.push({
      file,
      hash: hash(body),
      lines: shown,
      bytes: shown.reduce((n, i) => n + Buffer.byteLength(lines[i - 1]) + (i < lines.length ? 1 : 0), 0),
    })
  }
  if (op === 'read') args.forEach((a) => read(a))
  else if (op === 'list' || op === 'search') {
    const files = list(root).filter((f) =>
      f.toLowerCase().includes((args[op === 'list' ? 0 : 1] || '').toLowerCase()),
    )
    if (op === 'search' && args[0]) files.forEach((f) => read(f, args[0]))
    else out.push(...files)
  } else throw Error('list [path-fragment] | search literal [path-fragment] | read file[:first-last] ...')
  const text = out.join('\n')
  fs.appendFileSync(
    path.join(work, 'reads.ndjson'),
    JSON.stringify({ at: new Date(), op, visited, bytes: Buffer.byteLength(text) }) + '\n',
  )
  console.log(text)
}
