// 53건의 사전 고정 표본으로 비교한다. 미배정 전환의 별도 재현 결과는 합산하지 않는다.
import assert from 'node:assert/strict'
import {join,resolve,sep} from 'node:path'
import {existsSync,readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {dir,load,sha,count,endpoint,path,truth} from './explorer-evidence.mjs'
import {recordMeasurement} from './explorer-measurement.mjs'
import {verifyInput} from './explorer-input.mjs'
import {fixedTime,timezoneId} from './explorer-clock.mjs'
import ts from 'typescript'

const [group='one']=process.argv.slice(2)
const timed=group==='hybrid'
assert.ok(['one','two','three','ai','hybrid'].includes(group))
const target=timed?'hybrid':group==='three'?'goal-short':group==='ai'?'goal-ai':group==='two'?'goal-next':'goal'
const previous=load(join(dir,'modes.json')).measurements.find(m=>m.tag==='fast4')
const test={measurements:[]}
recordMeasurement(test,'fast','fast4',previous.file,1,75,previous.ledger,previous.engine)
assert.deepEqual(test.measurements[0].rows,previous.rows)
assert.deepEqual(test.measurements[0].evaluation,previous.evaluation)
const fixed=load(join(dir,'summary.json')).fixed
const output={measurements:[],truth:sha(join(dir,'before/closet-truth.json'))}
assert.equal(output.truth,fixed.truth)
for(const phase of [timed?'timed-short':'control',target]) {
  const tag=phase==='control'?'pair-one-control':phase==='goal-ai'?'ai-once':'pair-'+group+'-'+phase
  const root=join(dir,'goal-runs',tag)
  const meta=load(join(root,'conditions.json'))
  assert.equal(phase,meta.phase)
  if(phase==='control')assert.equal(previous.engine,meta.engine)
  if(timed){
    if(phase==='timed-short')assert.equal(meta.engine,load(join(dir,'goal-short.json')).measurements[1].engine)
    assert.equal(meta.fixedTime,fixedTime)
    assert.equal(meta.timezoneId,timezoneId)
    assert.equal(meta.runtime,phase==='hybrid')
  }
  assert.equal(fixed.mocks,meta.mocks)
  assert.equal(meta.node,fixed.node)
  assert.equal(meta.verifiedInput.source,fixed.source)
  assert.deepEqual(verifyInput(undefined,join(root,'input')),meta.verifiedInput)
  assert.deepEqual(meta.settings,{...fixed.settings,explorationMode:'fast',maxDataActionsPerFrame:6,...(phase!=='control'?{goalDirected:true}:{}),
    ...(timed?{detectE2E:false}:{}),...(phase==='hybrid'?{hybrid:true}:{})})
  const capture=join(root,'capture')
  const [run,...remaining]=readdirSync(capture)
  assert.equal(remaining.length,0)
  const file=join(capture,run,'result.json')
  const {exploration,goalGraph,transitions,screens}=load(file)
  assert.equal(exploration.mode,'fast')
  assert.equal(Boolean(goalGraph),phase!=='control')
  const {pendingActions,stopReason}=exploration
  recordMeasurement(output,phase,tag,file,1,75,{pendingActions,stopReason},meta.engine)
  const result=output.measurements.at(-1)
  if(timed){
    const contexts=readFileSync(join(root,'browser-clock.log'),'utf8').trim().split('\n').length
    // 스크롤 PNG 병합 시 Playwright가 빈 페이지 전용 컨텍스트를 추가 생성한다.
    const stitched=screens.flatMap(s=>s.instances.flatMap(i=>i.states)).filter(s=>s.fullCapture?.scrollRegions).length
    assert.equal(contexts,result.stages.context.count+stitched)
    result.clock={contexts,appContexts:result.stages.context.count,stitched,timezoneId,fixedTime}
    result.runtime=meta.runtime
    result.settings=meta.settings
    const runtime=exploration.events.filter(e=>e.runtime)
    const entered=runtime.filter(e=>e.runtime.entered)
    assert.ok(!runtime.some(e=>e.runtime.hinted))
    if(meta.runtime)assert.deepEqual(goalGraph.hints,{files:0,actions:0,recorded:0})
    else assert.equal(runtime.length,0)
    result.runtimeEvidence={hints:goalGraph.hints,events:runtime.length,
      owners:runtime.filter(e=>Number.isInteger(e.runtime.owner)).length,
      entered:entered.length,enteredStatus:count(entered.map(e=>e.status)),
      callees:entered.filter(e=>e.runtime.callee).length,
      inferred:runtime.filter(e=>e.runtime.inferredGoal).length,
      enteredInferred:entered.filter(e=>e.runtime.inferredGoal).length}
  }
  const states=new Map()
  for(const s of screens)for(const i of s.instances)for(const a of i.states)states.set(JSON.stringify([s.id,i.id,a.id]),a)
  if(timed){
    const goals=new Map(goalGraph.goals.map(g=>[g.id,g]))
    const files=new Map()
    const ownerErrors=[],calleeErrors=[],inferenceErrors=[]
    const calls=new Set()
    for(const e of exploration.events){
      const rt=e.runtime
      if(!rt)continue
      const frame=states.get(endpoint(e.from))
      const el=frame?.elements.find(el=>el.id===e.elementId)
      if(rt.owner!==undefined&&!frame?.renderedComponents?.nodes[rt.owner]?.controls.includes(e.elementId))ownerErrors.push(e.id)
      if(rt.callee){
        const {file,line,column}=rt.callee
        const location=resolve(root,'input',file)
        assert.ok(location.startsWith(resolve(root,'input')+sep))
        if(!files.has(file)){
          const tree=ts.createSourceFile(file,readFileSync(location,'utf8'),ts.ScriptTarget.Latest,true)
          const declarations=new Set()
          function visit(n){
            if(ts.isFunctionDeclaration(n)){
              const pos=tree.getLineAndCharacterOfPosition(n.getStart(tree))
              declarations.add([pos.line+1,pos.character+1].join(':'))
            }
            ts.forEachChild(n,visit)
          }
          visit(tree)
          files.set(file,declarations)
        }
        if(!rt.entered||!files.get(file).has([line,column].join(':')))calleeErrors.push(e.id)
        calls.add([file,line,column].join(':'))
      }
      if(rt.inferredGoal){
        const inferred=goals.get(rt.inferredGoal)
        if(rt.candidates!==1||!inferred||!el?.source||
          ['file','line','column'].some(k=>el.source[k]!==inferred.source[k]))inferenceErrors.push(e.id)
      }
    }
    Object.assign(result.runtimeEvidence,{uniqueCallees:calls.size,ownerErrors,calleeErrors,inferenceErrors})
    const matched=result.rows.filter(r=>r.matched).map(row=>row.proof.map(index=>{
      const t=transitions[index]
      return exploration.events.find(e=>endpoint(e.from)===endpoint(t.from)&&e.elementId===t.elementId)?.runtime
    }))
    result.runtimeEvidence.matchedCases={
      total:matched.length,owner:matched.filter(list=>list.some(rt=>Number.isInteger(rt?.owner))).length,
      entered:matched.filter(list=>list.some(rt=>rt?.entered)).length,
      callee:matched.filter(list=>list.some(rt=>rt?.callee)).length,
      inferredGoal:matched.filter(list=>list.some(rt=>rt?.inferredGoal)).length}
  }
  result.returnPaths=truth.filter(c=>c.from.startsWith('/settings/')&&c.actual==='/settings').map(c=>{
    const row=result.rows.find(item=>item.id===c.id)
    const routes=row.proof.map(index=>{
      const transition=transitions[index]
      assert.equal(transition.trigger,'element-click')
      const from=endpoint(transition.from)
      const e=exploration.events.find(item=>endpoint(item.from)===from&&item.elementId===transition.elementId)
      assert.equal(e.status,'verified')
      assert.equal(path(states.get(from)),c.from)
      assert.equal(path(states.get(endpoint(transition.to))),c.actual)
      return {index,depth:e.traversal?.dataDepth,steps:e.traversal?.actions.map(a=>a.expectedUrl?path({url:a.expectedUrl}):'state')}
    })
    return {id:c.id,routes,missing:row.missing}
  })
  if(goalGraph){
    if(phase==='goal-ai')result.aiMetrics=load(join(root,'ai-metrics.json'))
    else assert.equal(goalGraph.ai,'off')
    result.goalGraph={files:goalGraph.files,goals:goalGraph.goals.length,unexpanded:goalGraph.unexpanded,
      truncated:goalGraph.truncated,ai:goalGraph.ai,suggestions:goalGraph.suggestions.length,effects:count(goalGraph.goals.map(g=>g.effect)),
      observations:count(goalGraph.observations.map(o=>o.outcome)),queries:count(goalGraph.queries.map(q=>q.outcome))}
  }
  const audit=join(dir,'independent',tag,'report.json')
  if(existsSync(audit)){
    const extra=load(audit)
    assert.equal(extra.manifest,result.sha256)
    assert.equal(extra.attempted,result.evaluation.unjudgedTransitions)
    assert.equal(new Set(extra.rows.map(row=>row.index)).size,extra.attempted)
    assert.deepEqual(extra.status,count(extra.rows.map(row=>row.status)))
    result.audit=extra
  }
}
const [a,b]=output.measurements
assert.notEqual(load(a.file).startUrl,load(b.file).startUrl)
output.overlapMs=Math.max(0,Math.min(Date.parse(a.finishedAt),Date.parse(b.finishedAt))-Math.max(Date.parse(a.startedAt),Date.parse(b.startedAt)))
const lines=[timed?'# Closet 목표 지향 탐색과 런타임 계측 비교':'# Closet 목표 지향 탐색 실측','',
  '고정 앱 39e518f에서 서로 다른 소스 사본, Vite 포트, 캐시, 세션과 브라우저를 사용했다. 390×844, 루트 한 곳, 동일 모의 읽기, fast 220초, 75노드, 화면당 상태 24개, 데이터 동작 우선순위 6개, 상태 깊이 2, 데이터 깊이 3이다. 동시 실행은 '+(output.overlapMs/1000).toFixed(2)+'초다.',
  '기존 릴리스와 새 빌드를 각각 한 번 실행했다. 빌드 차이와 부하 편차가 포함된다. 정답표와 별도 재현 결과는 엔진 입력으로 사용하지 않았다.',
  ...(timed?['양쪽 모두 goalDirected를 켜고 E2E 자동 탐지와 AI 호출을 끄고 별도 시나리오나 이전 수집 결과를 제공하지 않았다. 새 빌드만 hybrid와 Vite 플러그인의 runtime을 켰다. 브라우저 날짜는 '+fixedTime+'로 고정했다. JavaScript Date는 진행하지 않으며 브라우저 타이머와 Node의 220초 예산은 실제 시간으로 진행했다. 과거 12월 28일의 자연 시각 실행과 구분한다.']:[]),
  '', '|구분|탐색 초|경로 /17|상태|연결 선언 /25|연결 사례 /53|클릭 증거|TP|FP|FN|정밀도 %|재현율 %|F1 %|미배정|대기|',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|']
for(const r of output.measurements){
  const {metrics:m,evaluation:e}=r
  lines.push('|'+[r.phase,(m.elapsedMs/1000).toFixed(2),m.paths,m.frames,r.sourceDeclarations,m.linked,m.proofClicks,e.tp,e.fp,e.fn,
    e.precision?.toFixed(2),e.recall.toFixed(2),e.f1.toFixed(2),e.unjudgedTransitions,r.ledger.pendingActions].join('|')+'|')
}
lines.push('', '고정 표본의 TP는 기존 출발 주소·JSX·도착 주소·상태 기준과 일치한 사례다. 식별 가능한 단일 출발 요소의 오도착 URL만 FP로 세며 미검증을 포함한 미일치는 FN이다. 표본 외 예측을 포함한 전체 정확도로 해석할 수 없다.',
  '', '## 미배정 클릭 독립 재현','',
  '계측 플러그인이 없는 로컬 Chromium에서 미배정 클릭 전체를 새 테스트 세션으로 재현한다. 기록에서 얻은 것은 준비 동작과 클릭 대상이며 실제 도착은 별도로 관찰한다. 출발 주소와 화면 픽셀이 일치해야 하며 도착 주소, 실제 DOM 변화와 도착 픽셀 일치 또는 표시 컨트롤의 증감과 제목 일치를 확인한다. 반복 확인해도 도착 주소가 다르면 오도착이다. 동적 화면 차이, 위험 동작, 모호한 선택자나 증거 부족은 미판정이다. 이 결과는 53건의 점수와 분리한다.')
for(const r of output.measurements) {
  const audit=r.audit
  lines.push('','### '+r.phase+' · '+r.engine.slice(0,12),'',
    '- 표본 미일치 '+JSON.stringify(r.missing),'- 미발견 경로 '+r.missedPaths.join(', '),
    '- 미배정 재현 '+(audit?JSON.stringify(audit.status):'미실행'),
    '- 재현 사유 '+(audit?JSON.stringify(audit.reasons):'미실행'),
    '- 목표 그래프 '+(r.goalGraph?JSON.stringify(r.goalGraph):'사용 안 함'),
    ...(timed?['- 시각을 고정한 브라우저 컨텍스트 '+r.clock.contexts+'개',
      '- 런타임 이벤트 집계 '+JSON.stringify(r.runtimeEvidence)]:[]),
    ...(r.aiMetrics?['- AI 호출 집계 '+JSON.stringify(r.aiMetrics)]:[]),
    '- 전체 이벤트 '+JSON.stringify(r.eventReasons),
    '- 경로 단축 기록 '+(r.stages.shorterPaths?.count??'집계 없음'),
    '- 설정 상세 화면에서 복귀한 클릭의 전환 번호와 데이터 깊이 '+r.returnPaths.map(item=>item.id+' '+(item.routes.map(route=>'#'+route.index+'('+route.depth+')').join('/')||item.missing)).join(', '),
    '- 진입 준비 클릭 '+r.metrics.prefixClicks+' / '+r.metrics.clickAttempts,
    '- 저장 결과 '+r.file.split('/').slice(-2).join('/'))
}
lines.push('', '대조군 대비 사례별 변화 '+(b.rows.filter((r,i)=>r.matched!==a.rows[i].matched).map(r=>(r.matched?'+':'−')+r.id).join(', ')||'없음'))
if(timed)lines.push('', '런타임의 entered는 핸들러 진입을 기록한 이벤트 수다. inferred는 후보 한 개를 추론한 수이며 별도의 클릭 또는 동작 성공으로 세지 않았다.',
  '', '기존 결과 재채점은 저장소 루트에서 `node examples/accuracy/explorer-goal-score.mjs hybrid`로 실행한다.')
if(group==='three'){
  const earlier=load(join(dir,'goal-next.json')).measurements.at(-1)
  const recovered=b.rows.filter((r,i)=>r.matched&&earlier.rows[i].missing==='blocked/budget/maxDataDepth')
  lines.push('', '## 설정 상세 복귀','',
    '직전 빌드에서 깊이 제한으로 누락된 뒤 이번에 직접 클릭 증거가 생긴 사례는 '+(recovered.map(r=>r.id).join(', ')||'없음')+'이다. 경로 단축 수는 대기 중인 다른 동작도 포함하며 정답 증가 건수와 일치할 필요가 없다.',
    '대조군은 최초 병행 측정 결과를 재사용했다. 이 빌드는 별도로 실행했으므로 시간과 처리량 차이에 머신 부하가 영향을 줄 수 있다.',
    '', '## 재현 명령', '', '기존 스냅샷과 로컬 모의 응답이 필요하다. 새 실행은 비어 있는 태그에만 저장한다. 아래 명령은 기존 결과를 다시 채점하며 AI 호출은 없다.',
    '', '```sh', 'node examples/accuracy/explorer-goal-score.mjs three', '```')
}
writeFileSync(join(dir,target+'.json'),JSON.stringify(output,null,2))
writeFileSync(join(dir,target+'.md'),lines.join('\n')+'\n')
console.log(lines.filter(l=>l.startsWith('|')||l.startsWith('- 미배정')||l.startsWith('대조군')).join('\n'))
