import { readFile, realpath } from "node:fs/promises";
import { resolve, relative, isAbsolute, sep } from "node:path";
import { createHash } from "node:crypto";
import ts from "typescript";
import { parse, Kind, type SelectionSetNode } from "graphql";
import type { ProjectPlan, DataProfile } from "@app-storyboard/core/plan";
import { compileDataProfiles } from "./data-profiles.js";

type Binding=string[];
const bindingsByInventory=new Map<string,Binding[]>();
/** JSX src에서 사용하는 모델 속성과 소스의 객체 매핑을 연결한다. 이름만 보고 nullable 필드를 채우지 않는다. */
export function imageBindings(sources: {path:string;content:string}[]): Binding[] {
  const direct=new Set<string>(), mapped=new Map<string,Set<string>>();
  function chain(node:ts.Node):string[] {
    if(ts.isPropertyAccessExpression(node)){const left=chain(node.expression);return left.length?[...left,node.name.text]:[]}
    if(ts.isIdentifier(node))return [node.text];
    if(ts.isParenthesizedExpression(node))return chain(node.expression);
    if(ts.isBinaryExpression(node)&&[ts.SyntaxKind.QuestionQuestionToken,ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind))return chain(node.left);
    return [];
  }
  for(const {path,content} of sources){
    if(!/\.[jt]sx?$/.test(path)||!/(?:<img\b|src\s*=|\w+\s*:)/.test(content))continue;
    const source=ts.createSourceFile(path,content,ts.ScriptTarget.Latest,true,path.endsWith("x")?ts.ScriptKind.TSX:ts.ScriptKind.TS);
    function visit(node:ts.Node){
      if(ts.isJsxAttribute(node)&&node.name.getText(source)==="src"&&node.parent.parent.tagName.getText(source)==="img"&&
        node.initializer&&ts.isJsxExpression(node.initializer)&&node.initializer.expression){
        const parts=chain(node.initializer.expression);
        if(parts.length>=2)direct.add(parts.slice(1).join("."));
      }
      if(ts.isPropertyAssignment(node)){
        const parts=chain(node.initializer);
        if(parts.length>=2){const name=node.name.getText(source).replace(/^["']|["']$/g,"");const set=mapped.get(name)??new Set();set.add(parts.slice(1).join("."));mapped.set(name,set)}
      }
      ts.forEachChild(node,visit);
    }
    visit(source);
  }
  const bindings=new Set(direct);
  for(const field of direct)if(!field.includes(".")){for(const path of mapped.get(field)??[])bindings.add(path)}
  return [...bindings].map(x=>x.split("."));
}
/** GraphQL에서 실제 요청한 객체 경로를 확인하여 새 객체에 선택되지 않은 임의 필드를 생성하지 않는다. */
function selectedImagePaths(document:string, paths:Binding[]) {
  try{
    const ast=parse(document), result:Binding[]=[];
    const fragments=new Map(ast.definitions.flatMap(n=>n.kind===Kind.FRAGMENT_DEFINITION?[[n.name.value,n.selectionSet] as const]:[]));
    function fields(set:SelectionSetNode, seen=new Set<string>()): {name:string;child?:SelectionSetNode}[]{
      return set.selections.flatMap(n=>n.kind===Kind.FIELD?[{name:n.alias?.value??n.name.value,child:n.selectionSet}]:
        n.kind===Kind.INLINE_FRAGMENT?fields(n.selectionSet,seen):!seen.has(n.name.value)&&fragments.has(n.name.value)?fields(fragments.get(n.name.value)!,new Set([...seen,n.name.value])):[]);
    }
    function scan(set:SelectionSetNode,depth=0){
      if(depth>12)return;
      const list=fields(set);
      for(const binding of paths){
        let current=list.find(x=>x.name===binding[0]);
        for(let i=1;current&&i<binding.length;i++){
          const children=current.child?fields(current.child):[];
          // nullable 객체를 만들 때 다른 선택 필드의 값을 임의로 만들지 않는다.
          current=children.length===1?children.find(x=>x.name===binding[i]):undefined;
        }
        if(current&&!current.child)result.push(binding);
      }
      for(const f of list)if(f.child)scan(f.child,depth+1);
    }
    for(const n of ast.definitions)if(n.kind===Kind.OPERATION_DEFINITION)scan(n.selectionSet);
    return [...new Map(result.map(x=>[x.join("."),x])).values()];
  }catch{return []}
}
export function supplementImageFixture(profile:DataProfile,bindings:Binding[]) {
  if(profile.variant!=="populated")return {profile,operations:[] as string[],count:0};
  let count=0;const operations=new Set<string>();
  const fixtures=profile.fixtures.map(fixture=>{
    const contract=profile.contracts.find(c=>c.operation===fixture.operation);
    if(!contract)return fixture;
    const candidates=contract.get?bindings:selectedImagePaths(contract.document,bindings);
    if(!candidates.length)return fixture;
    const json=JSON.parse(fixture.json);
    const saved=count;
    function walk(value:unknown){
      if(!value||typeof value!=="object")return;
      if(Array.isArray(value)){value.forEach(walk);return}
      const row=value as Record<string,unknown>;
      // 같은 ID를 반환하는 목록과 상세 객체는 같은 리소스를 공유한다.
      const id=row.id;
      if(typeof id==="string"||typeof id==="number"){
        const seed=createHash("sha256").update(String(id)).digest("hex").slice(0,32);
        const size=(v:unknown)=>typeof v==="number"&&Number.isFinite(v)?Math.max(64,Math.min(512,Math.round(v))):320;
        const url="/__app-storyboard-image/"+seed+"-"+size(row.width)+"x"+size(row.height)+".png";
        for(const parts of candidates){
          let current=row;
          for(let i=0;i<parts.length;i++){
            const key=parts[i];
            if(!Object.hasOwn(current,key))break;
            if(i===parts.length-1){
              if(current[key]===null||current[key]===""){current[key]=url;count++}
            }else if(current[key]===null){
              current[key]=parts.slice(i+1).reverse().reduce<unknown>((next,name)=>({[name]:next}),url);count++;break;
            }else if(current[key]&&typeof current[key]==="object"&&!Array.isArray(current[key]))current=current[key] as Record<string,unknown>;
            else break;
          }
        }
      }
      Object.values(row).forEach(walk);
    }
    walk(json);
    if(count===saved)return fixture;
    operations.add(fixture.operation);return {...fixture,json:JSON.stringify(json)};
  });
  return {profile:{...profile,fixtures},operations:[...operations],count};
}

/** 저장된 원본 소스를 사용해 populated fixture만 증분 보완하고 타입과 ID 관계를 다시 검증한다. */
export async function augmentPlanImages(plan:ProjectPlan) {
  if(!plan.dataProfiles?.some(x=>x.variant==="populated"))return {plan,changed:new Map<string,Set<string>>(),missing:new Map<string,number>(),count:0};
  const root=await realpath(plan.projectPath);
  const cacheKey=plan.projectPath+":"+plan.inventory.fingerprint;
  let bindings=bindingsByInventory.get(cacheKey);
  if(!bindings){
  const sources=await Promise.all(plan.inventory.files.filter(f=>/\.[jt]sx?$/.test(f.path)&&!/(?:^|\/)(?:node_modules|dist|generated|tests?)\//.test(f.path)).map(async f=>{
    try{const file=await realpath(resolve(root,f.path));const rel=relative(root,file);
      if(isAbsolute(rel)||rel===".."||rel.startsWith(".."+sep))return;
      const content=await readFile(file,"utf8");return {path:f.path,content};
    }catch{return undefined}
  }));
  bindings=imageBindings(sources.filter((x):x is NonNullable<typeof x>=>!!x));
  if(plan.inventory.fingerprint)bindingsByInventory.set(cacheKey,bindings);
  }
  const changed=new Map<string,Set<string>>(),missing=new Map<string,number>();let count=0;
  const profiles=plan.dataProfiles.map(profile=>{
    const result=supplementImageFixture(profile,bindings);
    if(!result.count)return profile;
    if(!compileDataProfiles(plan.projectPath,[result.profile]).valid.length){missing.set(profile.targetId,result.count);return profile;}
    changed.set(profile.targetId,new Set(result.operations));count+=result.count;
    return result.profile;
  });
  return {plan:{...plan,dataProfiles:profiles},changed,missing,count};
}
