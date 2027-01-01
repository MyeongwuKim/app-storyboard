import fs from 'node:fs'
import path from 'node:path'
import {json} from './files.mjs'

// 서비스 의미는 모델의 해석이다. 실제 저장된 화면과 연속된 전환을 가리키는 경로만 노출한다.
export function serviceMap(work,board) {
  const file=path.join(work,'map.json')
  if(!fs.existsSync(file))return
  const raw=json(file)
  const text=s=>typeof s==='string' && s.trim() && s.length<=300
  if(!text(raw.purpose)||!Array.isArray(raw.groups)||!Array.isArray(raw.journeys))throw Error('Invalid service map')
  const screens=new Set(board.screens.map(s=>s.id))
  const transitions=new Map(board.transitions.map(t=>[t.id,t]))
  const groups=raw.groups.map(({name,screenRefs})=>{
    if(!text(name)||!Array.isArray(screenRefs)||!screenRefs.length||!screenRefs.every(id=>screens.has(id)))
      throw Error('Invalid service group screen')
    return {name,screenRefs:[...new Set(screenRefs)]}
  })
  // 여정 제목을 name으로만 받은 경우에도 같은 전환과 연속성 검사를 적용한다.
  const journeys=raw.journeys.map(({name,goal=name,transitionRefs})=>{
    if(name!==undefined && name!==goal)throw Error('Invalid journey title')
    if(!text(goal)||!Array.isArray(transitionRefs)||!transitionRefs.length)throw Error('Invalid journey')
    let last
    for(const id of transitionRefs){
      const t=transitions.get(id)
      if(!t||t.status==='unknown'||(!t.to&&!t.destinationRouteRef)||
        (last && (!last.to||![t.from].flat().includes(last.to))))
        throw Error('Unlinked journey step')
      last=t
    }
    return {goal,transitionRefs}
  })
  return {purpose:raw.purpose,groups,journeys}
}

import {write,writeArtifact} from './files.mjs'
import {prepareUnit} from './check.mjs'

// 제공자가 직접 덮어쓰는 대신 이 인터페이스를 사용하면 검사에 실패해도 이전 파일을 유지한다.
export function saveUnit(work,unit) {
  prepareUnit(unit)
  const name=unit.id+'.json', dir=path.join(work,'units'), previous=path.join(work,'previous')
  if(!fs.lstatSync(dir).isDirectory())throw Error('Invalid unit folder')
  const file=path.join(dir,name)
  if(fs.existsSync(file)){
    const stat=fs.lstatSync(file)
    if(!stat.isFile()||stat.nlink!==1)throw Error('Invalid unit file')
    const raw=fs.readFileSync(file,'utf8')
    let valid=false
    try{
      const old=JSON.parse(raw)
      prepareUnit(old)
      valid=old.id===unit.id
    }catch{ /* 손상본으로 정상 사본을 대체하지 않는다. */ }
    if(valid){
      if(!fs.existsSync(previous))fs.mkdirSync(previous,{mode:0o700})
      if(!fs.lstatSync(previous).isDirectory())throw Error('Invalid backup folder')
      writeArtifact(path.join(previous,name),raw)
    }
  }
  write(file,unit)
}

// 작성 중 덮어쓰기를 대비해 변경된 단위만 작업 공간 밖에 원자적으로 보관한다.
// 유효한 JSON이어도 이 사본을 자동으로 조립하지 않는다.
export function snapshotUnits(work,normalize) {
  const dir=path.join(work,'units'), backup=work+'.snapshots', versions=new Map()
  let created=false
  return ()=>{
    for(const name of fs.readdirSync(dir)){
      if(!/^[a-z][a-z0-9_-]*\.json$/.test(name))continue
      const file=path.join(dir,name)
      const stat=fs.lstatSync(file)
      if(!stat.isFile()||stat.nlink!==1)continue
      const version=[stat.ino,stat.size,stat.ctimeMs].join(':')
      if(versions.get(name)===version)continue
      const raw=fs.readFileSync(file,'utf8')
      try{
        const unit=JSON.parse(normalize(raw))
        prepareUnit(unit)
        if(unit.id+'.json'!==name)continue
      }catch{continue}
      if(!created){fs.mkdirSync(backup,{mode:0o700});created=true}
      writeArtifact(path.join(backup,name),raw)
      versions.set(name,version)
    }
  }
}

// 실행자가 관리하는 지문은 모델의 출력 폴더 밖에 둔다. 작업 중인 파일은 기존 보드에 합치지 않는다.
export function resumePlan(store,work,index,contract,normalize,target,compatible=[]) {
  const pointer=path.join(store,'pending.json')
  const prior=fs.existsSync(pointer)?json(pointer):null
  const result={continued:[],repair:[],pending:[],interrupted:false}
  const source=prior && /^author-[\w-]+$/.test(prior.folder)?path.join(store,prior.folder):null
  if(source && (prior.contract===contract || compatible.includes(prior.contract)) && prior.base===path.basename(work) &&
      fs.existsSync(path.join(source,'session.json')) &&
      fs.readFileSync(path.join(work,'session.json')).equals(fs.readFileSync(path.join(source,'session.json')))){
    result.interrupted=true
    const log=path.join(source,'reads.ndjson')
    const lines=new Map(), saved=[]
    for(const raw of fs.existsSync(log)?fs.readFileSync(log,'utf8').split('\n'):[]){
      if(!raw)continue
      let row
      try{row=JSON.parse(raw)}catch{continue}
      if(!Array.isArray(row.visited))continue
      row.visited=row.visited.filter(v=>v?.hash && index.files[v.file]?.hash===v.hash && Array.isArray(v.lines))
      for(const v of row.visited){
        if(!lines.has(v.file))lines.set(v.file,new Set())
        for(const n of v.lines)lines.get(v.file).add(n)
      }
      saved.push(JSON.stringify(row))
    }
    const valid=new Map(), routes=new Set(), shown=new Set()
    const units=path.join(source,'units'), repair=path.join(source,'repair')
    const fragments=path.join(source,'fragments')
    const submitted=new Set(fs.readdirSync(units))
    const names=new Set([...submitted,...(fs.existsSync(repair)?fs.readdirSync(repair):[]),...(fs.existsSync(fragments)?fs.readdirSync(fragments):[])])
    let sameIndex
    for(const name of names){
      if(!name.endsWith('.json'))continue
      // 재중단해도 격리한 파일은 다시 검사한다. 분석자가 제출한 새 단위만 격리를 해제한다.
      const dir=submitted.has(name)?units:fs.existsSync(path.join(repair,name))?repair:fragments
      let draftRaw
      try{
        function evidence(unit){
          const files=new Set([...unit.files,...(unit.sources||[]).map(s=>s.file)])
          if(!files.size)throw Error('no source')
          for(const f of files){
            const entry=index.files[f]
            if(!entry || JSON.stringify(entry)!==JSON.stringify(prior.files[f]))throw Error('changed dependency')
            for(const child of entry.imports)files.add(child)
          }
          for(const s of unit.sources||[]){
            const read=lines.get(s.file)
            for(let n=s.line;n<=(s.end??s.line);n++)if(!read?.has(n))throw Error('missing citation '+s.file+':'+n)
          }
        }
        function load(folder){
          const raw=normalize(fs.readFileSync(path.join(folder,name),'utf8')), unit=JSON.parse(raw)
          prepareUnit(unit)
          if(name!==unit.id+'.json')throw Error('unit name')
          return {unit,raw}
        }
        let parsed,held=dir!==units
        try{parsed=load(dir)}catch(e){
          if(held)throw e
          const backups=[source+'.snapshots',path.join(source,'previous'),repair]
            .map(folder=>({folder,stat:fs.lstatSync(path.join(folder,name),{throwIfNoEntry:false})}))
            .filter(x=>x.stat?.isFile() && x.stat.nlink===1)
            .sort((a,b)=>b.stat.mtimeMs-a.stat.mtimeMs)
          let reason=e
          for(const {folder} of backups){
            try{
              const candidate=load(folder)
              evidence(candidate.unit)
              parsed=candidate
              break
            }catch(error){if(reason===e)reason=error}
          }
          if(!parsed)throw reason
          held=true
        }
        const {unit,raw}=parsed
        draftRaw=raw
        evidence(unit)
        valid.set(unit.id,{unit,raw,held})
      }catch(e){
        const location=/^data(\/[A-Za-z0-9_/-]+) must /.exec(e.message)
        const reason=/^(missing citation |changed dependency|no source)/.test(e.message)
          ? e.message : location ? 'invalid unit '+location[1] : 'invalid unit'
        // 불완전한 텍스트는 AI가 식별자와 인용을 찾을 때만 사용한다. 조립 입력과 분리한다.
        const unchanged=/^[a-z][a-z0-9_-]*\.json$/.test(name) && (sameIndex??=JSON.stringify(index.files)===JSON.stringify(prior.files))
        const fragment=e instanceof SyntaxError && unchanged
        // 현재 소스와 일치해도 인용이 부족한 단위는 재검증용으로만 격리한다.
        const draft=unchanged && draftRaw!==undefined && (reason==='no source'||reason.startsWith('missing citation '))
        if(draft && target){
          const folder=path.join(target,'repair')
          fs.mkdirSync(folder,{recursive:true,mode:0o700})
          writeArtifact(path.join(folder,name),draftRaw)
        }
        if(fragment && target){
          const folder=path.join(target,'fragments')
          fs.mkdirSync(folder,{recursive:true,mode:0o700})
          writeArtifact(path.join(folder,name),fs.readFileSync(path.join(dir,name)))
        }
        result.repair.push({name,reason,...(draft?{draft:true}:{}),...(fragment?{fragment:true}:{})})
      }
    }
    // 다른 단위가 선언한 인용도 재사용 조건이다. 누락되거나 모호한 출처는 재검토한다.
    const owners=new Map()
    for(const [id,{unit}] of valid)for(const ref of unit.sources||[])
      owners.set(ref.id,owners.has(ref.id)?null:id)
    for(const {unit} of valid.values()){
      const deps=new Set(unit.dependsOn)
      for(const rows of Object.values(unit))if(Array.isArray(rows))
        for(const row of rows)for(const ref of row?.sourceRefs||[])deps.add(owners.get(ref))
      unit.dependsOn=[...deps]
    }
    let changed
    do{
      changed=false
      for(const [id,{unit,held}] of valid)if(held||unit.dependsOn.some(d=>!valid.has(d))){
        // 자신의 원본·인용 검사를 통과했어도 참조 대상이 빠진 초안은 자동 조립에 넣지 않는다.
        if(target){
          const folder=path.join(target,'repair')
          fs.mkdirSync(folder,{recursive:true,mode:0o700})
          writeArtifact(path.join(folder,id+'.json'),valid.get(id).raw)
        }
        valid.delete(id)
        changed=true
        result.repair.push({name:id+'.json',reason:unit.dependsOn.some(d=>!valid.has(d))?'dependency needs review':'draft needs review',draft:true})
      }
    }while(changed)
    for(const [id,{unit,raw}] of valid){
      result.continued.push(id)
      for(const r of unit.routes||[])if(!r.redirect)routes.add(r.id)
      for(const s of unit.screens||[])shown.add(s.routeRef)
      if(target)writeArtifact(path.join(target,'units',id+'.json'),raw)
    }
    result.pending=[...routes].filter(r=>!shown.has(r))
    if(target){
      if(saved.length)writeArtifact(path.join(target,'reads.ndjson'),saved.join('\n')+'\n')
      const map=path.join(source,'map.json')
      if(fs.existsSync(map))fs.copyFileSync(map,path.join(target,'map.json'))
    }
  }
  if(target)write(pointer,{base:path.basename(work),folder:path.basename(target),contract,files:index.files})
  return result
}
