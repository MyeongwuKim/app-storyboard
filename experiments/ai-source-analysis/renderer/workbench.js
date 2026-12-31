// 추가 도구는 현재 페이지와 캔버스를 공유한다. 보드 자체를 바꾸지 않고 결과만 표시한다.
function explorerContext() {
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob($('context').content.textContent), s => s.charCodeAt(0))))
}

function devPanel(id, title) {
  panel(title)
  pane.dataset.dev = id
  const root = add(facts, 'section', undefined, 'devPane')
  add(root, 'small', titleOf(page) + '  /  ' + pathOf(page), 'devPath')
  return root
}

function showChanges() {
  const root = devPanel('updates', '변경 및 갱신')
  const plan = explorerContext().plan
  const units = data.metadata.units || []
  add(root, 'h4', plan ? '최근 갱신' : '저장된 분석본')
  add(root, 'p', new Date(plan?.updated || data.metadata.finished).toLocaleString('ko-KR'))
  if (plan?.commit) add(root, 'div', (plan.branch || '분리된 HEAD') + ' · ' + plan.commit.slice(0, 10), 'code')
  if (!plan) add(root, 'p', '이 분석본에는 변경 이력이 없습니다. direct --watch로 다음 변경부터 추적할 수 있습니다.')
  if (plan) {
    const metrics = add(root, 'div', undefined, 'devCounts')
    for (const [key, label] of [['changes','파일 변경'],['affected','분석 단위'],['reuse','재사용']]) {
      const cell = add(metrics, 'div')
      add(cell, 'strong', plan[key].length)
      add(cell, 'small', label)
    }
    const kinds = {added:'추가', removed:'삭제', modified:'수정', renamed:'이름 변경'}
    for (const file of plan.changes)
      add(root, 'div', [kinds[file.kind], file.previous, file.file, file.design ? '디자인' : ''].filter(Boolean).join(' · '), 'code')
    add(root, 'h4', '영향 화면 ' + plan.pages.length)
    for (const id of plan.pages) {
      const screen = data.screens.find(s => s.id === id)
      if (screen) button(root, titleOf(screen), () => select(screen, get(screen.defaultStateRef)))
      else add(root, 'p', id + ' · 이전 분석본에만 있음')
    }
  }
  add(root, 'h4', '분석 단위 · ' + units.length)
  for (const unit of units) {
    const row = add(root, 'details')
    add(row, 'summary', unit.id + ' · ' + (plan ? plan.reuse.includes(unit.id) ? '재사용' : '반영' : '저장됨'))
    for (const file of unit.files) add(row, 'div', file, 'code')
  }
}

function setupWorkbench() {
  const trigger = $('develop'), list = $('devMenu')
  function toggle(open) {
    list.hidden = !open
    trigger.setAttribute('aria-expanded', String(open))
  }
  for (const [id, label, run] of [
    ['flow', '데이터 흐름', () => showDataFlow()],
    ['sim', '상태 시뮬레이터', () => showSimulator()],
    ['ask', '프로젝트 질문', () => showQuestions()],
    ['updates', '변경 및 갱신', showChanges],
  ]) {
    button(list, label, () => {toggle(false);run()}).id = 'dev-' + id
  }
  trigger.onclick = () => toggle(list.hidden)
  document.addEventListener('pointerdown', e => {
    if (!e.target.closest('#develop,#devMenu')) toggle(false)
  })
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !list.hidden) {toggle(false);trigger.focus()}
  })
  const grip = add(pane, 'div', undefined, 'devGrip')
  grip.setAttribute('role','separator')
  grip.setAttribute('aria-label', '상세 패널 너비')
  grip.setAttribute('aria-orientation','vertical')
  grip.onpointerdown = e => grip.setPointerCapture(e.pointerId)
  grip.onpointermove = e => {
    if (grip.hasPointerCapture(e.pointerId))
      pane.style.setProperty('--tool-width', Math.max(290, Math.min(innerWidth * .58, innerWidth - e.clientX)) + 'px')
  }
}
