// 원본 핸들러나 조건 문장을 실행하지 않고 저장된 이벤트와 입력 예시만 사용한다.
function triggerOf(id) {
  return get(id).trigger.toLowerCase().replace(/^on/, '').replace(/[\s:._-]+/g, '')
}
const doubleTrigger = id => /^(doubleclick|dblclick)$/.test(triggerOf(id))
const editTrigger = id => /^(?:on)?(?:input|change)(?:$|\s*\/)/i.test(get(id).trigger.trim())
const fieldSelector = 'input,textarea,select'
let labelSerial = 0

// 여러 카드에 같은 원본 id가 있어도 다른 카드의 컨트롤을 활성화하지 않는다.
function connectFields(root) {
  const targets = new Map()
  for (const el of root.querySelectorAll(fieldSelector)) {
    const key = get(el.dataset.key)?.props?.id
    if (key) targets.set(key, targets.has(key) ? null : el)
  }
  for (const label of root.querySelectorAll('label')) {
    const el = targets.get(get(label.dataset.key)?.props?.htmlFor)
    if (!el) continue
    if (!el.id) el.id = 'board-field-' + ++labelSerial
    label.htmlFor = el.id
  }
}

function prepareField(el, e, bind) {
  el.autocomplete = 'off'
  const locked = bind(String(e.props?.readOnly ?? e.props?.readonly ?? 'false')) !== 'false'
  if (el.type === 'checkbox' || el.type === 'radio') {
    el.checked = bind(e.props?.checked ?? '') === 'true'
    el.readOnly = locked
    return
  }
  if (e.tag === 'textarea' && e.attrs?.value !== undefined) el.defaultValue = bind(e.attrs.value)
  if (e.tag === 'select') {
    if (e.attrs?.value !== undefined) el.value = bind(e.attrs.value)
    if (locked) el.disabled = true
    return
  }
  // 인증 및 파일 입력은 수집하지 않는다. 편집 가능한 예시는 이 DOM 안에만 머문다.
  el.readOnly = locked || !['text','search','textarea','number','tel','url','email'].includes(el.type) ||
    !e.actionRefs?.some(editTrigger)
}

function matchingField(root, el, transition) {
  const source = get(el.dataset.key)
  const candidates = [...root.querySelectorAll(fieldSelector)].filter(other => {
    const e = get(other.dataset.key)
    return other.type === el.type && e.componentRef === source.componentRef &&
      e.visual?.classes === source.visual?.classes && e.props?.id === source.props?.id &&
      bound(transition, other)
  })
  return candidates.length === 1 ? candidates[0] : null
}

// 중간 입력은 DOM에서 유지한다. 커밋 시 같은 필드의 값과 행이 일치하는 초안만 후속 이벤트에 넘긴다.
function inputStep(state, el) {
  const edits = get(el.dataset.key).actionRefs.filter(editTrigger)
  const matches = []
  for (const t of flows(state.id)) {
    if (!edits.includes(t.actionRef) || t.status !== 'source' || !t.to || !bound(t, el)) continue
    const next = destination(t)
    if (next.screenRef !== state.screenRef || next === state) continue
    if (devices && next.availableOn && !next.availableOn.includes(deviceMenu.value)) continue
    if (matchingField(el.closest('.mount'), el, t) !== el) continue
    const preview = document.createElement('div')
    renderScreen(preview, get(next.screenRef), next)
    const field = matchingField(preview, el, t)
    if (field && field.value === el.value && !field.disabled) matches.push({t, field, next})
  }
  return matches.length === 1 ? matches[0] : null
}

// 편집 진입 시 계속 보이는 입력란은 제외한다. 다른 카드나 미리보기의 포커스를 가져오지 않는다.
let restoringFocus = false
function focusEditor(transition, previous, next) {
  if (!previous || !next || previous === next || !next.offsetWidth) return
  const inputs = [...next.querySelectorAll(fieldSelector)].filter(el => {
    const field = get(el.dataset.key)
    if (field?.props?.autoFocus !== 'true' || el.disabled || el.readOnly || !bound(transition, el)) return false
    if (!el.offsetWidth || !el.offsetHeight || getComputedStyle(el).visibility !== 'visible') return false
    return ![...previous.querySelectorAll(fieldSelector)].some(old => {
      const prior = get(old.dataset.key)
      return prior.id === field.id || (prior.componentRef === field.componentRef &&
        prior.props?.id === field.props?.id && prior.visual?.classes === field.visual?.classes &&
        old.type === el.type && bound(transition, old))
    })
  })
  if (inputs.length !== 1) return
  restoringFocus = true
  try {
    inputs[0].focus({preventScroll:true})
  } finally {
    restoringFocus = false
  }
}

function wireFields(root, screen, state) {
  connectFields(root)
  const picking = () => mode === 'focus' && pickingLayers && pane.dataset.dev !== 'sim'
  const busy = new WeakSet()
  const pending = new WeakSet()
  let decision
  function rememberDecision() {
    decision = !pane.hidden && facts.querySelector('button.jump')
  }
  function dispatch(event, trigger) {
    const el = event.target
    if (restoringFocus || !root.isConnected || busy.has(el) || picking() || el.disabled || !el.matches(fieldSelector)) return
    const e = get(el.dataset.key)
    if (!e.actionRefs || el.readOnly) return
    let field = el, from = state
    const changed = pending.has(el) && el.value !== el.defaultValue
    const commit = trigger !== 'change'
    if (changed) {
      const step = inputStep(state, el)
      if (!step) {
        if (commit || el.tagName === 'SELECT') notify('이 입력값의 결과는 분석되지 않았습니다.')
        return
      }
      if (!commit) {
        // 값이 같아도 권한 등 별도 실행 조건을 텍스트로 판정하지 않는다.
        if (get(step.t.actionRef).condition || (step.t.condition && step.t.condition !== el.value)) {
          choose(screen, state)
          inspectAction(step.t, state)
          rememberDecision()
          return
        }
        busy.add(el)
        const focused = document.activeElement === el
        simulate(step.t)
        busy.delete(el)
        if (focused) {
          const card = cardMap.get(step.next.id)
          if (card) matchingField(card.querySelector('.mount'), el, step.t)?.focus({preventScroll:true})
        }
        return
      }
      if (step.field.readOnly || get(step.t.actionRef).condition) {
        notify('입력 조건을 확인할 수 없어 후속 동작을 실행하지 않았습니다.')
        return
      }
      field = step.field
      from = step.next
    }
    const node = get(field.dataset.key)
    const refs = node.actionRefs?.filter(id => {
      const type = triggerOf(id)
      return type === trigger || (trigger === 'keydownenter' && ['submit','enter'].includes(type)) ||
        (trigger === 'keydownescape' && type === 'escape')
    })
    if (!refs?.length) return
    if (event.type.startsWith('key')) {
      event.preventDefault()
      event.stopPropagation()
    }
    const options = flows(from.id).filter(t => refs.includes(t.actionRef) && bound(t, field))
    if (trigger === 'blur' && options.length === 1 && options[0].to === state.id && !changed) return
    if (!options.length) return notify('현재 상태에서 확인된 후속 동작이 없습니다.')
    busy.add(el)
    try {
      choose(screen, state)
      activate({...node, actionRefs: refs}, from, field)
      rememberDecision()
    } finally {
      busy.delete(el)
    }
  }
  root.oninput = event => {
    const el = event.target
    if (el.readOnly || el.disabled || !el.matches(fieldSelector) || /^(checkbox|radio)$/.test(el.type)) return
    if (decision?.isConnected) {
      facts.replaceChildren()
      closePanel()
    }
    pending.add(el)
    const refs = get(el.dataset.key).actionRefs || []
    if (!event.isComposing && refs.some(editTrigger) &&
        !refs.some(id => /^(key|enter|submit|blur)/.test(triggerOf(id)))) dispatch(event, 'change')
  }
  root.addEventListener('focusin', event => dispatch(event, 'focus'))
  root.addEventListener('focusout', event => {
    // Enter 확인 패널을 눌렀을 때 별도의 blur 저장으로 제출 결과를 덮지 않는다.
    if (!decision?.isConnected || !pane.contains(event.relatedTarget)) dispatch(event, 'blur')
  })
  root.onkeydown = root.onkeyup = event => {
    if (event.repeat || event.isComposing || !['Enter','Escape'].includes(event.key)) return
    dispatch(event, event.type + event.key.toLowerCase())
  }
  root.ondblclick = event => {
    if (picking()) return
    const el = event.target.closest('[data-act]')
    if (!el || el.disabled) return
    const e = get(el.dataset.key)
    const refs = e.actionRefs.filter(doubleTrigger)
    if (!refs.length) return
    event.preventDefault()
    choose(screen, state)
    activate({...e, actionRefs: refs}, state, el)
  }
}
