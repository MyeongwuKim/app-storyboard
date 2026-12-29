// 같은 클릭 표본인지 확인한 뒤 UI 재현과 계측 증거를 별도로 집계한다.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join,resolve,relative,isAbsolute} from 'node:path'
import {createHash} from 'node:crypto'
import ts from 'typescript'
import {matchPath} from 'react-router'
import {verifyInput} from './explorer-input.mjs'
const [prefix]=process.argv.slice(2)
assert.match(prefix,/^[a-z0-9-]+$/)
const reports=['external','source','runtime'].map(mode=>{
  const path=join('.app-storyboard/accuracy/explorer/independent',prefix+'-'+mode,'report.json')
  const report=JSON.parse(readFileSync(path,'utf8'))
  assert.equal(report.mode,mode)
  return report
})
const [first,,runtime]=reports
assert.ok(first.rows.length>0)
const ids=first.rows.map(r=>r.index)
assert.equal(ids.length,new Set(ids).size)
const counts=(rows,predicate)=>rows.filter(predicate).length
const outcomes=reports.map(report=>{
  assert.equal(report.manifest,first.manifest)
  assert.deepEqual(report.rows.map(r=>r.index),ids)
  const rows=report.rows
  const matched=rows.filter(r=>r.status==='verified')
  const entry=r=>r.probe?.trusted && r.probe.jsx && r.probe.entries===1
  return {mode:report.mode,elapsedMs:report.elapsedMs,total:rows.length,results:report.status,
    trusted:counts(rows,r=>r.probe?.trusted),jsx:counts(rows,r=>r.probe?.jsx),
    inlineEntry:counts(rows,entry),entryAndUI:counts(matched,entry),
    callee:counts(rows,r=>entry(r)&&r.probe.callee),owner:counts(rows,r=>r.probe?.owner),
    repeated:counts(rows,r=>r.probe?.peers>1),reads:counts(rows,r=>r.probe?.reads>0),
    pending:counts(rows,r=>r.probe?.pending>0),errors:counts(rows,r=>r.probe?.errors>0),
    byKind:Object.fromEntries(['navigation','same-url','overlay'].map(kind=>[kind,
      [counts(matched,r=>r.kind===kind),counts(rows,r=>r.kind===kind)]]))}
})
const observed=runtime.rows.filter(r=>r.probe?.callee && r.probe.jsx && r.probe.entries===1)
const shared=counts(ids,(_,i)=>reports.every(report=>report.rows[i].status==='verified'))
// 기존 캡처에 보존된 렌더 조상과 원본 JSX 호출부를 대조한다. 후보가 하나여도 실행 증거로 승격하지 않는다.
const base=resolve('.app-storyboard/accuracy')
const input=join(base,'react-general/input')
verifyInput()
const summary=JSON.parse(readFileSync(join(base,'explorer/goal-short.json')))
const capture=summary.measurements.find(x=>x.sha256===first.manifest)
const data=readFileSync(capture.file)
assert.equal(createHash('sha256').update(data).digest('hex'),first.manifest)
const run=JSON.parse(data)
const tags=new Map()
function tag(point){
  if(!tags.has(point.file)){
    const file=resolve(input,point.file)
    const path=relative(input,file)
    assert.ok(!isAbsolute(path)&&path.startsWith('apps/web/src/'))
    const ast=ts.createSourceFile(file,readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true)
    const entries=new Map()
    function visit(n){
      if(ts.isJsxOpeningElement(n)||ts.isJsxSelfClosingElement(n)){
        const p=ast.getLineAndCharacterOfPosition(n.getStart())
        entries.set([p.line+1,p.character+1].join(),n.tagName.getText())
      }
      ts.forEachChild(n,visit)
    }
    visit(ast)
    tags.set(point.file,entries)
  }
  return tags.get(point.file).get([point.line,point.column].join())
}
const attribution=runtime.rows.map(row=>{
  const t=run.transitions[row.index]
  const s=run.screens.find(x=>x.id===t.from.screenId).instances.find(x=>x.id===t.from.instanceId).states.find(x=>x.id===t.from.stateId)
  const el=s.elements.find(x=>x.id===t.elementId)
  const nodes=s.renderedComponents?.nodes??[]
  const names=[]
  let owner=nodes.find(x=>x.controls.includes(el.id))
  while(owner && names.length<nodes.length){
    names.unshift(owner.name)
    owner=nodes[owner.parent]
  }
  const goals=run.goalGraph.goals.filter(g=>g.source.file===el.source.file&&g.source.line===el.source.line&&g.source.column===el.source.column)
  const aligned=goals.filter(g=>{
    if(!g.components.length)return false
    let i=-1
    return g.components.every(c=>(i=names.indexOf(tag(c),i+1))>=0)
  })
  const callee=row.probe?.callee
  const consistent=callee&&aligned.filter(g=>g.calls.some(c=>c.kind==='function'&&c.source.file===callee[0]&&c.source.line===callee[1]))
  // 경로 정보가 없는 후보는 부정하지 않는다. 근거가 모두 있는 후보만 별도 집계한다.
  const routed=consistent?.filter(g=>g.routes?.some(route=>matchPath(route,new URL(s.url).pathname)))
  return {index:row.index,original:goals.length,aligned:aligned.length,consistent:consistent?.length,
    routed:routed?.length,unknownRoute:consistent?.filter(g=>!g.routes?.length).length,
    candidate:routed?.length===1?routed[0].id:undefined}
})
console.log(JSON.stringify({outcomes,shared,attribution,observed:observed.map(r=>({index:r.index,kind:r.kind,status:r.status,
  callee:r.probe.callee,peers:r.probe.peers,owners:r.probe.owners,unique:r.probe.uniqueOwner,
  retained:r.probe.retained,candidates:r.probe.candidates}))},null,2))
