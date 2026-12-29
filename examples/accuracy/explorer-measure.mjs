// Closet의 고정 입력과 220초 설정을 그대로 사용한다. 엔진과 브라우저 캐시, 결과만 회차별로 분리한다.
import {verifyInput} from './explorer-input.mjs'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {cpSync,mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join, resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'

const directory = resolve('.app-storyboard/accuracy/explorer')
const fixed = join(directory, '../react-general/input')
const reads = join(directory, '../closet-1228/reads.json')
const [phase, tag] = process.argv.slice(2)
const mode = ['fast','full'].includes(phase)
const ai=phase==='goal-ai'
const timed=['timed-short','hybrid'].includes(phase)
const runtime=phase==='hybrid'
const comparison=timed||['control','goal','goal-ai','goal-next','goal-short'].includes(phase)
assert.ok((mode||comparison||['before','pilot','after','final','balanced'].includes(phase)) && /^[a-z][a-z0-9-]*$/.test(tag))
const build=mode?(process.argv[4]??'modes-release'):phase==='control'?'modes-release':ai?'goal':phase==='timed-short'?'goal-short':phase
if(mode) assert.ok(['modes','modes-fixed','modes-final','modes-release'].includes(build))
const engine = join(directory, build)
const {storyboard} = await import(join(engine, 'packages/vite-plugin/dist/index.js'))
const output = join(directory, comparison?'goal-runs':mode?'mode-runs':'runs', tag)
mkdirSync(join(output,'..'), {recursive:true})
mkdirSync(output)
const input=comparison?join(output,'input'):fixed
if(comparison){
  for(const file of ['apps','packages','package.json','node_modules','pnpm-workspace.yaml','tsconfig.base.json','node_modules-test/node_modules/pretendard'])
    cpSync(join(fixed,file),join(input,file),{recursive:true,verbatimSymlinks:true})
}
const web = join(input, 'apps/web')
const req = createRequire(join(web, 'package.json'))
const {createServer} = await import(req.resolve('vite'))

/** 엔진과 테스트 소스의 파일명 및 내용을 함께 비교한다. */
function digest(base, roots) {
  const hash = createHash('sha256')
  for (const root of roots) {
    for (const path of readdirSync(join(base, root), {recursive:true, withFileTypes:true})
      .filter(item=>item.isFile()).map(item=>join(item.parentPath,item.name)).sort()) {
      hash.update(path.slice(base.length)).update('\0').update(readFileSync(path)).update('\0')
    }
  }
  return hash.digest('hex')
}
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const fixture = readFileSync('../closet/tests/support/fixture.ts','utf8')
const token = fixture.match(/'closet-test-access-token', '([^']+)'/)[1]
const aliases = Object.entries(req('../../packages/types/package.json').exports)
  .map(([key,value])=>['@closet/types'+key.slice(1),join(input,'packages/types',value.default)])
const server = await createServer({
  root:web, resolve:{alias:{...Object.fromEntries(aliases),pretendard:join(input,'node_modules-test/node_modules/pretendard')}},
  configFile:false, envDir:false, envPrefix:'STORYBOARD_ONLY_', cacheDir:join(output,'vite/node_modules/.vite'),
  logLevel:'error', define:{'import.meta.env.VITE_API_URL':'""'},
  server:{host:'127.0.0.1',port:0,watch:null,hmr:false},
  plugins:[(await import(req.resolve('@vitejs/plugin-react'))).default(),(await import(req.resolve('@tailwindcss/vite'))).default(),
    runtime?storyboard(input,{runtime:true}):storyboard(input), {name:'no-writes',configureServer(s) {
      s.middlewares.use((r,res,next)=>['GET','HEAD'].includes(r.method)&&!r.url.startsWith('/graphql')?next():res.writeHead(403).end())
    }}]
})
const temp = mkdtempSync(join(tmpdir(),'explorer-closet-'))
try {
  await server.listen()
  const origin = new URL(server.resolvedUrls.local[0]).origin
  assert.equal(new URL(origin).hostname, '127.0.0.1')
  const storageState = join(temp, 'state.json')
  writeFileSync(storageState,JSON.stringify({cookies:[],origins:[{origin,localStorage:[{name:'closet-test-access-token',value:token}]}]}),{mode:0o600})
  const settings = {viewport:'mobile',maxDurationMs:220000,maxNodes:75,maxStatesPerScreen:24,maxStateDepth:2,
    maxDataDepth:3,readiness:{maxWaitMs:7000,stableForMs:480},isolatedExploration:true}
  if(mode) Object.assign(settings,{explorationMode:phase,maxDataActionsPerFrame:6})
  if(comparison) Object.assign(settings,{explorationMode:'fast',maxDataActionsPerFrame:6},phase.startsWith('goal')?{goalDirected:true}:{})
  if(timed) Object.assign(settings,{goalDirected:true,detectE2E:false},runtime?{hybrid:true}:{})
  const config = join(temp,'config.json')
  writeFileSync(config,JSON.stringify({storageState,...settings,network:{graphqlMocks:JSON.parse(readFileSync(reads))}}),{mode:0o600})
  const metadata = {phase,tag,build,node:process.version,settings,engine:digest(engine,['packages/core/dist','packages/cli/dist','packages/vite-plugin/dist']),
    verifiedInput:verifyInput(undefined,input),source:digest(input,['apps/web','packages/types']),mocks:sha(reads),
    truth:comparison?undefined:sha(join(directory,'before/closet-truth.json'))}
  if(timed) {
    const {fixedTime,timezoneId}=await import('./explorer-clock.mjs')
    Object.assign(metadata,{fixedTime,timezoneId,runtime})
  }
  writeFileSync(join(output,'conditions.json'),JSON.stringify(metadata,null,2))
  const args = [join(engine,'packages/cli/bin/app-storyboard.js'),'capture','--project',input,'--app','apps/web',
    '--server-url',origin,'--config',config,'--output',join(output,'capture')]
  if(ai) args.push('--goal-directed','--goal-ai')
  if(timed) args.unshift('--import',fileURLToPath(new URL('./explorer-clock.mjs',import.meta.url)))
  const capture = async (extra,maxNodes=settings.maxNodes)=>{
    if(maxNodes!==settings.maxNodes) {
      const next=JSON.parse(readFileSync(config))
      writeFileSync(config,JSON.stringify({...next,maxNodes}),{mode:0o600})
    }
    const env={...process.env,APP_STORYBOARD_SESSION_DIR:join(temp,'sessions'),CI:'1',APP_STORYBOARD_CODEX:'/usr/bin/false'}
    if(timed) Object.assign(env,{CLOSET_BENCH_CLOCK_LOG:join(output,'browser-clock.log'),APP_STORYBOARD_MAX_AI_CALLS:'0'})
    if(ai) Object.assign(env,{APP_STORYBOARD_CODEX:'codex',APP_STORYBOARD_MAX_AI_CALLS:'1'})
    const child = spawn(process.execPath,[...args,...extra],{stdio:ai?['ignore','ignore','pipe']:'inherit',env})
    // 구조적 수치만 저장한다. 입력 프롬프트와 원시 표준 오류는 기록하지 않는다.
    let metrics
    if(ai) createInterface({input:child.stderr}).on('line',line=>{
      if(!line.startsWith('Analysis metrics: ')) return
      try {
        const raw=JSON.parse(line.slice('Analysis metrics: '.length))
        const numeric=(obj,keys)=>Object.fromEntries(keys.filter(k=>Number.isSafeInteger(obj?.[k])).map(k=>[k,obj[k]]))
        metrics={...numeric(raw,['elapsedMs','aiCallLimit','aiCalls','aiInputBytes','aiTimeouts','aiCacheHits']),
          aiLimitReached:raw.aiLimitReached===true,
          aiUsage:raw.aiUsage?numeric(raw.aiUsage,['calls','inputTokens','cachedInputTokens','outputTokens']):null}
      }catch{}
    })
    const exit = await new Promise((done,reject)=>child.once('error',reject).once('close',done))
    if(ai) {
      const report={exit,metrics:metrics??null}
      writeFileSync(join(output,'ai-metrics.json'),JSON.stringify(report,null,2),{flag:'wx',mode:0o600})
      console.error(JSON.stringify(report))
    }
    assert.equal(exit,0)
    if(timed) assert.ok(readFileSync(env.CLOSET_BENCH_CLOCK_LOG,'utf8').trim().length>0)
  }
  if(mode) {
    const {measureMode} = await import('./explorer-modes.mjs')
    await measureMode({phase,output,capture,settings,token})
  } else await capture([])
} finally {
  await server.close()
  rmSync(temp,{recursive:true,force:true})
}
