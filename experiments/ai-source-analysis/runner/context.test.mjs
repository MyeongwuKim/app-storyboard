import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { readStats, write, hash } from './files.mjs'

function sample(t) {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'direct-context-')))
  t.after(() => fs.rmSync(work, { recursive: true, force: true }))
  const root = path.join(work, 'src')
  fs.mkdirSync(root)
  write(path.join(work, 'session.json'), { root })
  const source = path.join(root, 'app.jsx')
  fs.writeFileSync(source, 'first\nsecond\nthird')
  const file = path.join(work, 'reads.ndjson')
  const cli = (...args) => spawnSync(process.execPath, [path.join(import.meta.dirname, 'files.mjs'), work, ...args], {encoding:'utf8'})
  return {work, file, source, cli}
}

test('read-new skips only previously returned lines, within and across calls, without creating new citations', t => {
  const {work, file, cli} = sample(t)
  assert.equal(readStats(work).operations, 0)
  cli('list')
  cli('search', 'second')
  const out = cli('read-new','app.jsx:1-2','app.jsx:1-3')
  assert.equal(out.status, 0, out.stderr)
  assert.equal(out.stdout.match(/1 first/g)?.length, 1)
  assert.doesNotMatch(out.stdout, /2 second/)
  assert.match(out.stdout, /3 third/)
  assert.doesNotMatch(cli('read-new','app.jsx').stdout, /first|second|third/)
  assert.match(cli('read','app.jsx').stdout, /1 first\n2 second\n3 third/)
  const log = fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(log[2].visited.map(v=>v.lines), [[1],[3]])
  assert.deepEqual(log[3].visited, [])
  assert.deepEqual(readStats(work), {operations:5, readLines:6, uniqueLines:3, repeatedLines:3,
    skippedLines:6, returnedBytes:log.reduce((sum, v)=>sum+v.bytes,0)})
  assert.equal(readStats(work,4).uniqueLines,3)
  assert.doesNotMatch(fs.readFileSync(file,'utf8'), /first|second|third/)
})

test('version changes, design refresh, masking and excluded paths cannot create false hits', t => {
  const {work, file, source, cli} = sample(t)
  cli('read', 'app.jsx')
  const body = 'changed\nconst apiKey = "sensitive-test-value"'
  fs.writeFileSync(source,body)
  fs.appendFileSync(file, JSON.stringify({op:'design-refresh',visited:[{file:'app.jsx',hash:hash(body),lines:[1,2]}]})+'\n')
  const out = cli('read-new','app.jsx')
  assert.match(out.stdout, /1 changed/)
  assert.match(out.stdout, /redacted/)
  assert.doesNotMatch(out.stdout, /sensitive-test-value/)
  assert.equal(readStats(work).uniqueLines, 5)
  assert.notEqual(cli('read-new','../session.json').status,0)
  fs.writeFileSync(source,'first\nsecond\nthird')
  assert.match(cli('read-new','app.jsx').stdout,/1 first/)
})

test('an explicit session boundary or untrusted read log never suppresses fresh source evidence', t => {
  const {work, file, source, cli} = sample(t)
  cli('read','app.jsx')
  write(path.join(work,'session.json'), {root:path.dirname(source), previousReads:1})
  assert.match(cli('read-new','app.jsx').stdout, /1 first/)
  fs.unlinkSync(file)
  fs.symlinkSync(source,file)
  assert.throws(() => readStats(work), /Unsafe read log/)
  assert.notEqual(cli('read-new','app.jsx').status,0)
  assert.equal(fs.readFileSync(source,'utf8'),'first\nsecond\nthird')
})
