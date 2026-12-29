import { readFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { fingerprint } from "./inventory.js";
import { imageOrigin } from "@app-storyboard/core/image-policy";
import type { AnalysisRun } from "@app-storyboard/core/result";
import { interactiveAuth } from "./auth-session.js";
import { approvalAnswer } from "./auth-interaction.js";
import { authenticationTerminal, withAnalysisPrompt, analysisLog } from "./progress.js";

type State=AnalysisRun["screens"][number]["instances"][number]["states"][number];
/** 이전 manifest에는 resourceType이 없으므로 정확한 외부 리소스 차단 기록만 후보로 삼는다.
 * 재실행 시 실제 image 및 DOM/API 근거를 다시 요구하므로 이 후보는 접근 허용 자체가 아니다.
 */
export function legacyImageOrigins(state:State,front:string){
  return [...new Set(state.network?.blocked.flatMap(item=>{
    const origin=imageOrigin(item.url);
    return origin && item.method==="GET" && !item.read && !item.operation &&
      (item.resourceType==="image" && item.reason==="Image origin approval required." || !item.resourceType && origin!==front && item.reason==="The origin or resource is outside the capture policy.")?[origin]:[];
  })??[])];
}
export function pendingImageOrigins(run:AnalysisRun){
  const front=new URL(run.startUrl).origin;
  return [...new Set(run.screens.flatMap(s=>s.instances.flatMap(i=>i.states.flatMap(state=>[
    ...legacyImageOrigins(state,front),
    ...(state.visual?.resources.flatMap(x=>x.status==="blocked"&&x.reason==="Image origin approval required."?[x.origin]:[])??[]),
  ]))))].filter(x=>imageOrigin(x)===x);
}
const file=(output:string,project:string)=>join(output,"image-origins-"+fingerprint(project).slice(0,24)+".json");
export async function approvedImageOrigins(output:string,project:string):Promise<string[]>{
  try {
    const data=JSON.parse(await readFile(file(output,project),"utf8"));
    return data.project===project&&Array.isArray(data.origins)?data.origins.filter((x:unknown):x is string=>typeof x==="string"&&imageOrigin(x)===x):[];
  } catch{return []}
}
async function askOrigin(origin:string){
  if(!interactiveAuth())return false;
  return withAnalysisPrompt(async()=>{
    const terminal=authenticationTerminal(),stop=new AbortController();
    while(true){
      let answer:string|null;
      if(terminal) answer=await terminal.ask({kind:"approval",method:"GET",address:origin,purpose:"Render observed image resources",scope:"Project · image GET only; no authentication headers",image:true},stop.signal);
      else{
        const io=createInterface({input:process.stdin,output:process.stderr});
        try{answer=await io.question("Allow image GET requests from "+origin+" for this project? [y/N] ")}finally{io.close()}
      }
      if(answer===null)return false;
      const value=approvalAnswer(answer);if(value!==undefined)return value;
    }
  });
}
/** 명시적 CLI 옵션/설정 또는 사용자 Y/N 승인만 영속화하고 non-TTY 기본값은 거부한다. */
export async function approveImageOrigins(output:string,project:string,candidates:readonly string[],explicit:readonly string[]=[]){
  const known=new Set(await approvedImageOrigins(output,project));
  const previous=[...known].sort().join("\n");
  for(const value of explicit){
    if(imageOrigin(value)!==value)throw new Error("Image approvals must name an exact HTTPS origin or local loopback origin.");
    known.add(value);
  }
  for(const origin of [...new Set(candidates)].filter(x=>imageOrigin(x)===x&&!known.has(x))){
    if(await askOrigin(origin))known.add(origin);
    else analysisLog("Image origin not approved: "+origin,true);
  }
  if([...known].sort().join("\n")===previous)return [...known];
  await mkdir(output,{recursive:true});
  const target=file(output,project),tmp=target+"-"+randomUUID()+".tmp";
  await writeFile(tmp,JSON.stringify({project,origins:[...known].sort()})+"\n",{mode:0o600});
  await rename(tmp,target);
  return [...known];
}
