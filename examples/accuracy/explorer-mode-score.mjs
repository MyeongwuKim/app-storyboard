// 같은 사례의 반복 성공은 하나로 묶고 고정 정답표로 도착 오류를 입증할 수 있는 경우에만 FP를 부여한다.
import assert from 'node:assert/strict'
import {existsSync,readdirSync,writeFileSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {verifyInput} from './explorer-input.mjs'
import {recordMeasurement} from './explorer-measurement.mjs'
import {dir,load,sha} from './explorer-evidence.mjs'

const history=load(join(dir,'summary.json'))
const root=join(dir,'mode-runs')
const input=verifyInput(statSync(join(dir,'runs/baseline1/conditions.json')).mtimeMs)
const output={input,measurements:[]}
const save=(...args)=>recordMeasurement(output,...args)
for(const tag of ['balanced1','balanced2','balanced3']){
  const historical=history.runs[tag]
  save('balanced',tag,historical.file,1,75,null,historical.engine)
  const checked=output.measurements.at(-1)
  assert.equal(checked.sha256,historical.sha256)
  assert.deepEqual(checked.rows,historical.rows)
  assert.deepEqual(checked.metrics,historical.metrics)
}
const engines=new Map()
if(existsSync(root))for(const tag of readdirSync(root).sort()){
  const base=join(root,tag)
  if(!existsSync(join(base,'segments.json'))) continue
  const metadata=load(join(base,'conditions.json'))
  const {phase,settings,verifiedInput,mocks,truth:truthHash}=metadata
  assert.deepEqual(verifiedInput,input)
  assert.equal(mocks,history.fixed.mocks)
  assert.equal(truthHash,history.fixed.truth)
  assert.deepEqual(settings,{...history.fixed.settings,explorationMode:phase,maxDataActionsPerFrame:6})
  const build=metadata.build??'modes'
  const engine=metadata.engine
  if(engines.has(build)) assert.equal(engines.get(build),engine)
  engines.set(build,engine)
  const ledger=load(join(base,'segments.json'))
  for(const [index,seg] of ledger.segments.entries()){
    const location=join(base,'capture',seg.run)
    const file=join(location,'result.json')
    assert.equal(sha(file),seg.result)
    assert.equal(sha(join(location,'checkpoint.json')),seg.checkpoint)
    assert.equal(seg.resumedFrom,ledger.segments[index-1]?.checkpoint)
    assert.equal(load(file).exploration.mode,phase)
    save(phase,tag,file,index+1,seg.maxNodes,{...seg,stop:index+1===ledger.segments.length?ledger.stop:undefined},engine)
  }
}
output.parallel=[]
for(const fast of output.measurements.filter(m=>m.phase==='fast')){
  for(const full of output.measurements.filter(m=>m.phase==='full')){
    const overlapMs=Math.min(Date.parse(fast.finishedAt),Date.parse(full.finishedAt))-Math.max(Date.parse(fast.startedAt),Date.parse(full.startedAt))
    if(overlapMs<=0) continue
    assert.notEqual(new URL(load(fast.file).startUrl).origin,new URL(load(full.file).startUrl).origin)
    output.parallel.push({fast:fast.tag,full:full.tag,n:full.n,overlapMs})
  }
}
const lines=['# Closet 빠른 탐색과 전체 탐색','',
  '회원 경로 17개, JSX 선언 25개, 검증된 동작 53개를 고정했다. 루트 진입, 모바일 390×844, 로컬 모의 조회 및 테스트 계정으로 실행했다. 구간당 한도는 220초다.',
  '기준선 3회는 각각 독립 실행이다. 전체 탐색의 재개 구간은 앞선 증거를 이어받는다. 시간과 작업량은 구간 누계로, 발견·연결·일치 수는 각 구간 종료 시 저장된 결과로 계산한다.',
  '1~3번은 중간 빌드의 첫 구간만 참고한다. full1은 첫 구간 직후, full2와 full3는 각각 54개와 51개 프레임을 복원한 후 다음 구간을 중단하고 그 구간은 집계에서 제외했다. 최종 비교 대상은 fast4·full4이다.',
  '최초 75노드, 화면당 상태 24개, 상태 깊이 2, 데이터 깊이 3, 안정화 480ms, 준비 대기 최대 7초다. 프레임당 데이터 동작 6개는 기준선에서는 한도였고 모드를 지정한 실행에서는 우선순위를 나누는 단위다.',
  'Vite 포트, 임시 세션 키, 캐시, 저장 폴더를 분리했다. 머신 부하는 공유하므로 단독 실행한 기준선과 단순 속도 비교에는 한계가 있다. 아래 동시 실행 시간은 저장된 결과의 시작·종료 시각 기준이다.',
  ...output.parallel.map(item=>'- '+item.fast+' / '+item.full+' '+item.n+'구간 동시 실행 '+(item.overlapMs/1000).toFixed(2)+'초'),
  '', '|실행|구간|누적 초|경로 /17|준비 상태|연결된 선언 /25|연결된 사례 /53|클릭 증거|TP|FP|FN|정밀도 %|재현율 %|F1 %|미판정 클릭|잔여 작업|중단 사유|',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|']
for(const {tag,n,totals,metrics:m,sourceDeclarations,evaluation:e,ledger} of output.measurements){
  lines.push('|'+[tag,n,(totals.elapsedMs/1000).toFixed(2),m.paths,m.frames,sourceDeclarations,m.linked,m.proofClicks,e.tp,e.fp,e.fn,
    e.precision?.toFixed(2)??'—',e.recall.toFixed(2),e.f1.toFixed(2),e.unjudgedTransitions,ledger?.pendingActions??'—',ledger?.stopReason??'—'].join('|')+'|')
}
lines.push('','## 판정 기준','',
  '기존 정답표의 출발 URL, JSX 좌표, 식별 가능한 이름, 도착 URL, 준비 상태, 모달·검색 표시 기준을 유지했다. 사례별 일치는 한 번만 TP로 인정한다. 성공 증거가 없는 53건 내 모든 사례는 FN으로 계산한다.',
  '오탐은 준비된 두 상태 사이에서 출발 주소와 JSX, 이름 또는 링크 목적지로 한 사례를 식별할 수 있고 도착 URL이 틀린 경우만 센다. 사전 조작이나 출발 오버레이가 있는 경우 제외한다. 같은 사례와 오도착 주소의 반복은 하나로 묶는다. 오도착만 있고 정답이 없으면 FP와 FN을 모두 센다.',
  '선택 표시가 저장되지 않았거나 관계가 모호한 클릭은 미판정이다. 기존 정답표는 일부 대화상자의 구체적인 제목과 사전 조작 상태까지 구별하지 못한다. 표본 밖 예측이나 미판정 클릭을 오탐 없이 적중한 것으로 보고하지 않는다. 정밀도와 F1은 이 제한된 판정에 한정된다.',
  '', '## 사례와 전체 이벤트 구분','')
for(const m of output.measurements){
  const reference=output.measurements[0].rows
  const changes=m.rows.filter((r,i)=>r.matched!==reference[i].matched).map(r=>(r.matched?'+':'−')+r.id)
  lines.push('### '+m.tag+' 구간 '+m.n,'','- 기준선 1회와의 차이 '+(changes.join(', ')||'없음'),
    '- 실행 중단 사유 '+(m.ledger?.stopReason??'기존 결과')+', 수집 완료 상태 '+m.completion,
    '- 이번 구간 '+(m.metrics.elapsedMs/1000).toFixed(2)+'초, 전체 경과 '+(m.metrics.wallMs/1000).toFixed(2)+'초, 노드 한도 '+(m.ledger?.maxNodes??75),
    '- 재개 근거 '+(m.ledger?.resumedFrom?'이전 체크포인트 해시 '+m.ledger.resumedFrom.slice(0,12)+' 및 기존 캡처 시각 일치':'초기 실행'),
    '- 미발견 경로 '+m.missedPaths.join(', '),'- 미일치 사례 '+JSON.stringify(m.missing),'- 전체 이벤트 '+JSON.stringify(m.eventReasons),
    '- 미등록 모의 조회 '+JSON.stringify(m.missingReadMocks),'- 누적 작업 수 '+m.totals.clickAttempts+', 앞단계 재클릭 '+m.totals.prefixClicks,
    '- 실행 폴더 '+m.file.split('/').at(-2)+', 엔진 '+m.engine.slice(0,12),'')
}
lines.push('## 재실행','',
  '동일한 로컬 앱 사본과 원본 빌드 스냅샷이 필요하다. 실행별 새 이름을 사용한다. full은 같은 서버와 임시 키를 유지하고 직전 구간의 checkpoint.json을 --resume으로 전달한다. 노드 한도 75개를 소진한 경우에만 재개할 때 75개씩 늘린다.',
  '대기 0건, 실행 가능한 작업 소진, 두 구간 연속 대기·노드·전환 정체, 대기량이 초기의 3배이면서 1000건 이상이면 종료한다. 6번째부터는 직전 구간 대비 대기가 감소할 때 연장하며 최대 10구간이다.',
  '', '```sh','node examples/accuracy/explorer-measure.mjs fast repeat-fast',
  'node examples/accuracy/explorer-measure.mjs full repeat-full','node examples/accuracy/explorer-mode-score.mjs','```')
writeFileSync(join(dir,'modes.json'),JSON.stringify(output,null,2))
writeFileSync(join(dir,'modes.md'),lines.join('\n')+'\n')
console.log(lines.filter(l=>l.startsWith('|')).join('\n'))
