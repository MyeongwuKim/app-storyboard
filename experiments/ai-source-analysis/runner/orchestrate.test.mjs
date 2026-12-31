import {test} from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import {resumePlan,serviceMap} from './orchestrate.mjs'
import {write} from './files.mjs'
function base(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'resume-'))
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}))
  return dir
}
test('a partial unit is not evidence, and a change through an import invalidates only the dependent branch',t=>{
  const dir=base(t)
  const session={root:'demo',model:'test'}
  write(path.join(dir,'session.json'),session)
  const scratch=name=>{
    const d=path.join(dir,'author-'+name)
    fs.mkdirSync(path.join(d,'units'),{recursive:true})
    write(path.join(d,'session.json'),session)
    return d
  }
  const index={files:{a:{hash:'1',imports:['c']},b:{hash:'2',imports:[]},c:{hash:'3',imports:[]}}}
  const plan=(d)=>resumePlan(dir,dir,index,'1',s=>s,d)
  const first=scratch('first')
  plan(first)
  for(const f of ['a','b'])write(path.join(first,'units',f+'.json'),{id:f,files:[f],dependsOn:[],sources:[{id:'src'+f,file:f,line:1}]})
  fs.writeFileSync(path.join(first,'units','broken.json'),'{')
  fs.writeFileSync(path.join(first,'reads.ndjson'),JSON.stringify({op:'read',visited:[{file:'a',hash:'1',lines:[1]},{file:'b',hash:'2',lines:[1]}]})+'\n{')
  assert.deepEqual(plan().continued,['a','b'])
  index.files.c.hash='4'
  const second=scratch('second')
  const result=plan(second)
  assert.equal(result.repair.length,2)
  assert.deepEqual(fs.readdirSync(path.join(second,'units')),['b.json'])
  assert.deepEqual(resumePlan(dir,dir,index,'2',s=>s).continued,[])
})
test('a missing source owner retains cited drafts for repair outside the assembly input',t=>{
  const dir=base(t),index={files:{a:{hash:'1',imports:[]}}}
  write(path.join(dir,'session.json'),{root:'demo'})
  const attempt=name=>{
    const d=path.join(dir,'author-'+name)
    fs.mkdirSync(path.join(d,'units'),{recursive:true})
    write(path.join(d,'session.json'),{root:'demo'})
    return d
  }
  const first=attempt('one'),next=attempt('two')
  resumePlan(dir,dir,index,'1',s=>s,first)
  const unit={id:'inv',files:['a'],dependsOn:[],sources:[{id:'r',file:'a',line:1}],
    components:[{id:'home',name:'Home',sourceRefs:['r','childSource']}]}
  write(path.join(first,'units/inv.json'),unit)
  fs.writeFileSync(path.join(first,'reads.ndjson'),JSON.stringify({op:'read',visited:[{file:'a',hash:'1',lines:[1]}]}))
  const plan=resumePlan(dir,dir,index,'1',s=>s,next)
  assert.deepEqual(plan.continued,[])
  assert.deepEqual(fs.readdirSync(path.join(next,'units')),[])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(next,'repair/inv.json'))),unit)
  fs.writeFileSync(path.join(next,'units/inv.json'),'{')
  const third=attempt('three')
  const retry=resumePlan(dir,dir,index,'1',s=>s,third)
  assert.deepEqual(retry.repair,plan.repair)
  assert.deepEqual(fs.readdirSync(path.join(third,'units')),[])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(third,'repair/inv.json'))),unit)
  index.files.a.hash='changed'
  assert.equal(resumePlan(dir,dir,index,'1',s=>s).repair[0].reason,'changed dependency')
})
test('journeys require contiguous states and reject unconfirmed steps',t=>{
  const dir=base(t)
  const board={screens:[{id:'screen'}],transitions:[{id:'a',from:'one',to:'two'},{id:'b',from:['two'],to:'three'}]}
  const map={purpose:'example',groups:[{name:'one',screenRefs:['screen']}],journeys:[{goal:'end',transitionRefs:['a','b']}]}
  write(path.join(dir,'map.json'),map)
  assert.deepEqual(serviceMap(dir,board),map)
  board.transitions[1].from='one'
  assert.throws(()=>serviceMap(dir,board),/Unlinked/)
  board.transitions[1].from='two'
  board.transitions[1].status='unknown'
  assert.throws(()=>serviceMap(dir,board),/Unlinked/)
})

test('QA needs matching independent read evidence before prediction release',async t=>{
  const {verifySample}=await import('./session.mjs')
  const {hash}=await import('./files.mjs')
  const dir=fs.realpathSync(base(t))
  const file='Form.jsx'
  write(path.join(dir,'session.json'),{root:dir})
  fs.writeFileSync(path.join(dir,file),'Form')
  write(path.join(dir,'truth.json'),{samples:[{file,line:1,expected:'Form appears'}]})
  assert.throws(()=>verifySample(dir,dir))
  fs.writeFileSync(path.join(dir,'reads.ndjson'),JSON.stringify({op:'read',visited:[{file,lines:[1],hash:hash('Form')}]}))
  verifySample(dir,dir)
  assert.throws(()=>verifySample(dir,path.dirname(dir)),/root/)
  fs.writeFileSync(path.join(dir,file),'Changed')
  assert.throws(()=>verifySample(dir,dir))
})

test('overlong repeated style imports preserve first-use order without permitting extra distinct sheets',async()=>{
  const {prepareUnit,checkUnit}=await import('./check.mjs')
  const visual={sheets:Array(10).fill(['main','shared','theme']).flat()}
  const unit={id:'a',files:['a'],dependsOn:[],elements:[{id:'e',tag:'div',sourceRefs:['s'],visual}]}
  assert.throws(()=>checkUnit(unit),/sheets/)
  prepareUnit(unit)
  assert.deepEqual(visual.sheets,['main','shared','theme'])
  visual.sheets=Array.from({length:25},(_,i)=>'style'+i)
  assert.throws(()=>prepareUnit(unit),/sheets/)
})

test('a truncated rewrite recovers only the previous complete draft for explicit review',async t=>{
  const {snapshotUnits}=await import('./orchestrate.mjs')
  const dir=base(t),index={files:{a:{hash:'1',imports:[]}}}
  const first=path.join(dir,'author-one'),next=path.join(dir,'author-two')
  for(const d of [dir,first,next]){
    fs.mkdirSync(path.join(d,'units'),{recursive:true})
    write(path.join(d,'session.json'),{root:'test'})
  }
  resumePlan(dir,dir,index,'1',s=>s,first)
  const file=path.join(first,'units','page.json')
  const unit={id:'page',files:['a'],dependsOn:[],sources:[{id:'e',file:'a',line:1}]}
  write(file,unit)
  fs.writeFileSync(path.join(first,'reads.ndjson'),JSON.stringify({op:'read',visited:[{file:'a',hash:'1',lines:[1]}]}))
  const poll=snapshotUnits(first,s=>s)
  poll()
  fs.writeFileSync(file,'{"id":')
  poll()
  const old=first+'.snapshots/page.json'
  fs.utimesSync(old,1,1)
  fs.mkdirSync(path.join(first,'previous'))
  const latest={...unit,files:['a','a']}
  write(path.join(first,'previous/page.json'),latest)
  fs.unlinkSync(file)
  assert.deepEqual(resumePlan(dir,dir,index,'1',s=>s).repair,[])
  fs.writeFileSync(file,'{"id":')
  const plan=resumePlan(dir,dir,index,'1',s=>s,next)
  assert.deepEqual(plan.continued,[])
  assert.equal(plan.repair[0].draft,true)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(next,'repair/page.json'))),latest)
})

test('an interrupted retry retains an invalid fragment separately and a verified save keeps its predecessor', async t=>{
  const {saveUnit}=await import('./orchestrate.mjs')
  const dir=base(t)
  const dirs=['author-a','author-b','author-c'].map(f=>path.join(dir,f))
  for(const d of [dir,...dirs]){
    fs.mkdirSync(path.join(d,'units'),{recursive:true})
    write(path.join(d,'session.json'),{root:'test'})
  }
  const [a,b,c]=dirs
  const resume=d=>resumePlan(dir,dir,{files:{}},'test',s=>s,d)
  resume(a)
  fs.writeFileSync(path.join(a,'units/u.json'),'{"id":"u",')
  resume(b)
  const edited=resumePlan(dir,dir,{files:{added:{hash:"changed",imports:[]}}},'test',s=>s)
  assert.equal(edited.repair[0].fragment,undefined)
  const plan=resume(c)
  assert.equal(plan.repair[0].fragment,true)
  assert.deepEqual(fs.readdirSync(path.join(c,'units')),[])
  const unit={id:'u',files:['a'],dependsOn:[]}
  saveUnit(c,unit)
  assert.throws(()=>saveUnit(c,{...unit,files:1}))
  assert.throws(()=>saveUnit(c,{...unit,id:'../x'}))
  saveUnit(c,{...unit,files:['b']})
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(c,'previous/u.json'))),unit)
  fs.writeFileSync(path.join(c,'units/u.json'),'{')
  assert.equal(resume().repair[0].reason,'changed dependency')
})
