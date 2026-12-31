// 별도 출처의 비교 프레임 안에서만 실행한다. 원본 모듈을 실행하지 않고 기존 보드의 재구성 함수를 쓴다.
if (window.parent !== window && explorerContext().comparisonFrame) {
  const shell = add(document.body,'div')
  shell.id = 'comparePreview'
  shell.style.cssText = 'position:fixed;inset:0;background:#edf2f2;overflow:auto;z-index:99999;display:grid;place-items:center'
  const viewport = add(shell,'div')
  viewport.inert = true
  function scale() {
    const node = viewport.firstElementChild
    if (!node) return
    const factor = Math.min(1,(innerWidth-12)/project.width,(innerHeight-12)/project.height)
    viewport.style.cssText = 'overflow:hidden;width:' + project.width*factor + 'px;height:' + project.height*factor + 'px;background:white'
    node.style.transformOrigin = '0 0'
    node.style.transform = 'scale(' + factor + ')'
  }
  window.addEventListener('resize',scale)
  window.addEventListener('message',event=>{
    if (event.source !== parent || event.data?.kind !== 'source-preview') return
    const {screen,state,marked,live} = event.data
    const targetPage = data.screens.find(s=>s.id === screen)
    const targetState = targetPage?.states.includes(state) && get(state)
    for (const el of [$('bar'),$('workspace')]) el.inert = !live
    shell.style.display = live ? 'none' : 'grid'
    viewport.replaceChildren()
    if (!targetPage || !targetState?.rootRef) {
      viewport.textContent = targetPage ? '저장된 HTML이 없습니다' : '이 분석본에 없는 화면'
      return
    }
    if (live) {
      select(targetPage,targetState)
      return
    }
    renderScreen(viewport,targetPage,targetState)
    const keys = new Set(marked)
    for (const el of viewport.querySelectorAll('[data-key]')) if (keys.has(el.dataset.key)) {
      el.style.outline = '3px solid #ec811d'
      el.style.outlineOffset = '-3px'
      el.dataset.changed = 'true'
    }
    scale()
  })
}
