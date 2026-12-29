// Closet tests/studio-design.spec.ts의 키보드·메뉴 단언을 격리된 데이터에 적용한다.
// 자동 탐색이나 고정 표본 점수에 넣지 않는다.
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'

export async function studioSample({sandbox,origin,output,attribute,mode}){
  const {page,context,rejected}=await sandbox()
  const result={mode}
  try {
    await page.emulateMedia({reducedMotion:'reduce'})
    const nav=page.getByRole('navigation',{name:'모바일 주요 메뉴'})
    await page.goto(origin+'/plan?view=today',{timeout:15000})
    const daily=page.getByRole('radio',{name:'일간'})
    const weekly=page.getByRole('radio',{name:'주간'})
    await daily.waitFor({state:'visible'})
    result.startDaily=await daily.getAttribute('aria-checked')==='true'
    await daily.focus()
    const before=page.url()
    await daily.press('ArrowRight')
    await page.locator('[role=radio][aria-checked=true]').and(weekly).waitFor()
    result.focused=await weekly.evaluate(el=>document.activeElement===el)
    result.viewChanged=await daily.getAttribute('aria-checked')==='false'
    result.queryChanged=new URL(before).search!==new URL(page.url()).search
    const closet=nav.getByRole('link',{name:'옷장'})
    await page.evaluate(()=>globalThis.__sbStudy.arm())
    const requests=new Set()
    let done=0
    page.on('request',r=>{if(['xhr','fetch'].includes(r.resourceType()))requests.add(r)})
    page.on('requestfinished',r=>{if(requests.delete(r))done++})
    await closet.click()
    await page.waitForURL(u=>u.pathname==='/closet')
    await page.locator('a[aria-current="page"]').and(closet).waitFor()
    result.routeChanged=true
    result.menuSelected=await closet.getAttribute('aria-current')==='page'
    const evidence=await page.evaluate(()=>globalThis.__sbStudy.read())
    result.trusted=!!evidence.trusted
    result.jsx=!!evidence.token && evidence.token===await closet.getAttribute(attribute)
    result.entered=Number.isSafeInteger(evidence.entries)?evidence.entries:undefined
    result.completedReads=done
    result.pendingAtMenuReady=requests.size
  }catch(error){result.failure=error.name}
  finally{
    result.rejections=rejected.length
    await context.close()
    writeFileSync(join(output,'studio.json'),JSON.stringify(result,null,2))
    console.log(result)
    if(!result.startDaily || !result.focused || !result.viewChanged || !result.menuSelected ||
      !result.routeChanged || !result.trusted || result.failure || result.rejections) process.exitCode=1
  }
}
