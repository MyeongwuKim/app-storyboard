import test from 'node:test'
import assert from 'node:assert/strict'
import { reviewContinuity } from './quality.mjs'

function fixture() {
  return {
    routes:[{id:'r',path:'/form'}],screens:[{id:'p',routeRef:'r',states:['start','second','hidden'],defaultStateRef:'start'}],
    states:['start','second','hidden'].map(id=>({id,rootRef:'key',screenRef:'p'})),
    components:[],layouts:[],samples:[],
    elements:[{id:'key',tag:'button',text:'Select',actionRefs:['pick']}],
    actions:[{id:'pick',elementRef:'key'}],
    transitions:[{id:'next',from:'start',to:'second',actionRef:'pick',status:'source'}]
  }
}

test('a valid first step cannot hide an unmodelled follow-up on the same control',()=>{
  const b=fixture()
  const audit=reviewContinuity(b,{journeys:[{transitionRefs:['next']}]})
  assert.ok(audit.examples.includes('no-outcome second/pick'))
  assert.ok(audit.examples.includes('unreachable hidden'))
  assert.ok(!audit.examples.includes('unreachable second'))
  b.transitions.push({...b.transitions[0],id:'hold',from:'second'})
  assert.ok(!reviewContinuity(b).examples.includes('no-outcome second/pick'))
})

test('conflicting outcomes and disabled journey steps are reported without merging guarded alternatives',()=>{
  const b=fixture()
  b.transitions.push({...b.transitions[0],id:'other',to:'hidden'})
  assert.equal(reviewContinuity(b).counts.conflict,1)
  b.transitions[1].condition='allowed'
  assert.ok(!reviewContinuity(b).counts.conflict)
  b.elements[0].disabled=true
  const audit=reviewContinuity(b,{journeys:[{transitionRefs:['next']}]})
  assert.ok(audit.examples.includes('blocked-step next'))
  assert.ok(audit.examples.includes('unreachable second'))
})

test('a journey cannot change device between steps, even when each edge alone is viable',()=>{
  const b=fixture()
  b.project={devices:{supported:['mobile','desktop']}}
  b.states[0].availableOn=['mobile']
  b.states[2].availableOn=['desktop']
  b.transitions.push({...b.transitions[0],id:'last',from:'second',to:'hidden'})
  const review=reviewContinuity(b,{journeys:[{transitionRefs:['next','last']}]})
  assert.ok(review.examples.includes('blocked-step last'))
  assert.ok(review.examples.includes('unreachable hidden'))
})

test('query parameter order does not turn duplicates into conflicting outcomes',()=>{
  const b=fixture()
  b.transitions[0].query={a:'a',b:'b'}
  b.transitions.push({...b.transitions[0],id:'same',query:{b:'b',a:'a'}})
  assert.equal(reviewContinuity(b).counts.duplicate,1)
})
