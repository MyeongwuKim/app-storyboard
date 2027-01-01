import {test} from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import {resumePlan} from '../experiments/ai-source-analysis/runner/orchestrate.mjs'

function temp(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'recover-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}
test('citation failures stay quarantined until explicit repair, without restoring stale drafts',t=>{
  const dir=temp(t)
  fs.writeFileSync(path.join(dir,'session.json'),'{}')
  const index={files:{a:{hash:'old',imports:[]}}}
  function plan(id) {
    const target=path.join(dir,'author-'+id)
    fs.mkdirSync(path.join(target,'units'),{recursive:true})
    fs.writeFileSync(path.join(target,'session.json'),'{}')
    return {target,result:resumePlan(dir,dir,index,'contract',s=>s,target)}
  }
  const {target}=plan('start')
  for(const id of ['missing','empty'])fs.writeFileSync(path.join(target,'units',id+'.json'),JSON.stringify({
    id,dependsOn:[],files:[],sources:id==='missing'?[{id:'ref',file:'a',line:3}]:[]}))
  const next=plan('recover')
  assert.equal(next.result.repair.filter(x=>x.draft).length,2)
  assert.deepEqual(fs.readdirSync(path.join(next.target,'units')),[])
  assert.deepEqual(fs.readdirSync(path.join(next.target,'repair')).sort(),['empty.json','missing.json'])
  index.files.a.hash='new'
  assert.equal(plan('after').result.repair.filter(x=>x.draft).length,0)
})

test('direct Codex distinguishes process exits, signals, turn failures and the local deadline',async t=>{
  const {runCodex}=await import('../packages/cli/dist/direct-codex.js')
  const {withAnalysisProgress,measureAnalysis}=await import('../packages/cli/dist/progress.js')
  const work=temp(t)
  const provider=path.join(work,'provider')
  const prior=process.env.APP_STORYBOARD_CODEX
  process.env.APP_STORYBOARD_CODEX=provider
  t.after(()=>{if(prior===undefined)delete process.env.APP_STORYBOARD_CODEX;else process.env.APP_STORYBOARD_CODEX=prior})
  for(const [code,reason,exitCode,signal] of [
    ['process.exit(2)','exit 2',2,null],
    ['process.kill(process.pid,"SIGTERM")','signal SIGTERM',null,'SIGTERM'],
    ['console.log(JSON.stringify({type:"turn.failed",detail:"secret"}))','turn failed',0,null],
    ['setInterval(()=>{},2000)','deadline',null,'SIGTERM'],
  ]){
    fs.writeFileSync(provider,'#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.once("end",()=>{'+code+'})',{mode:0o700})
    const messages=[]
    const timedOut=reason==='deadline'
    await assert.rejects(withAnalysisProgress({send:e=>messages.push(e)},()=>measureAnalysis(()=>
      runCodex(work,work,'analysis','secret',Date.now()+(timedOut?1200:10000)))),new RegExp(reason))
    const log=fs.readFileSync(path.join(work,'usage.ndjson'),'utf8')
    assert.ok(!log.includes('secret'))
    const last=JSON.parse(log.trim().split('\n').at(-1))
    assert.equal(last.reason,reason)
    assert.equal(last.timedOut,timedOut)
    assert.equal(last.exitCode,exitCode)
    assert.equal(last.signal,signal)
    assert.equal(last.success,false)
    assert.equal(messages.filter(m=>m.values?.analysis).at(-1).values.analysis.stages.source.aiTimeouts,Number(timedOut))
  }
})
