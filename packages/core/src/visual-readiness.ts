import type { Page } from "playwright";
import type { VisualReadiness, VisualResource } from "./result.js";
import { resourceKey } from "./image-policy.js";

/** 현재 뷰포트에 실제 보이는 이미지의 디코딩을 제한된 시간 동안 확인한다.
 * 탐색 준비 상태와 별개로 저장하여 이미지 실패가 기존 클릭의 유효성을 삭제하지 않는다.
 */
export async function inspectVisualResources(page: Page, records: () => Map<string, VisualResource>, deadline: number): Promise<VisualReadiness> {
  const start=Date.now(), end=Math.min(start+1200,deadline-100);
  const read=()=>page.evaluate(async (budget)=>{
    const visible=(el:Element)=>{
      const r=el.getBoundingClientRect(), style=getComputedStyle(el);
      return r.width>0&&r.height>0&&r.bottom>0&&r.right>0&&r.top<innerHeight&&r.left<innerWidth&&style.visibility==="visible"&&style.display!=="none";
    };
    const imageElements=[...document.images].filter(visible).slice(0,150);
    const images=await Promise.all(imageElements.map(async img=>{
      let decoded=false;
      if(img.complete&&img.naturalWidth>0&&img.naturalHeight>0){
        decoded=await Promise.race([img.decode().then(()=>true,()=>false),new Promise<boolean>(r=>setTimeout(()=>r(false),budget))]);
      }
      return {address:img.currentSrc||img.getAttribute("src")||"",complete:img.complete,width:img.naturalWidth,height:img.naturalHeight,decoded,type:"image" as const};
    }));
    const backgrounds=[...document.querySelectorAll("body *")].filter(visible).slice(0,2000).flatMap(el=>
      [...getComputedStyle(el).backgroundImage.matchAll(/url\(["']?([^"')]+)["']?\)/g)].map(m=>({address:m[1],type:"background" as const})));
    const svg=[...document.querySelectorAll("svg image")].filter(visible).slice(0,50).flatMap(el=>{
      const address=el.getAttribute("href")??el.getAttribute("xlink:href");return address?[{address,type:"svg" as const}]:[];
    });
    return {images,backgrounds:[...backgrounds,...svg]};
  }, Math.max(1,Math.min(100,end-Date.now())));
  let dom=await read().catch(()=>({images:[],backgrounds:[]}));
  while(Date.now()<end && (dom.images.some(x=>!x.complete) || dom.backgrounds.some(x=>{
    const url=URL.parse(x.address,page.url());return url && records().get(url.href)?.status==="pending";
  }))){
    await page.waitForTimeout(Math.min(50,Math.max(1,end-Date.now())));
    dom=await read().catch(()=>dom);
  }
  const requests=records(), resources:VisualResource[]=[];
  function identify(address:string,type:VisualResource["type"]):VisualResource {
    const url=URL.parse(address,page.url());
    const record=url&&requests.get(url.href);
    return {...record,origin:url?.origin??"document",key:resourceKey(url?.href??address),type,
      source:record?.source??"document",status:record?.status??"pending",visible:true};
  }
  for(const img of dom.images){
    const record=identify(img.address,"image");
    if(!img.address){record.status="placeholder";record.reason="No image source was specified."}
    else if(img.complete&&img.width>0&&img.height>0&&img.decoded)record.status="loaded";
    else if(!["blocked","server-error","invalid-image","timeout"].includes(record.status)){
      record.status=img.complete?"invalid-image":"timeout";record.reason=img.complete?"Image did not decode to pixels.":"Visible image did not finish before the visual deadline.";
    }
    record.width=img.width;record.height=img.height;resources.push(record);
  }
  for(const item of dom.backgrounds){
    const record=identify(item.address,item.type);
    if(record.status==="pending"){
      // CSS background/ SVG image load completion is recorded by the same image network route.
      record.status="timeout";record.reason="Visible image resource has no successful load record.";
    }
    resources.push(record);
  }
  const visibleKeys=new Set(resources.map(x=>x.key));
  // Out-of-viewport lazy requests stay diagnostic only; do not delay or mark the viewport incomplete.
  const requested=[...requests.values()];
  const visible=resources.filter(x=>x.status!=="placeholder");
  const loaded=visible.filter(x=>x.status==="loaded").length;
  const failed=visible.some(x=>x.status!=="loaded");
  return {status:failed?"partial":"ready",requested:requested.length,succeeded:requested.filter(x=>x.status==="loaded").length,
    visible:visible.length,loaded,synthetic:visible.filter(x=>x.source==="generated-mock"&&x.status==="loaded").length,
    elapsedMs:Date.now()-start,retry:failed,resources:[...resources,...requested.filter(x=>!visibleKeys.has(x.key)).map(x=>({...x,visible:false}))]};
}
