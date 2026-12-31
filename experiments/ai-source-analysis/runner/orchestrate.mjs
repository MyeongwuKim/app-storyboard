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
  const journeys=raw.journeys.map(({goal,transitionRefs})=>{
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
