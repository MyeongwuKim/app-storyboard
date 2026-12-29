// 한 Vite 서버와 임시 서명 키를 유지하며 각 구간을 별도 CLI 프로세스로 실행한다.
import {existsSync,readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {load,sha} from './explorer-evidence.mjs'

export async function measureMode({phase,output,capture,settings,token}) {
  const root=join(output,'capture')
  const ledger={phase,segments:[]}
  const save=()=>writeFileSync(join(output,'segments.json'),JSON.stringify(ledger,null,2))
  let maxNodes=settings.maxNodes
  let stale=0
  for(let n=1;n<=(phase==='fast'?1:10);n++){
    const last=ledger.segments.at(-1)
    if(last?.usedNodes>=maxNodes) maxNodes+=75
    const prior=last&&join(root,last.run,'checkpoint.json')
    if(prior) assert.equal(sha(prior),last.checkpoint)
    await capture(prior?['--resume',prior]:[],maxNodes)
    const files=readdirSync(root).filter(name=>!ledger.segments.some(item=>item.run===name)&&existsSync(join(root,name,'result.json')))
    assert.equal(files.length,1)
    const run=files[0],dir=join(root,run)
    const file=join(dir,'result.json'),checkpoint=join(dir,'checkpoint.json')
    for(const path of [file,checkpoint]) assert.ok(!readFileSync(path,'utf8').includes(token),'Unexpected test token')
    const result=load(file), {mode,pendingActions,stopReason,usedNodes}=result.exploration
    assert.equal(mode,phase)
    assert.equal(result.limits.maxNodes,maxNodes)
    assert.equal(result.limits.maxDurationMs,220000)
    assert.ok(Number.isInteger(pendingActions))
    const frames=result.screens.flatMap(s=>s.instances.flatMap(i=>i.states.map(a=>a.capture.capturedAt)))
    if(last) {
      const priorResult=load(join(root,last.run,'result.json'))
      const reused=priorResult.screens.flatMap(s=>s.instances.flatMap(i=>i.states.map(a=>a.capture.capturedAt)))
      assert.ok(reused.length&&reused.every(t=>t&&frames.includes(t)),'Checkpoint frames missing')
    }
    ledger.segments.push({run,maxNodes,usedNodes,pendingActions,stopReason,transitions:result.transitions.length,
      result:sha(file),checkpoint:sha(checkpoint),resumedFrom:last?.checkpoint})
    save()
    if(phase==='fast'||!pendingActions||['exhausted','limits'].includes(stopReason)){
      ledger.stop=stopReason
      break
    }
    if(existsSync(join(output,'stop-after-segment'))) {ledger.stop='operator-stop';break}
    if(!last) continue
    const progress=last.pendingActions>pendingActions||last.usedNodes<usedNodes||last.transitions<result.transitions.length
    stale=progress?0:stale+1
    if(stale>=2){ledger.stop='no-progress';break}
    if(pendingActions>=Math.max(1000,3*ledger.segments[0].pendingActions)){ledger.stop='queue-growth';break}
    if(n>=6&&last.pendingActions<=pendingActions){ledger.stop='queue-not-shrinking';break}
  }
  ledger.stop??='ten-segment-cap'
  save()
}
