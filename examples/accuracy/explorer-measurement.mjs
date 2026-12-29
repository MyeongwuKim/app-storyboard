// 같은 사례의 반복 성공은 하나로 묶고 고정 정답표로 도착 오류를 입증할 수 있는 경우에만 FP를 부여한다.
import assert from 'node:assert/strict'
import {score,load,truth,inventory,interactionEvidence,path,endpoint} from './explorer-evidence.mjs'

const pct=(a,b)=>b?100*a/b:null
export function recordMeasurement(output,phase,tag,file,n,maxNodes,ledger,engine){
  const result=score(file,phase,maxNodes)
  const run=load(file)
  const {states,clicks}=interactionEvidence(run)
  const actual=clicks.filter(t=>t.trigger==='element-click')
  const covered=new Set(result.rows.flatMap(row=>row.proof))
  assert.equal(covered.size,result.rows.reduce((sum,row)=>sum+row.proof.length,0),'Ambiguous click proof')
  const wrong=new Map()
  for(const t of actual){
    const a=states.get(endpoint(t.from)),b=states.get(endpoint(t.to))
    const el=a.elements?.find(e=>e.id===t.elementId)
    if(!el?.source||a.overlay) continue
    const loc=JSON.stringify([el.source.file,el.source.line,el.source.column])
    // 준비 단계 또는 공통 선언의 구체적 대상이 모호하면 미판정으로 남긴다.
    const candidates=truth.filter(c=>{
      if(c.setup||path(a)!==c.from||JSON.stringify(c.loc)!==loc) return false
      const label=c.selector.match(/(?:aria-label="([^"]+)"\]$|:has-text\("([^"]+)"\)$)/)
      if(label) return el.name===(label[1]??label[2])
      const href=c.selector.match(/\[href(\^?)="([^"]+)"\]$/)
      if(!href||!el.href) return false
      const value=path({url:el.href})
      return href[1]?value.startsWith(href[2]):value===href[2]
    })
    if(candidates.length!==1) continue
    const c=candidates[0]
    if(path(b)!==c.actual){
      const key=JSON.stringify([c.id,path(b)])
      wrong.set(key,{id:c.id,index:run.transitions.indexOf(t)})
      covered.add(run.transitions.indexOf(t))
    }
  }
  const tp=result.metrics.matched,fp=wrong.size,fn=truth.length-tp
  assert.ok(covered.size<=actual.length)
  const evaluation={tp,fp,fn,precision:pct(tp,tp+fp),recall:pct(tp,truth.length),f1:pct(2*tp,2*tp+fp+fn),
    wrong:[...wrong.values()],unjudgedTransitions:actual.length-covered.size}
  const previous=output.measurements.filter(m=>m.tag===tag&&m.phase===phase)
  const totals={elapsedMs:result.metrics.elapsedMs,wallMs:result.metrics.wallMs,
    visits:result.metrics.visits,clickAttempts:result.metrics.clickAttempts,prefixClicks:result.metrics.prefixClicks}
  for(const key of Object.keys(totals)) for(const item of previous) totals[key]+=item.metrics[key]
  const sourceDeclarations=new Set(result.rows.flatMap((r,i)=>r.mapped?[JSON.stringify(truth[i].loc)]:[])).size
  const missedPaths=inventory.filter(p=>!result.paths.includes(p))
  const {startedAt,finishedAt}=run
  output.measurements.push({phase,tag,n,engine,startedAt,finishedAt,totals,sourceDeclarations,evaluation,ledger,missedPaths,...result})
}
