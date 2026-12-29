// 기본 실행은 계측 없이 미배정 클릭을 재현한다. 명시적인 PoC 모드는 별도 표본을 사용한다.
// 어느 쪽도 원래 정답표나 저장된 전환을 바꾸지 않는다.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {getOperationAST,parse,stripIgnoredCharacters} from 'graphql'
import {chromium} from 'playwright'
import {dir,load,path,endpoint,interactionEvidence,sha,count} from './explorer-evidence.mjs'
import {verifyInput} from './explorer-input.mjs'
import {applyClock,timezoneId} from './explorer-clock.mjs'

const [tag,attempt,mode,sample]=process.argv.slice(2)
const probe=mode && await import('./runtime-probe.mjs')
if(mode)assert.ok(['external','source','runtime'].includes(mode))
const started=Date.now()
assert.ok(/^[a-z0-9-]+$/.test(attempt))
const timed=tag.startsWith('pair-hybrid-')
const summary=load(join(dir,timed?'hybrid.json':tag==='ai-once'?'goal-ai.json':tag.startsWith('pair-three-')?'goal-short.json':tag.startsWith('pair-two-')?'goal-next.json':tag.startsWith('pair-')?'goal.json':'modes.json')).measurements.find(m=>m.tag===tag)
assert.ok(summary&&sha(summary.file)===summary.sha256)
const run=load(summary.file)
const output=join(dir,'independent',attempt)
mkdirSync(join(dir,'independent'),{recursive:true})
mkdirSync(output)
const input=join(dir,'../react-general/input')
const source=verifyInput()
const web=join(input,'apps/web')
const req=createRequire(join(web,'package.json'))
const {createServer}=await import(req.resolve('vite'))
const aliases=Object.entries(req('../../packages/types/package.json').exports)
  .map(([key,value])=>['@closet/types'+key.slice(1),join(input,'packages/types',value.default)])
const server=await createServer({root:web,resolve:{alias:{...Object.fromEntries(aliases),pretendard:join(input,'node_modules-test/node_modules/pretendard')}},
  configFile:false,envDir:false,envPrefix:'STORYBOARD_ONLY_',cacheDir:join(output,'vite/node_modules/.vite'),logLevel:'error',
  define:{'import.meta.env.VITE_API_URL':'""'},server:{host:'127.0.0.1',port:0,watch:null,hmr:false},
  plugins:[...(mode?probe.probePlugins(mode,input):[]),(await import(req.resolve('@vitejs/plugin-react'))).default(),(await import(req.resolve('@tailwindcss/vite'))).default(),
    {name:'no-writes',configureServer(s){s.middlewares.use((r,res,next)=>['GET','HEAD'].includes(r.method)&&!r.url.startsWith('/graphql')?next():res.writeHead(403).end())}}]})
const token=readFileSync('../closet/tests/support/fixture.ts','utf8').match(/'closet-test-access-token', '([^']+)'/)[1]
const reads=join(dir,'../closet-1228/reads.json')
assert.equal(sha(reads),load(join(dir,'summary.json')).fixed.mocks)
const mocks=load(reads)
const {states,rows,clicks}=interactionEvidence(run)
const assigned=new Set(summary.rows.flatMap(r=>r.proof).concat(summary.evaluation.wrong.map(r=>r.index)))
const unassigned=clicks.filter(t=>t.trigger==='element-click'&&!assigned.has(run.transitions.indexOf(t)))
assert.equal(unassigned.length,summary.evaluation.unjudgedTransitions)
// PoC 표본은 기존 실행의 고유 목표 미연결 클릭 전체다. 별도 채점표는 표본 선택에 사용하지 않는다.
if(mode)assert.ok(run.goalGraph?.observations)
const linked=new Set(run.goalGraph?.observations.map(o=>o.event))
const tasks=mode?clicks.filter(t=>t.trigger==='element-click' && rows.some(r=>r.status==='verified' &&
  endpoint(r.from)===endpoint(t.from)&&r.elementId===t.elementId&&!linked.has(r.id))):unassigned
const mask='input[type="password"],input[type="email"],input[autocomplete="username"],a[href^="mailto:"],a[href^="tel:"],[data-storyboard-private]'
const digest=value=>createHash('sha256').update(value).digest('hex')
const frameHash=s=>digest(readFileSync(join(dirname(summary.file),s.capture.file)))
const failures=new Set(['setup','state','target','input','blocked','network','ambiguous','render','timeout'])
const fail=message=>{throw Error(message)}
const sorted=a=>[...a].sort()
const subtract=(a,b)=>a.filter(x=>!b.includes(x))
const names=s=>sorted(new Set(s.elements.filter(e=>e.bounds&&e.name).map(e=>e.name)))
const normalized=url=>{const u=new URL(url);u.searchParams.sort();return u.pathname+u.search+u.hash}
let browser,origin

/** 허용된 동일 출처 GET과 정확히 일치하는 조회 모의 응답만 사용한다. */
async function sandbox() {
  const context=await browser.newContext({viewport:{width:390,height:844},serviceWorkers:'block',acceptDownloads:false,...(timed?{timezoneId}:{}),
    storageState:{cookies:[],origins:[{origin,localStorage:[{name:'closet-test-access-token',value:token}]}]}})
  if(timed)await applyClock(context)
  const rejected=[]
  await context.routeWebSocket('**/*',s=>s.close())
  await context.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url())
    if(url.origin!==origin)return route.abort()
    if(req.method()==='GET'&&url.pathname!=='/graphql')return route.continue()
    if(req.method()==='POST'&&url.pathname==='/graphql'){
      try{
        const body=req.postDataJSON(),op=getOperationAST(parse(body.query),body.operationName)
        const match=op?.operation==='query'&&mocks.find(m=>m.operationName===op.name?.value&&
          stripIgnoredCharacters(m.document)===stripIgnoredCharacters(body.query)&&isDeepStrictEqual(m.variables,body.variables??{}))
        if(match)return route.fulfill({json:match.json})
      }catch{}
    }
    rejected.push('network')
    return route.abort()
  })
  if(mode)await context.addInitScript(probe.installProbe,{mode,attribute:probe.attribute,mask})
  const page=await context.newPage()
  if(mode)await page.clock.setFixedTime(new Date(run.startedAt))
  page.setDefaultTimeout(3500)
  page.on('pageerror',()=>rejected.push('render'))
  return {page,context,rejected}
}

/** 접근 가능한 이름과 링크로 식별한다. 여러 후보가 남아 있으면 위치 좌표로 억지 클릭하지 않는다. */
async function click(page,element){
  if(!element?.name||element.name==='Redacted element')fail('target')
  if(/탈퇴|제거|삭제|저장|로그아웃|결제|주문|전송|upload|purchase|delete/i.test(element.name))fail('blocked')
  const candidates=page.locator('button:visible,a[href]:visible,[role=radio]:visible,[role=tab]:visible,[role=button]:visible')
  const selected=await candidates.evaluateAll((elements,{name,href})=>elements.flatMap((el,i)=>{
    const text=(el.getAttribute('aria-label')||el.getAttribute('title')||el.querySelector('svg title')?.textContent||el.textContent||'').trim().replace(/\s+/g,' ')
    if(text!==name||el.closest('[inert],[aria-hidden=true],form')||el.matches(':disabled,[aria-disabled=true]')) return []
    if(el instanceof HTMLAnchorElement&&(el.origin!==location.origin||el.hasAttribute('download')||el.target&&el.target!=='_self'||el.pathname+el.search!==href))return []
    return [i]
  }),{name:element.name,href:element.href?path({url:element.href}):null})
  if(selected.length!==1)fail(selected.length?'ambiguous':'target')
  await candidates.nth(selected[0]).click({timeout:1800})
}
async function settle(page,ms=550){
  await page.waitForTimeout(ms)
  await page.evaluate(()=>document.fonts.ready.then(()=>true))
}
async function observed(page){
  const dom=await page.evaluate(()=>{
    const controls=[...document.querySelectorAll('button,a[href],[role=radio],[role=tab],[role=button],input,select')].filter(e=>{
      const b=e.getBoundingClientRect()
      return b.width&&b.height&&!e.closest('[inert],[aria-hidden=true]')&&getComputedStyle(e).visibility!=='hidden'
    })
    const labels=controls.map(el=>(el.getAttribute('aria-label')||el.getAttribute('title')||el.querySelector('svg title')?.textContent||el.textContent||'').trim().replace(/\s+/g,' '))
    const values=controls.map(el=>['aria-checked','aria-selected','aria-pressed','aria-expanded','disabled'].map(k=>el.getAttribute(k)))
    return {labels,values,text:document.body.innerText}
  })
  const image=await page.screenshot({type:'png',mask:[page.locator(mask)],maskColor:'#d8d8e2'})
  return {url:normalized(page.url()),labels:dom.labels,pixels:digest(image),semantics:digest(JSON.stringify(dom)),text:dom.text}
}

async function check(t){
  const index=run.transitions.indexOf(t)
  const a=states.get(endpoint(t.from)),b=states.get(endpoint(t.to))
  const work=rows.find(r=>endpoint(r.from)===endpoint(t.from)&&r.elementId===t.elementId)?.traversal
  const row={index,depth:work?.actions.length,kind:path(a)!==path(b)?'navigation':a.overlay!==b.overlay?'overlay':'same-url'}
  if(!work)return {...row,status:'unverified',reason:'setup'}
  const {page,context,rejected}=await sandbox()
  try{
    await page.goto(origin+'/',{waitUntil:'load',timeout:13000})
    await settle(page,950)
    for(const action of work.actions){
      if(action.inputAction)fail('input')
      const match=[...states.values()].filter(s=>s.fingerprint?.includes(action.before)&&normalized(s.url)===normalized(action.beforeUrl))
      if(match.length!==1||normalized(page.url())!==normalized(action.beforeUrl))fail('setup')
      await click(page,match[0].elements.find(e=>e.id===action.id))
      await settle(page)
    }
    if(work.action.inputAction)fail('input')
    if(rejected.length)fail(rejected[0])
    const before=await observed(page)
    if(normalized(a.url)!==before.url)fail('state')
    row.sourceExact=before.pixels===frameHash(a)
    const target=a.elements.find(e=>e.id===t.elementId)
    const requests=new Set()
    let reads=0,errors=0
    if(mode){
      page.on('request',r=>{if(['fetch','xhr'].includes(r.resourceType()))requests.add(r)})
      page.on('requestfinished',r=>{if(requests.delete(r))reads++})
      page.on('requestfailed',r=>{if(requests.delete(r))errors++})
      await page.evaluate(()=>globalThis.__sbStudy.arm())
    }
    await click(page,target)
    await settle(page,850)
    const after=await observed(page)
    if(rejected.length)fail(rejected[0])
    if(mode){
      const ev=await page.evaluate(()=>globalThis.__sbStudy.read())
      const candidates=run.goalGraph.goals.filter(g=>g.source.file===target.source?.file &&
        g.source.line===target.source.line && g.source.column===target.source.column)
      const matches=ev.site && candidates.filter(g=>g.components.some(c=>c.file===ev.site[0]&&c.line===ev.site[1]))
      const count=v=>Number.isSafeInteger(v)&&v>=0&&v<=20000?v:undefined
      row.probe={trusted:!!ev.trusted,jsx:!!ev.token && ev.token===work.action.token,
        entries:count(ev.entries),owner:!!ev.owner,uniqueOwner:ev.uniqueOwner===true,peers:count(ev.peers),owners:count(ev.owners),
        callbackSite:!!ev.site,callee:probe.validCallee(ev.callee),retained:ev.retained===true,candidates:candidates.length,matchingSite:matches?.length,
        reads,errors,pending:requests.size}
    }
    row.destinationExact=after.pixels===frameHash(b)
    row.changed=before.url!==after.url||before.semantics!==after.semantics
    const removed=subtract(names(a),names(b)),added=subtract(names(b),names(a))
    const matches=removed.every(x=>before.labels.includes(x)&&!after.labels.includes(x))&&added.every(x=>!before.labels.includes(x)&&after.labels.includes(x))
    row.controlChanges=added.length+removed.length
    row.deltaMatched=matches&&row.controlChanges>0
    row.headings=Boolean(a.heading&&b.heading&&before.text.includes(a.heading)&&after.text.includes(b.heading))
    row.samePath=after.url===normalized(b.url)
    if(!row.sourceExact)return {...row,status:'unverified',reason:'source-pixels'}
    if(!row.samePath){
      await settle(page,700)
      return {...row,status:normalized(page.url())===after.url?'incorrect':'unverified',reason:'different-url'}
    }
    if(row.changed&&row.destinationExact)return {...row,status:'verified',reason:'pixels-and-dom'}
    if(row.changed&&row.deltaMatched&&row.headings)return {...row,status:'verified',reason:'visible-control-delta'}
    return {...row,status:'unverified',reason:row.changed?'destination-pixels':'no-semantic-change'}
  }catch(e){
    return {...row,status:'unverified',reason:rejected[0]??(failures.has(e.message)?e.message:e.name==='TimeoutError'?'timeout':'render')}
  }finally{await context.close()}
}
const results=[]
try{
  await server.listen()
  origin=new URL(server.resolvedUrls.local[0]).origin
  assert.equal(new URL(origin).hostname,'127.0.0.1')
  browser=await chromium.launch()
  if(mode&&sample==='studio'){
    const {studioSample}=await import('./runtime-studio-sample.mjs')
    await studioSample({sandbox,origin,output,attribute:probe.attribute,mode})
  }else{
    const queue=[...tasks]
    await Promise.all(Array.from({length:timed?2:3},async()=>{
      while(queue.length) results.push(await check(queue.shift()))
    }))
    assert.equal(results.length,tasks.length)
    const report={tag,...(mode?{mode,elapsedMs:Date.now()-started}:{}),source,manifest:summary.sha256,chromium:browser.version(),attempted:results.length,
      status:count(results.map(r=>r.status)),reasons:count(results.map(r=>r.reason)),rows:results.sort((a,b)=>a.index-b.index)}
    writeFileSync(join(output,'report.json'),JSON.stringify(report,null,2))
    console.log(report.status,report.reasons)
  }
} finally {await browser?.close();await server.close()}
