// 상태는 실제로 저장된 HTML 루트만 사용한다. 선택한 조건과 일치하는 대상이 여러 개면 사용자가 고른다.
function showSimulator(previous) {
  const root = devPanel('sim', '상태 시뮬레이터')
  const variants = page.states.map(get)
  const base = get(page.defaultStateRef)
  add(root, 'p', '소스 기반 예시 · 인증, 저장, 외부 요청 없이 화면만 바뀝니다.', 'simInfo')
  if (!current || !base) return add(root, 'p', '표시 가능한 상태가 없습니다. ' + (page.reason || '구조만 확인'))
  if (mode === 'structure') {
    mode = 'board'
    draw()
  }
  const selectBox = (label, id, chosen) => {
    const caption = add(root, 'label', label, 'simCaption')
    const box = add(caption, 'select')
    box.id = id
    for (const s of variants) {
      const duplicate = variants.some(v => v !== s && v.name === s.name)
      add(box, 'option', (s.overlayRef ? '팝업 · ' : '') + s.name + (duplicate ? ' · ' + s.id : '')).value = s.id
    }
    box.value = chosen.id
    return box
  }
  const state = selectBox('현재 화면 · ' + variants.length + '가지', 'simState', current)
  state.onchange = () => select(page, get(state.value))
  const before = selectBox('비교 기준', 'simBefore', previous?.screenRef === page.id ? previous : base)
  const buttons = add(root, 'div', undefined, 'simRow')
  const compare = button(buttons, '나란히 비교', () => compareStates(get(before.value), current))
  compare.id = 'simCompare'
  button(buttons, '초기화', () => select(page, base)).id = 'simReset'
  const sync = () => { compare.disabled = before.value === current.id }
  before.onchange = sync
  sync()
  add(root, 'h4', '현재 조건 · ' + (statuses[current.status] || current.status))
  add(root, 'p', current.condition || '기록된 조건 없음')
  if (current.reason) add(root,'p',current.reason)
  const actions = add(root, 'div')
  const match = (key,value) => {
    const candidates = variants.filter(s => s.controls && Object.hasOwn(s.controls,key) && s.controls[key] === value)
    if (candidates.length === 1) return select(page, candidates[0])
    actions.replaceChildren()
    add(actions, 'p', candidates.length ? '가능한 예시를 고르세요.' : '해당 값으로 기록한 화면이 없습니다.')
    for (const candidate of candidates) button(actions,candidate.name,()=>select(page,candidate))
  }
  for (const [key,value] of Object.entries(current.controls || {})) {
    const values = [...new Set(variants.filter(s => Object.hasOwn(s.controls || {}, key)).map(s => s.controls[key]))]
    const label = add(root, 'label', key, 'simCaption')
    if (typeof value === 'boolean' && values.every(v=>typeof v === 'boolean')) {
      const check = add(label,'input')
      check.type = 'checkbox'
      check.checked = value
      check.disabled = values.length === 1
      check.dataset.control = key
      check.onchange = () => { match(key,check.checked);check.checked = value }
    } else if (values.includes('') || typeof value === 'number') {
      const box = add(label,'input')
      box.value = value
      box.autocomplete = 'off'
      box.dataset.control = key
      const apply = () => match(key,values.find(v => String(v) === box.value))
      box.onkeydown = e => { if(e.key === 'Enter') apply() }
      add(root,'small','저장값 · ' + values.map(v=>JSON.stringify(v)).join(', '))
      button(root,'입력 예시 적용',apply)
    } else {
      const box = add(label,'select')
      box.dataset.control = key
      values.forEach((v,i)=>{add(box,'option',String(v)).value=i})
      box.value = values.indexOf(value)
      box.onchange = () => { match(key,values[box.value]);box.value = values.indexOf(value) }
    }
  }
  if (!current.controls) add(root,'small','개별 변수 값이 없는 분석본입니다. 저장된 상태와 동작만 선택할 수 있습니다.')
  const steps = flows(current.id).filter(t=>t.to && t.to !== current.id && get(t.to).screenRef === page.id)
  if (steps.length) add(root,'h4','이 화면에서 가능한 변화')
  for (const t of steps) {
    const a = get(t.actionRef)
    const btn = button(root, a.label + ' → ' + get(t.to).name, () => simulate(t))
    btn.disabled = inactive(get(a.elementRef)) || t.status === 'unknown'
    add(btn,'small',[statuses[t.status],t.condition||a.condition].filter(Boolean).join(' · '))
  }
  const source = add(root,'details')
  add(source,'summary','상태 소스 근거')
  references(source,current.sourceRefs)
  centerSelected()
}

// 원본 프레임과 에셋을 그대로 쓰되 비교용 복제에서는 버튼·입력을 실행하지 않는다.
function compareStates(a,b) {
  const dlg = add(document.body,'dialog')
  dlg.id='simDialog'
  dlg.style.maxWidth = 'min(96vw,' + (2 * project.width + 52) + 'px)'
  const head = add(dlg,'header')
  add(head,'strong',titleOf(page) + ' · 예시 비교')
  button(head,'닫기',()=>dlg.close()).id='simClose'
  const grid = add(dlg,'div',undefined,'simGrid')
  for (const s of [a,b]) {
    const cell = add(grid,'section')
    cell.dataset.previewId = s.id
    add(cell,'h3',s.name)
    const viewport = add(cell,'div',undefined,'simWindow')
    viewport.inert = true
    renderScreen(viewport,page,s)
  }
  dlg.showModal()
  const resize = new ResizeObserver(() => {
    for (const el of grid.querySelectorAll('.simWindow')) {
      const factor = Math.min(el.parentElement.clientWidth / project.width, (innerHeight * .73)/project.height,1)
      el.style.marginInline = 'auto'
      el.style.width = project.width * factor + 'px'
      el.style.height = project.height * factor + 'px'
      el.firstElementChild.style.transform = 'scale(' + factor + ')'
    }
  })
  resize.observe(grid)
  dlg.onclose = () => {resize.disconnect();dlg.remove()}
}
