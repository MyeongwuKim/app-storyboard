import {test} from 'node:test'
import assert from 'node:assert/strict'
import {score, compare} from '../packages/cli/dist/benchmark-score.js'

test('a wrong destination misses the required outcome and adds a false one; unrelated branches remain outside the sample',()=>{
  const r=score([['home','open','profile'],['home','open','profile'],['home','open','wrong'],['menu','tab','other']],
    {expected:[['home','open','profile'],['home','open','popup']],scope:[['home','open']]})
  assert.deepEqual([r.tp,r.fp,r.fn,r.outside],[1,2,1,1])
  assert.equal(r.f1,0.4)
  assert.equal(score([], {expected:[]}).precision,null)
  assert.throws(()=>score([],{expected:[['x']],scope:[['y']]}))
})

test('a better pixel result cannot hide a lost action or a missing measurement',()=>{
  const before={key:'same',losses:{pixel:0.1, action:0, geometry:0}}
  const after={key:'same',losses:{pixel:0.05, action:1}}
  assert.equal(compare(before,after).status,'regression')
  assert.equal(compare(before,{...after,key:'other'}).status,'incomparable')
  assert.equal(compare(before,after).changes[2].status,'unverified')
})

test('a desktop fallback is not positive evidence for a mobile app',async()=>{
  const {facts}=await import('../packages/cli/dist/benchmark-score.js')
  const result=facts({project:{width:1440,height:900},screens:[],states:[],components:[],elements:[],transitions:[],actions:[],routes:[]})
  assert.deepEqual(result.rows.viewport,[['1440','900']])
  assert.deepEqual(result.rows.device,[])
})
