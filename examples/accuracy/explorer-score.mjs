// 기존 Closet 53건의 일치 기준을 고정하고, 전체 탐색의 시간·중복·중단 사유를 별도로 기록한다.
import {verifyInput} from './explorer-input.mjs'
import assert from 'node:assert/strict'
import {existsSync,readdirSync,statSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {score,dir,load,original,phases,sha} from './explorer-evidence.mjs'

const runs = {}
for(const tag of ['release1','release2','release3']) {
  const source = original[tag]
  const result = score(source.file)
  assert.deepEqual(result.paths,source.paths)
  assert.deepEqual(result.rows.map(({id,mapped,matched,proof})=>({id,mapped,matched,proof})),source.rows)
  runs[tag] = {...result,phase:'historical'}
}
let fixed
const engines = new Map()
const input = verifyInput(statSync(join(dir,'runs/baseline1/conditions.json')).mtimeMs)
for(const tag of readdirSync(join(dir,'runs')).sort((a,b)=>{
  const order = x=>phases.indexOf(x.replace(/\d+$/,'').replace(/^baseline$/,'before'))
  return order(a)-order(b)||a.localeCompare(b)
})) {
  const base = join(dir,'runs',tag)
  if(!existsSync(join(base,'conditions.json'))) continue
  const {phase,engine,tag:recorded,source:includingDependencies,verifiedInput,...conditions} = load(join(base,'conditions.json'))
  if(['final','balanced'].includes(phase)||verifiedInput) assert.deepEqual(verifiedInput,input)
  conditions.source = input.source
  assert.equal(recorded,tag)
  assert.equal(conditions.truth,sha(join(dir,'before/closet-truth.json')))
  fixed ??= conditions
  assert.deepEqual(conditions,fixed)
  if(engines.has(phase)) assert.equal(engine,engines.get(phase))
  engines.set(phase,engine)
  const capture = join(base,'capture')
  const files = readdirSync(capture).map(p=>join(capture,p,'result.json')).filter(existsSync)
  if(process.argv.includes('--completed')&&!files.length) { console.warn('진행 중인 회차 제외',tag);continue }
  assert.equal(files.length,1,tag)
  runs[tag] = {...score(files[0],phase),phase,engine,includingDependencies}
}
assert.equal(new Set(Object.values(runs).map(run=>run.sha256)).size,Object.keys(runs).length)
const stats = {}
for(const [phase,items] of Object.entries(Object.groupBy(Object.values(runs),run=>run.phase))) {
  stats[phase] = {}
  for(const key of Object.keys(items[0].metrics)){
    const values = items.map(run=>run.metrics[key]).filter(Number.isFinite)
    if(!values.length) continue
    const mean = values.reduce((a,b)=>a+b)/values.length
    stats[phase][key] = {n:values.length,mean,min:Math.min(...values),max:Math.max(...values),
      sd:Math.sqrt(values.reduce((sum,v)=>sum+(v-mean)**2,0)/values.length)}
  }
}
writeFileSync(join(dir,'summary.json'),JSON.stringify({fixed,stats,runs},null,2))
console.table(Object.fromEntries(Object.entries(runs).map(([tag,r])=>[tag,r.metrics])))

// 반복 측정은 각각 보여준다. 과거 세 회차는 신규 기준선에 합산하지 않는다.
const lines = [
  '# Closet 자동 탐색 비교', '',
  '회원 경로 17개와 JSX 선언 25개에서 고정한 동작 53건을 사용했다. 각 회차는 새 캐시와 빈 결과 폴더에서 시작한다. 과거 release 세 회차는 참고용이다. before는 신규 기준선, pilot과 after 및 final은 중간 측정, balanced는 동시성을 조정한 측정이다.', '',
  '## 실행 조건','',
  'Closet 39e518f의 회원용 테스트 계정과 로컬 GraphQL 모의 응답을 사용했다. 모바일 Chromium 390×844에서 루트 한 곳에 진입했다. 별도 경로와 클릭 순서는 제공하지 않았다. AI 호출과 운영 요청은 사용하지 않았다.',
  '시간 한도 220초, 노드 75개, 화면별 상태 24개, 상태 깊이 2, 데이터 깊이 3, 프레임당 데이터 동작 6개, 준비 대기 최대 7초와 안정화 480ms를 고정했다. 각 엔진의 기본 탐색 순서와 병렬도는 그대로 사용했다.',
  '새 실행은 Node '+fixed.node+'에서 진행했다. source '+fixed.source.slice(0,12)+', mocks '+fixed.mocks.slice(0,12)+', truth '+fixed.truth.slice(0,12)+' 해시가 모두 일치했다. 중간 및 최종 실행은 체크포인트용 임시 세션을 분리하고 재개 없이 시작했다.',
  '기존 conditions.json의 source는 연결된 node_modules까지 포함해 after2부터 달라졌다. 고정 앱 파일은 Git 39e518f의 apps/web 및 packages/types 전체 525개와 바이트 단위로 대조하고 신규 기준선 이후 변경된 파일이 없음을 ctime으로 확인했다. final과 balanced는 실행 전에도 커밋과 대조했다. Vite는 고정된 타입 경로를 사용했다. 의존성을 포함한 원래 해시는 summary.json의 includingDependencies에 보존했다.',
  '', '|회차|구분|엔진 dist 해시|저장 폴더|','|---|---|---|---|',
  ...Object.entries(runs).map(([tag,r])=>'|'+[tag,r.phase,r.engine?.slice(0,12)??'과거 참조',r.file.split('/').at(-2)].join('|')+'|'),
  '', '## 결과','',
  '|회차|탐색 초|전체 초|경로 /17|%|프레임|연결 /53|저장 클릭|일치 /53|%|미검증|',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
]
const add = values=>lines.push('|'+values.join('|')+'|')
for(const [tag,{metrics:m}] of Object.entries(runs))
  add([tag,(m.elapsedMs/1000).toFixed(2),(m.wallMs/1000).toFixed(2),m.paths,m.discoveryPct.toFixed(2),
    m.frames,m.linked,m.proofClicks,m.matched,m.matchPct.toFixed(2),m.unverified])
lines.push('', '### 그룹별 평균', '',
  '|구분|반복|탐색 초|경로 %|일치 %|최저 %|표준편차 %p|앞단계 재클릭|전체 작업 대비 %|작업당 앞단계|저장 클릭당 앞단계|평균 동시 방문|',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
for(const [phase,s] of Object.entries(stats)){
  add([phase,s.elapsedMs.n,(s.elapsedMs.mean/1000).toFixed(2),s.discoveryPct.mean.toFixed(2),s.matchPct.mean.toFixed(2),
    s.matchPct.min.toFixed(2),s.matchPct.n>1?s.matchPct.sd.toFixed(2):'—',s.prefixClicks.mean.toFixed(2),
    s.prefixPct?.mean.toFixed(2),s.prefixPerAction?.mean.toFixed(3),s.prefixPerProofClick?.mean.toFixed(3),s.visitConcurrency.mean.toFixed(2)])
}
lines.push('', '비율은 회차별 계산 후 산술평균을 구했다. 표준편차는 모집단 기준이며 한 번만 실행한 그룹은 표시하지 않았다.')
lines.push('','탐색 초는 결과의 시작·종료 시각 차이다. 전체 초는 엔진의 wallMs다. 저장 클릭은 준비된 두 화면 사이의 클릭 증거 수다. 일치율은 고정된 53건 중 일치한 비율이다. 표본 밖 오탐 여부나 전체 정확도를 뜻하지 않는다.',
  '', '|회차|방문|작업 시도|작업 실패|앞단계 재클릭|생략|연속 탐색|연속 재사용 실패|중복 경로|중복 프레임|재생 초|준비 대기 초|누적 방문 초|평균 동시 방문|',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
for(const [tag,{metrics:m,phase}] of Object.entries(runs))
  add([tag,m.visits,m.clickAttempts,m.clickFailures,m.prefixClicks,...(['pilot','after','final','balanced'].includes(phase)?
    [m.savedPrefixClicks,m.liveContinuations,m.staleContinuations]:['—','—','—']),m.duplicatePaths,m.duplicateFrames,
    (m.replayMs/1000).toFixed(2),(m.readinessMs/1000).toFixed(2),(m.visitMs/1000).toFixed(2),m.visitConcurrency.toFixed(2)])
lines.push('', '작업 시도에는 입력도 포함될 수 있다. prefixClicks는 출발 상태 복원 중 실행한 앞단계 클릭 시도다. duplicatePaths는 시작 URL, 조회 조건, 전체 액션열이 동일한 방문이다. 새 계측이 없는 이전 값은 —로 표시한다. 재생과 준비 대기는 누적 시간으로, 서로 겹치거나 병렬 실행 시 전체 시간을 넘을 수 있다. 평균 동시 방문은 visit 누적 시간 ÷ 탐색 시간이다. 대기 중인 탭 수는 포함하지 않는다.', '',
  '|회차|앞단계 재클릭|전체 작업 대비 %|앞단계 제외 작업|작업당 앞단계|저장 클릭당 앞단계|준비 시간 초과|체크포인트 초|',
  '|---|---:|---:|---:|---:|---:|---:|---:|')
for(const [tag,{metrics:m}] of Object.entries(runs))
  add([tag,m.prefixClicks,m.prefixPct?.toFixed(2),m.nonPrefixAttempts,m.prefixPerAction?.toFixed(3),
    m.prefixPerProofClick?.toFixed(3),m.readinessTimeouts,(m.checkpointMs/1000).toFixed(2)])
lines.push('', '전체 작업 대비 비율은 prefixClicks ÷ click이다. 작업당 앞단계는 prefixClicks ÷ (click − prefixClicks)로, 성공하거나 화면이 바뀐 클릭으로만 제한하지 않았다. 저장 클릭당 앞단계는 준비된 서로 다른 두 상태 사이에 남은 클릭 증거 수를 분모로 삼았다.',
  '입력이나 파일 선택이 있으면 click에 포함되며 해당 단계는 prefixClicks에서 빠질 수 있다. 생략한 앞단계 수는 재사용한 경로 길이에서 계산한 추정치로, 실제로 복원에 성공했을 클릭 수를 보장하지 않는다.', '',
  '## 미검증 사유', '', '한 선언에 여러 이벤트 상태가 연결되면 사유를 하나로 추정하지 않는다. 전체 이벤트의 실패·차단·보류 건수는 동작 표본과 분모가 다르다.', '')
for(const [tag,r] of Object.entries(runs)){
  const before = runs.baseline1.rows
  const gained = r.rows.filter((row,i)=>row.matched&&!before[i].matched).map(row=>row.id)
  const lost = r.rows.filter((row,i)=>!row.matched&&before[i].matched).map(row=>row.id)
  lines.push('### '+tag,'','- 53건 중 미검증 집계 '+JSON.stringify(r.missing),
    '- 신규 기준선 대비 추가 일치 '+(gained.join(', ')||'없음')+', 누락 '+(lost.join(', ')||'없음'),
    '- 전체 이벤트 상태 '+JSON.stringify(r.eventStatus),'- 전체 이벤트 세부 사유 '+JSON.stringify(r.eventReasons),
    '- 실패 사유에서 식별된 미등록 모의 조회 '+JSON.stringify(r.missingReadMocks),
    '- 입력 동작 중 검증·실패·무변경으로 기록된 이벤트 '+JSON.stringify(r.inputEvents),'')
}
lines.push('## 측정 한계','',
  '정답 동작은 별도 브라우저로 확인했다. JSX 좌표는 과거 계측에서 얻은 뒤 고정 소스의 태그와 위치를 확인했다. 공통 선언이 여러 상태에 나타나는 경우 고정 기준은 일치하는 한 전환을 인정한다. 추가 진입 단계와 구체적 대화상자 제목까지 모두 구별하지 못한다. 반대로 선택 표시를 입증하지 못한 사례는 URL이 맞아도 일치로 세지 않는다.',
  '신규 기준선은 1회이며 과거 3회와 중간 실행은 각각 분리한다. 실행별 머신 부하와 시간 제한 때문에 차이는 달라질 수 있다. 시간 한도를 모두 사용한 경우 처리량이 증가해도 전체 탐색 시간을 단축했다고 볼 수 없다.',
  '', '## 재실행','', '저장소 루트에서 기존 스냅샷과 로컬 테스트 입력으로 아래 명령을 사용한다. 기존 폴더를 보호하기 위해 새 회차 이름을 지정한다.', '',
  '```sh', 'node examples/accuracy/explorer-measure.mjs before repeat-before',
  'node examples/accuracy/explorer-measure.mjs balanced repeat-balanced',
  'node examples/accuracy/explorer-score.mjs', '```',
  '', '회차별 원본, 사례별 증거 인덱스, 환경 해시, 그룹별 평균·최솟값·최댓값·모집단 표준편차는 [summary.json](summary.json)에 기록했다.')
writeFileSync(join(dir,'report.md'),lines.join('\n')+'\n')
