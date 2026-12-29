// 고정 데이터의 날짜에 맞춰 브라우저 Date만 바꾼다. 엔진의 Node 시간 한도와 브라우저 타이머는 유지한다.
import assert from 'node:assert/strict'
import {chromium} from 'playwright'
import {appendFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'

export const fixedTime='2026-12-28T23:00:00+09:00'
export const timezoneId='Asia/Seoul'
export async function applyClock(context){
  await context.clock.setFixedTime(new Date(fixedTime))
}

// 비교용 하위 프로세스에서만 컨텍스트 생성 직후 시간을 지정한다.
if(process.env.CLOSET_BENCH_CLOCK_LOG){
  const launch=chromium.launch.bind(chromium)
  chromium.launch=async options=>{
    const browser=await launch(options)
    const open=browser.newContext.bind(browser)
    browser.newContext=async options=>{
      const context=await open({...options,timezoneId})
      await applyClock(context)
      appendFileSync(process.env.CLOSET_BENCH_CLOCK_LOG,'1\n')
      return context
    }
    return browser
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const browser=await chromium.launch()
  try{
    const context=await browser.newContext({timezoneId})
    if(!process.env.CLOSET_BENCH_CLOCK_LOG)await applyClock(context)
    const page=await context.newPage()
    await page.goto('data:text/html,<title>clock</title>')
    const start=Date.now()
    const [date,local,timer]=await page.evaluate(async()=>{
      const t=performance.now()
      await new Promise(resolve=>setTimeout(resolve,120))
      return [Date.now(),[new Date().getDate(),new Date().getHours()],performance.now()-t]
    })
    assert.equal(date,Date.parse(fixedTime))
    assert.deepEqual(local,[28,23])
    assert.ok(timer>=110&&Date.now()-start>=110)
    console.log('Clock verified',fixedTime,browser.version())
  }finally{await browser.close()}
}
