import { defaultEntry } from "./entry-condition.js";
import ts from "typescript";
import { relative, sep } from "node:path";
import { sourceFingerprint, encodeSourceId } from "./source-id.js";
import { runtimeHints } from "./runtime-hints.js";
import type { sourceGoals } from "./source-goals.js";
import type { AnalysisRun, Screen, ScreenElement } from "./result.js";
import type { CapturedPage } from "./capture-page.js";

type Event = NonNullable<NonNullable<AnalysisRun["exploration"]>["events"]>[number];
type Frame = Screen["instances"][number]["states"][number];
type Location = Pick<NonNullable<ScreenElement["source"]>, "file"|"line"|"column">;
const key = (p:Location) => JSON.stringify([p.file,p.line,p.column]);

/** 렌더 트리와 소스 위치의 교집합만 후보로 남긴다. 단서로 조작 권한이나 전환 성공을 만들지 않는다. */
export function hybridEvidence(root:string, app:string, goals:ReturnType<typeof sourceGoals>,
    recordings?:string, detectE2E=true) {
  const hints=runtimeHints(root,app,recordings,detectE2E);
  goals.model.hints=hints.stats;
  const declarations=new Map<string,Location>();
  const tags=new Map<string,ts.JsxOpeningLikeElement>();
  for(const file of goals.project.sources) {
    const path=relative(root,file.fileName).split(sep).join("/");
    if(!/\.[jt]sx$/.test(path) || path.startsWith("../"))continue;
    const hash=sourceFingerprint(file.text);
    function visit(node:ts.Node){
      if(ts.isJsxOpeningElement(node)||ts.isJsxSelfClosingElement(node)||ts.isFunctionDeclaration(node)){
        const offset=node.getStart(file);
        const {line,character}=file.getLineAndCharacterOfPosition(offset);
        const point={file:path,line:line+1,column:character+1};
        if(ts.isFunctionDeclaration(node))declarations.set(encodeSourceId(path,offset,hash),point);
        else tags.set(key(point),node);
      }
      ts.forEachChild(node,visit);
    }
    visit(file);
  }
  const groups=new WeakMap<Event,string>();
  const executed=new Set<string>();
  const possible=new WeakMap<Event,typeof goals.model.goals>();

  function bind(row:Event,frame:Frame,rank:number){
    const el=frame.elements?.find(x=>x.id===row.elementId);
    if(!el?.source)return rank;
    const nodes=frame.renderedComponents?.nodes??[];
    const index=nodes.findIndex(x=>x.controls.includes(row.elementId));
    const names:string[]=[];
    const sites:string[]=[];
    for(let i:number|undefined=index; i!==undefined && i>=0 && nodes[i] && names.length<nodes.length; i=nodes[i].parent)
    {
      names.unshift(nodes[i].name);
      if(nodes[i].site) sites.unshift(key(nodes[i].site!));
    }
    const options=goals.candidates(el.source,new URL(frame.url),el.handler,row.expectedUrl);
    // 라우터를 거치지 않고 마운트되는 공통 컨트롤도 호출 위치를 먼저 대조한다.
    const paths=goals.candidates(el.source,new URL(frame.url),el.handler,row.expectedUrl,true).filter(g=>{
      let i=-1;
      return g.components.length && g.components.every(c=>(i=sites.indexOf(key(c),i+1))>=0);
    });
    // 같은 동작을 루트에서 읽은 경로와 부분 트리에서 읽은 접미 경로로 중복 귀속하지 않는다.
    const exact=paths.filter(g=>!paths.some(other=>
      other.components.length > g.components.length &&
      g.components.every((c,i)=>key(c)===key(other.components[other.components.length-g.components.length+i])) &&
      g.control===other.control && g.destination===other.destination &&
      JSON.stringify([g.handler,g.guards,g.calls])===JSON.stringify([other.handler,other.guards,other.calls])));
    const aligned=exact.length ? exact : options.filter(g=>{
      if (!g.components.length) return index >= 0 && options.length === 1;
      let i=-1;
      return g.components.length && g.components.every(c=>{
        const name=tags.get(key(c))?.tagName.getText();
        return !!name && (i=names.indexOf(name,i+1))>=0;
      });
    });
    possible.set(row,aligned);
    if(row.status!=="verified" && row.runtime){
      delete row.runtime.entered;
      delete row.runtime.callee;
    }
    const known=row.runtime?.callee;
    const retained=known ? aligned.filter(g=>g.calls.some(c=>c.kind==="function"&&key(c.source)===key(known))) : aligned;
    row.runtime={...row.runtime,owner:index<0?undefined:index,candidates:retained.length, siteMatched:exact.length>0,
      inferredGoal:retained.length===1?retained[0].id:undefined};
    // 반복 행에서도 모든 동작을 보존한다. 같은 컴포넌트 계층의 동일 콜백을 실행했을 때만 순서를 조정한다.
    if(index>=0 && el.handler && !row.expectedUrl){
      const group=JSON.stringify([names,key(el.source),key(el.handler)]);
      groups.set(row,group);
      if(row.runtime.entered && row.status==="verified")executed.add(group);
    }
    if(row.runtime.hinted)return Math.min(rank,-1);
    return rank;
  }

  function observe(row:Event,result:CapturedPage["execution"]){
    if(!row.runtime)return;
    delete row.runtime.entered;
    delete row.runtime.callee;
    if(!result)return;
    row.runtime.entered=result.entered;
    const callee=result.entered && result.callee ? declarations.get(result.callee) : undefined;
    if(!callee)return;
    row.runtime.callee=callee;
    const candidates=(possible.get(row)??[]).filter(g=>g.calls.some(c=>c.kind==="function"&&key(c.source)===key(callee)));
    row.runtime.candidates=candidates.length;
    row.runtime.inferredGoal=candidates.length===1?candidates[0].id:undefined;
  }
  return {bind,observe,
    defaultEntry: (state:Frame, inventory?:AnalysisRun["routeInventory"]) =>
      defaultEntry(goals.project,tags,state,inventory),
    hint(row:Event,role:string|undefined,url:URL){
      if(role && hints.matches(role,row.name,url))row.runtime={hinted:true};
    },
    complete(row:Event){
      const group=groups.get(row);
      if(group && row.runtime?.entered && row.status==="verified")executed.add(group);
    },
    covered(row:Event){
      const group=groups.get(row);
      return !!group && !row.runtime?.hinted && executed.has(group);
    }
  };
}
