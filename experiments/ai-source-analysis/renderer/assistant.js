// 질문과 답은 현재 문서 메모리 안에서만 유지한다. 다른 화면의 선택을 재사용하지 않는다.
const recentQuestions = new Map()
function followEvidence(item) {
  const target = get(item.screenRef) || page
  const state = get(item.stateRef) || (target === page ? current : get(target.defaultStateRef))
  if (item.actionRef) mode = 'linked'
  else if (item.componentRef || item.dependencyRef) mode = 'focus'
  select(target, state)
  if (item.dependencyRef) return showDataFlow(item.dependencyRef)
  if (item.componentRef) {
    const row = [...facts.querySelectorAll('[data-component-id]')].find(el => el.dataset.componentId === item.componentRef)
    if (row) row.click()
    else showDataFlow(item.componentRef)
  } else if (item.actionRef) {
    const transition = get(item.transitionRef)
    if (transition && [transition.from].flat().includes(state?.id)) inspectAction(transition, state)
    const action = get(item.actionRef)
    const el = [...(cardMap.get(state?.id)?.querySelectorAll('[data-key]') || [])].find(node => node.dataset.key === action.elementRef)
    if (el) el.animate([{ outline:'3px solid #0e9384' },{ outline:'3px solid transparent' }], 2300)
  }
}

function showQuestions(recall) {
  const component = facts.querySelector('[data-component-id][aria-current]')?.dataset.componentId
  const root = devPanel('ask', '프로젝트 질문')
  const scope = add(root, 'select')
  scope.setAttribute('aria-label', '질문 대상')
  scope.add(new Option('현재 화면 · ' + (current?.name || titleOf(page)), ''))
  const components = descendants(page.componentRef)
  for (const id of layerBindings(cardMap.get(current?.id)?.querySelector('.mount')).instances.keys()) components.add(id)
  for (const id of components) scope.add(new Option('컴포넌트 · ' + get(id).name, id))
  const actions = new Set(data.transitions.filter(t => [t.from].flat().includes(current?.id)).map(t => t.actionRef))
  for (const id of actions) scope.add(new Option('동작 · ' + get(id).label, id))
  if (component) scope.value = component
  const input = add(root,'textarea')
  input.id = 'askText'
  input.placeholder = '이 화면은 어떤 API를 사용해?'
  input.maxLength = 500
  input.rows = 2
  const controls = add(root,'div',undefined,'askControls')
  for (const [label,question] of [['API','사용하는 API'],['Props','Props는 어디서 전달돼?'],['버튼','버튼의 목적지는?'],['팝업','팝업이 열리는 조건은?'],['영향','변경하면 영향을 받는 화면은?']])
    button(controls, label, () => {input.value = question;run()})
  const local = button(root, '저장된 근거 찾기', () => run(), 'jump')
  local.id = 'askLocal'
  const online = explorerContext().ai && location.protocol === 'http:'
  const notice = add(root, 'small', online ? '추가 해석을 선택할 때만 질문과 관련 근거 최대 8개를 Codex에 보냅니다. 개인정보는 입력하지 마세요.' : '로컬 조회 · AI 해석은 explore --ai에서만 사용할 수 있습니다.')
  const history = add(root, 'details')
  const out = add(root, 'div')
  function run() {
    const question = input.value.trim()
    if (!question) return input.focus()
    const ctx = {question, screenRef:page.id, stateRef:current?.id, componentRef:components.has(scope.value) ? scope.value : undefined, actionRef:actions.has(scope.value) ? scope.value : undefined}
    const key = JSON.stringify(ctx)
    const result = recentQuestions.get(key) || {ctx, answer:answerBoard(data, ctx)}
    recentQuestions.set(key,result)
    if (recentQuestions.size > 12) recentQuestions.delete(recentQuestions.keys().next().value)
    recent()
    const {answer} = result
    out.replaceChildren()
    add(out,'h4',answer.summary)
    const extra = add(out,'p',result.text || '')
    const ask = button(out,'Codex로 추가 해석',async () => {
      if (question !== input.value.trim()) return
      ask.disabled = true
      extra.textContent = '근거 검토 중…'
      try {
        const response = await fetch('./explain',{method:'POST',headers:{'Content-Type':'application/json','X-Storyboard':'explain'},body:key})
        if (!response.ok) throw Error()
        result.text = 'AI 추론 · ' + (await response.json()).text
        extra.textContent = result.text
      } catch {
        extra.textContent = '해석할 수 없습니다. 민감한 입력, 호출 한도 또는 Codex 연결을 확인하세요.'
      } finally { ask.disabled = Boolean(result.text) }
    })
    ask.id = 'askAI'
    ask.disabled = !online || !answer.items.length || Boolean(result.text)
    for (const item of answer.items) {
      const fact = add(out,'section',undefined,'askFact')
      add(fact,'small',({source:'소스 근거',unknown:'미확인',inferred:'추론'})[item.status])
      add(fact,'p',item.label)
      button(fact,item.actionRef ? '사용자 흐름 →' : item.dependencyRef ? '데이터 흐름 →' : item.componentRef ? '컴포넌트 →' : '화면 →', () => followEvidence(item))
      references(fact,item.sourceRefs)
    }
  }
  scope.onchange = input.oninput = () => out.replaceChildren()
  notice.style.display = 'block'
  if (recall) {
    input.value = recall.question
    scope.value = recall.componentRef || recall.actionRef || ''
    run()
  } else if (recentQuestions.size) recent()
  function recent() {
    history.replaceChildren()
    history.open = false
    const prior = [...recentQuestions.values()].reverse()
    add(history,'summary','최근 질문 ' + prior.length)
    for (const {ctx} of prior) button(history,titleOf(get(ctx.screenRef)) + ' · ' + ctx.question, () => {
      select(get(ctx.screenRef),get(ctx.stateRef))
      showQuestions(ctx)
    })
    button(history, '기록 비우기', () => {recentQuestions.clear();showQuestions()})
  }
}
