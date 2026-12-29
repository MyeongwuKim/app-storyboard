// 실험 전용. 계측된 JSX에서 실행한 클릭과 콜백 전달 지점만 관측한다.
import {relative,sep} from 'node:path'
import ts from 'typescript'
import MagicString from 'magic-string'
import {storyboard} from '@app-storyboard/vite-plugin'
import {sourceAttribute} from '@app-storyboard/core/source-id'

const callees=new Set()
export function validCallee(value){
  if(Array.isArray(value)&&value.length===2&&typeof value[0]==="string"&&Number.isSafeInteger(value[1])&&callees.has(JSON.stringify(value)))return value
}
export function probePlugins(mode, root) {
  if(mode==='external') return []
  const original=storyboard(root)
  if(mode==='source') return [original]
  // 원래 토큰 생성 후에만 삽입해야 JSX 위치와 파일 지문이 달라지지 않는다.
  return [original,{name:'local-click-observer',apply:'serve',enforce:'pre',
    transform(code,id,options) {
      const file=relative(root,id).split(sep).join('/')
      if(options?.ssr || !file.startsWith('apps/web/src/') || !/\.[jt]sx$/.test(file))return
      const ast=ts.createSourceFile(file,code,ts.ScriptTarget.Latest,true)
      const edit=new MagicString(code)
      const passed=new Set()
      function inspect(node){
        if(ts.isJsxAttribute(node)&&/^on[A-Z]/.test(node.name.getText())&&node.initializer&&ts.isJsxExpression(node.initializer)){
          const value=node.initializer.expression
          if(value&&ts.isIdentifier(value))passed.add(value.text)
        }
        ts.forEachChild(node,inspect)
      }
      inspect(ast)
      function visit(node) {
        // 전달받은 함수와 실제 진입한 함수가 같은 참조인지 확인한다. 인수와 반환값은 읽지 않는다.
        if(ts.isFunctionDeclaration(node)&&node.name&&passed.has(node.name.text)&&node.body&&!node.asteriskToken&&
          !node.body.statements.some(s=>ts.isExpressionStatement(s)&&ts.isStringLiteral(s.expression))&&
          !node.parameters.some(p=>p.name.getText()===node.name.text)){
          const line=ast.getLineAndCharacterOfPosition(node.getStart()).line+1
          callees.add(JSON.stringify([file,line]))
          edit.appendLeft(node.body.getStart()+1,'globalThis.__sbStudy.called('+node.name.text+','+JSON.stringify([file,line])+');')
        }
        if(ts.isJsxOpeningElement(node)||ts.isJsxSelfClosingElement(node)){
          const attrs=node.attributes.properties.filter(ts.isJsxAttribute)
          const token=attrs.find(a=>a.name.getText()===sourceAttribute)?.initializer
          const custom=/^[A-Z]/.test(node.tagName.getText())
          for(const attr of attrs){
            const expr=attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression
            if(!expr || !/^on[A-Z]/.test(attr.name.getText()))continue
            if(custom){
              // 전달 함수 자체를 교체하지 않고 WeakMap으로 소스의 호출 위치만 연결한다.
              const line=ast.getLineAndCharacterOfPosition(node.getStart()).line+1
              const site=JSON.stringify([file,line,attr.name.getText()])
              edit.appendLeft(expr.getStart(),'globalThis.__sbStudy.bind('+site+',(')
              edit.appendRight(expr.end,'))')
            }else if(attr.name.getText()==='onClick' && token && ts.isStringLiteral(token) && ts.isArrowFunction(expr)){
              const body=expr.body
              const prop=ts.isCallExpression(body)&&ts.isIdentifier(body.expression)&&/^on[A-Z]/.test(body.expression.text)
                ? ','+body.expression.text : ''
              const mark='globalThis.__sbStudy.enter('+JSON.stringify(token.text)+prop+')'
              if(ts.isBlock(body)) edit.appendLeft(body.getStart()+1,mark+';')
              else {
                edit.appendLeft(body.getStart(),'('+mark+',(')
                edit.appendRight(body.end,'))')
              }
            }
          }
        }
        ts.forEachChild(node,visit)
      }
      visit(ast)
      if(edit.hasChanged())return {code:edit.toString(),map:edit.generateMap({source:id,hires:true})}
    }}]
}

// 한 문서의 수명 안에서만 인스턴스를 식별한다. DOM, props, 이벤트, 네트워크 본문을 내보내지 않는다.
export function installProbe({mode,attribute,mask}){
  const ids=new WeakMap(), bindings=new WeakMap()
  let serial=0,active,armed=false,result={}
  function identity(obj,alt){
    if(!obj)return null
    const id=ids.get(obj)||ids.get(alt)||++serial
    ids.set(obj,id)
    if(alt)ids.set(alt,id)
    return id
  }
  function instance(el){
    const key=Object.getOwnPropertyNames(el).find(k=>k.startsWith('__reactFiber$'))
    let fiber=key&&Object.getOwnPropertyDescriptor(el,key)?.value
    for(let i=0;fiber&&i<100;i++,fiber=fiber.return){
      if(typeof fiber.type==='function'||[11,14,15].includes(fiber.tag))return identity(fiber,fiber.alternate)
    }
    return null
  }
  globalThis.__sbStudy={
    bind(site,fn){
      if(typeof fn==='function'){
        const sites=bindings.get(fn)||new Map()
        sites.set(JSON.stringify(site),site)
        bindings.set(fn,sites)
      }
      return fn
    },
    enter(token,fn){
      if(!active?.event.eventPhase||active.token!==token)return
      result.entries++
      const sites=bindings.get(fn)
      if(sites?.size===1)result.site=sites.values().next().value
      if(sites)active.fn=fn
    },
    called(fn,site){
      if(active?.event.eventPhase && active.fn && active.fn===fn)result.callee=site
    },
    arm(){armed=true;result={entries:0}},
    read(){
      if(result.token && result.owner){
        const peers=[...document.querySelectorAll('['+attribute+']')].filter(e=>e.getAttribute(attribute)===result.token&&!e.closest(mask))
        result.retained=peers.filter(e=>instance(e)===result.owner&&identity(e)===result.host).length===1
      }
      return result
    }
  }
  document.addEventListener('click',event=>{
    if(!armed||!event.isTrusted)return
    armed=false
    const el=event.composedPath().find(e=>e instanceof Element && e.matches('button,a[href],[role=button],[role=radio],[role=tab]'))
    if(!el||el.closest(mask))return
    result.trusted=true
    if(mode==='external')return
    const token=el.getAttribute(attribute)
    if(!token)return
    result.token=token
    if(mode!=='runtime')return
    const peers=[...document.querySelectorAll('['+attribute+']')].filter(e=>e.getAttribute(attribute)===token&&!e.closest(mask)&&e.getClientRects().length)
    const owners=peers.map(instance)
    result.host=identity(el)
    result.owner=instance(el)
    result.peers=peers.length
    result.owners=new Set(owners.filter(Boolean)).size
    result.uniqueOwner=!!result.owner&&owners.filter(o=>o===result.owner).length===1
    active={token,event}
    // 1개 클릭 이벤트 전파 중 진입한 본문만 인정한다.
    const end=()=>{active=undefined}
    window.addEventListener('click',end,{once:true})
    setTimeout(end,0)
  },true)
}
export const attribute=sourceAttribute
