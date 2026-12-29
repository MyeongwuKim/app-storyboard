// 기존 Closet 53건의 일치 기준을 고정하고, 전체 탐색의 시간·중복·중단 사유를 별도로 기록한다.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {createHash} from 'node:crypto'

const dir = resolve('.app-storyboard/accuracy/explorer')
const prior = join(dir,'../react-general')
const {frameReady,interactionEvidence} = await import(join(dir,'before/packages/core/dist/exploration-stats.js'))
const load = path=>JSON.parse(readFileSync(path))
const truth = load(join(dir,'before/closet-truth.json'))
const inventory = Object.keys(load(join(dir,'before/auto2-observed.json'))).filter(p=>p!='/login')
const original = load(join(prior,'closet-report.json'))
const phases = ['before','pilot','after','final','balanced']
assert.deepEqual(truth,load(join(prior,'closet-truth.json')))
assert.equal(new Set(truth.map(c=>c.id)).size,53)
assert.equal(new Set(truth.map(c=>JSON.stringify(c.loc))).size,25)
assert.equal(inventory.length,17)
const endpoint = p=>JSON.stringify([p.screenId,p.instanceId,p.stateId])
const path = s=>new URL(s.url).pathname+new URL(s.url).search
const count = values=>Object.fromEntries(Object.entries(Object.groupBy(values,v=>v)).map(([k,v])=>[k,v.length]))
const reason = e=>[e.status,e.failureStage??e.cause,e.cause==='budget'
  ? e.reason?.match(/^max(?:DataActionsPerFrame|DurationMs|Nodes|StateDepth|DataDepth|StatesPerScreen)\b/)?.[0] : undefined]
  .filter(Boolean).join('/')
const rate = (n,d)=>d ? n*100/d : null
const sha = file=>createHash('sha256').update(readFileSync(file)).digest('hex')

/** 원본 score.mjs와 같은 기준을 적용한다. 전환이 없으면 연결된 각 이벤트 상태를 남긴다. */
function score(file,phase,maxNodes=75) {
  const r = load(file)
  assert.equal(r.isolatedExploration,true)
  assert.deepEqual(r.startUrls.map(url=>path({url})),['/'])
  assert.deepEqual(r.limits,{maxStateDepth:2,maxDataDepth:3,maxDataActionsPerFrame:6,
    maxStatesPerScreen:24,maxNodes,maxDurationMs:220000})
  assert.deepEqual(r.viewport,{width:390,height:844})
  const frames = new Map()
  for(const s of r.screens) for(const i of s.instances) for(const a of i.states)
    if(frameReady(a)) frames.set(JSON.stringify([s.id,i.id,a.id]),a)
  const states = [...frames.values()]
  const evidence = interactionEvidence(r)
  const clicks = evidence.clicks.filter(t=>t.trigger==='element-click')
  const events = evidence.rows
  const rows = truth.map(c=>{
    const label = c.selector.match(/(?:aria-label="([^"]+)"\]$|:has-text\("([^"]+)"\)$)/)
    const name = label?.[1]??label?.[2]
    const expected = (s,e)=>path(s)===c.from&&(!name||e.name===name)
      &&JSON.stringify(c.loc)===JSON.stringify([e.source?.file,e.source?.line,e.source?.column])
      &&(!e.href||path({url:e.href})===c.actual)
    const mapped = states.some(s=>s.elements?.some(e=>expected(s,e)))
    const source = t=>{
      const a = frames.get(endpoint(t.from))
      return a?.elements?.some(e=>e.id===t.elementId&&expected(a,e))
    }
    const observed = clicks.filter(source)
    const landed = observed.filter(t=>path(frames.get(endpoint(t.to)))===c.actual)
    const matches = landed.filter(t=>{
      const b = frames.get(endpoint(t.to))
      return !c.marker||(c.marker.includes('dialog')?!!b.overlay:c.marker.includes('닫기')?b.elements?.some(e=>e.name==='옷장 검색 닫기'):false)
    })
    const reasons = [...new Set(events.filter(source).map(reason))].sort()
    // 한 선언이 여러 상태에 나타나는 경우 서로 다른 상태의 사유를 특정 사례의 단일 원인으로 단정하지 않는다.
    const missing = matches.length ? null : !states.some(s=>path(s)===c.from) ? 'source-not-ready'
      : !mapped ? 'element-not-mapped' : landed.length ? 'marker-unverified'
      : observed.length ? 'destination-unverified' : !reasons.length ? 'no-event'
      : reasons.length>1 ? 'multiple-event-statuses' : reasons[0]
    return {id:c.id,mapped,matched:!!matches.length,proof:matches.map(t=>r.transitions.indexOf(t)),missing,reasons,
      candidateTransitions:observed.length,atExpectedUrl:landed.length}
  })
  const paths = inventory.filter(p=>states.some(s=>new URL(s.url).pathname===p))
  const matched = rows.filter(row=>row.matched).length
  const {stages,wallMs} = r.captureMetrics
  const n = name=>stages[name]?.count??0
  const nonPrefixAttempts = n('click')-n('prefixClicks')
  assert.ok(nonPrefixAttempts>=0)
  const elapsedMs = Date.parse(r.finishedAt)-Date.parse(r.startedAt)
  const metrics = {elapsedMs,wallMs,visitMs:stages.visit.elapsedMs,visitConcurrency:stages.visit.elapsedMs/elapsedMs,
    nonPrefixAttempts,prefixPerAction:nonPrefixAttempts?n('prefixClicks')/nonPrefixAttempts:null,
    replayMs:stages.replay?.elapsedMs??0,readinessMs:stages.readiness?.elapsedMs??0,
    readinessTimeouts:stages.readiness?.timeouts??0,checkpoints:n('checkpoint'),checkpointMs:stages.checkpoint?.elapsedMs??0,
    prefixPerProofClick:clicks.length?n('prefixClicks')/clicks.length:null,
    secondsPerMatched:matched?r.captureMetrics.wallMs/1000/matched:null,
    paths:paths.length,discoveryPct:rate(paths.length,inventory.length),frames:frames.size,
    linked:rows.filter(row=>row.mapped).length,matched,matchPct:rate(matched,truth.length),
    unverified:truth.length-matched,proofClicks:clicks.length,visits:n('visit'),clickAttempts:n('click'),
    failedEvents:events.filter(e=>e.status==='failed').length,blockedEvents:events.filter(e=>e.status==='blocked').length,
    deferredEvents:events.filter(e=>e.status==='deferred').length,
    clickFailures:stages.click?.failures??0,prefixClicks:n('prefixClicks'),prefixPct:rate(n('prefixClicks'),n('click')),
    savedPrefixClicks:['pilot','after','final','balanced','fast','full','control','goal','goal-next','goal-short','goal-ai','timed-short','hybrid'].includes(phase)?n('savedPrefixClicks'):null,liveContinuations:['pilot','after','final','balanced','fast','full','control','goal','goal-next','goal-short','goal-ai','timed-short','hybrid'].includes(phase)?n('liveContinuations'):null,
    staleContinuations:['pilot','after','final','balanced','fast','full','control','goal','goal-next','goal-short','goal-ai','timed-short','hybrid'].includes(phase)?n('staleContinuations'):null,
    duplicatePaths:n('duplicatePaths'),duplicateFrames:n('duplicateFrames')}
  const unregisteredReads = events.filter(e=>e.status==='failed'&&(e.failureStage==='data'||e.cause==='data'))
    .map(e=>e.reason?.match(/^([A-Za-z_]\w*): The GraphQL query or document is not registered\./)?.[1]).filter(Boolean)
  const inputCandidates = events.filter(e=>e.traversal?.action?.inputAction&&['failed','verified','unchanged'].includes(e.status))
  return {file,sha256:sha(file),metrics,paths,rows,missing:count(rows.map(row=>row.missing).filter(Boolean)),
    missingReadMocks:count(unregisteredReads),inputEvents:count(inputCandidates.map(e=>e.status)),
    eventStatus:count(events.map(e=>e.status)),eventReasons:count(events.map(reason)),
    stages,diagnostics:count(r.diagnostics.map(d=>d.code)),completion:r.exploration.completion}
}

export {score,dir,load,original,truth,inventory,phases,sha,count,endpoint,path,frameReady,interactionEvidence}
