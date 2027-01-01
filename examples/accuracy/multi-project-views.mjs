// 독립 평가 폴더의 보드만 읽는다. 관측한 화면과 근거가 있는 의미 판정은 별도로 기록한다.
import { chromium } from 'playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const browser = await chromium.launch()
try {
  for (const dir of process.argv.slice(2)) {
    const read = name => JSON.parse(readFileSync(resolve(dir,name+'.json')))
    const board = read('storyboard')
    const sample = read('route-comparison')
    const out = resolve(dir,'views')
    mkdirSync(out)
    const logs = []
    for (const width of [390,1440]) {
      const page = await browser.newPage({viewport:{width,height:width===390?844:900},offline:true,hasTouch:width===390})
      page.setDefaultTimeout(2600)
      const log = {width,errors:[],pages:[],modes:[],paths:[]}
      logs.push(log)
      page.on('pageerror', e=>log.errors.push(e.message.slice(0,160)))
      page.on('request', r=>{if (/^https?:/.test(r.url())) log.errors.push('network')})
      const shot = name => page.screenshot({path:resolve(out,width+'-'+name+'.png')})
      const go = selector => page.locator(selector).first()[width===390?'tap':'click']()
      const state = () => page.evaluate(() => document.querySelector('.chosen')?.dataset.id)
      const select = async id => {
        if(width===390) await go('#menu')
        await go('#pages [data-page='+JSON.stringify(id)+']')
        await page.waitForTimeout(110)
      }
      const snap = () => page.evaluate(()=>{
        const root = document.querySelector('.chosen .mount')
        const active = document.querySelector('#pages [aria-current=page]')?.dataset.page
        if (!root) return {active}
        const nodes = [...root.querySelectorAll('[data-key]')].filter(el=>el.offsetWidth&&el.offsetHeight&&el.checkVisibility({opacityProperty:true}))
        return {active,id:root.closest('.chosen').dataset.id,width:root.offsetWidth,height:root.offsetHeight,
          visible:nodes.length,text:root.innerText.trim().length,icons:root.querySelectorAll('svg').length,
          fields:nodes.slice(0,60).map(el=>{
            const s=getComputedStyle(el)
            return [el.dataset.key,el.offsetLeft,el.offsetTop,el.offsetWidth,el.offsetHeight,s.display,s.fontSize,s.color,s.backgroundColor,s.gap]
          })}
      })
      const load=async()=>{
        await page.goto(pathToFileURL(resolve(dir,'storyboard.html')).href,{timeout:30000})
        await go('#board')
      }
      try {
        await load()
        for (const s of board.screens) {
          try {
            await select(s.id)
            const observed = await snap()
            const ok = observed.active===s.id && s.states.includes(observed.id) && observed.visible>0
            log.pages.push({screen:s.id,ok,...observed})
          } catch(e) { log.pages.push({screen:s.id,ok:false,error:e.message.split('\n')[0]}) }
        }
        const first = sample.edges.find(e=>e.from)?.from
        const initial = board.screens.find(s=>s.defaultStateRef===first) || board.screens[0]
        await select(initial.id)
        for (const mode of ['structure','board','linked','focus']) {
          await go('#'+mode)
          await page.waitForTimeout(220)
          const edges = await page.locator('g.edge').evaluateAll(list=>list.map(g=>[g.dataset.src,g.dataset.dest,g.getAttribute('aria-label')]))
          log.modes.push({mode,expected:initial.id,...await snap(),edges})
          await shot(mode)
        }
        await go('#develop')
        await go('#dev-map')
        await shot('map')
        // 여정마다 독립 초기화한다. 이전 단계 실패 후 목적지를 수동 선택하지 않는다.
        for(const [i,j] of sample.journeys.entries()){
          const result = {name:j.name,steps:[],expected:j.steps.length}
          log.paths.push(result)
          try {
            await load()
            const start = sample.edges[j.steps[0]].from
            const screen = board.screens.find(s=>s.defaultStateRef===start)
            if(!screen) throw Error('No base state for journey')
            await select(screen.id)
            for (const k of j.steps) {
              const edge = sample.edges[k]
              const step = {k,expected:edge.to,from:await state(),element:edge.recorded?.element}
              result.steps.push(step)
              if (!step.element || edge.from!==step.from) break
              const target = page.locator('.chosen .mount [data-key='+JSON.stringify(step.element)+']')
              let index = 0
              if (await target.count()>1) {
                const binding = edge.recorded.transition.binding
                if (!binding) throw Error('Ambiguous instance')
                const row = board.samples.find(s=>s.id===binding.sampleRef)?.data.findIndex(d=>String(d[binding.key])===binding.value)
                const matches = await target.evaluateAll((els,{row,id})=>els.flatMap((el,i)=>{
                  const item=el.closest('[data-repeat]')
                  return item?.dataset.repeat===id && Number(item.dataset.row)===row ? [i] : []
                }),{row,id:binding.sampleRef})
                if(matches.length!==1) throw Error('No unique bound instance')
                index = matches[0]
              }
              await target.nth(index)[width===390?'tap':'click']()
              await page.waitForTimeout(200)
              step.to = await state()
              step.pass = !!edge.to && edge.to===step.to
              step.selection = await snap()
              step.pass &&= board.screens.some(s=>s.id===step.selection.active && s.states.includes(step.to)) && step.selection.visible>0
              await shot('path-'+i+'-'+k)
              if(!step.pass) break
            }
          } catch(e){ result.error=e.message.split('\n')[0] }
          result.pass = !result.error && result.steps.length===result.expected && result.steps.every(s=>s.pass)
        }
      } catch(e) { log.errors.push(e.message.split('\n')[0]) }
      finally {
        await page.close()
        writeFileSync(resolve(out,'observed.json'),JSON.stringify(logs,null,2))
        console.log(dir,width,log.errors,log.pages.filter(p=>p.ok).length,log.modes.length,log.paths.map(p=>p.error||p.pass))
      }
    }
  }
} finally {await browser.close()}
