/**
 * 뷰포트 안에서 보드 원점의 위치(x, y, 화면 px)와 배율을 관리한다.
 * 같은 프레임의 입력을 모아 보드를 그린 뒤 마지막 변경 원인을 뷰어에 알린다.
 */
function createCamera(view, paper, onChange) {
  let x = 0,
    y = 0,
    scale = 1
  let frame, reason, wheelZoom
  const limit = (value) => Math.max(0.005, Math.min(3, value))
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')

  function schedule(source) {
    reason = source
    if (!frame) frame = requestAnimationFrame(paint)
  }

  function paint() {
    frame = null
    // 눈금이 있는 휠은 목표 배율에 부드럽게 접근하고, 직접 움직이는 제스처는 즉시 따라간다.
    if (wheelZoom) {
      const { target, px, py } = wheelZoom
      const done = reducedMotion.matches || Math.abs(target / scale - 1) < 0.001
      anchor(done ? target : scale + (target - scale) * 0.42, px, py)
      if (done) wheelZoom = null
      else schedule('user')
    }
    paper.style.transform = `translate(${x}px, ${y}px) scale(${scale})`
    onChange(reason)
  }

  // 기준점 아래의 보드 좌표가 배율 제한에 걸려도 같은 화면 위치에 남도록 원점을 보정한다.
  function anchor(next, px, py) {
    const value = limit(next)
    x = px - (px - x) * (value / scale)
    y = py - (py - y) * (value / scale)
    scale = value
  }

  /** 지정한 화면 좌표(기본은 뷰포트 중앙)를 기준으로 확대한다. */
  function zoomTo(value, px = view.clientWidth / 2, py = view.clientHeight / 2) {
    wheelZoom = null
    anchor(value, px, py)
    schedule('program')
  }

  /** 보드 좌표를 뷰포트 중앙에 놓는다. 배율을 생략하면 현재 배율을 유지한다. */
  function center(worldX, worldY, value = scale) {
    wheelZoom = null
    scale = limit(value)
    x = view.clientWidth / 2 - worldX * scale
    y = view.clientHeight / 2 - worldY * scale
    schedule('program')
  }

  /** 화면 여백을 제외한 영역에 보드 사각형이 들어오도록 중앙에 맞춘다. */
  function fit(box, padding = 40, maxScale = 1) {
    const width = (view.clientWidth - 2 * padding) / box.width
    const height = (view.clientHeight - 2 * padding) / box.height
    center(box.x + box.width / 2, box.y + box.height / 2, Math.min(width, height, maxScale))
  }

  /** 배율과 관계없이 화면 px만큼 보드를 옮긴다. */
  function panBy(dx, dy) {
    wheelZoom = null
    x += dx
    y += dy
    schedule('program')
  }

  function local(event) {
    const rect = view.getBoundingClientRect()
    return { px: event.clientX - rect.left, py: event.clientY - rect.top }
  }

  // 내부 스크롤 끝에 닿은 뒤에도 남은 휠 관성으로 보드가 갑자기 확대되지 않게 한다.
  function scrolls(target, dx, dy) {
    const mount = target.closest('.mount')
    if (!mount) return false
    for (let el = target; el; el = el.parentElement) {
      const style = getComputedStyle(el)
      if (dy && el.scrollHeight > el.clientHeight && /auto|scroll/.test(style.overflowY)) return true
      if (dx && el.scrollWidth > el.clientWidth && /auto|scroll/.test(style.overflowX)) return true
      if (el === mount) break
    }
    return false
  }

  let space = false,
    spaceDragged = false
  let lastPan = -Infinity
  view.addEventListener(
    'wheel',
    (event) => {
      const { deltaMode, deltaX, deltaY, shiftKey, timeStamp } = event
      const pinch = event.ctrlKey || event.metaKey
      if (!pinch && !space && !shiftKey && scrolls(event.target, deltaX, deltaY)) return
      event.preventDefault()
      const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? view.clientHeight : 1
      // 기기 정보가 없어 작은 픽셀 이동이나 가로 이동으로 시작한 연속 입력을 트랙패드로 본다.
      const trackpad =
        !deltaMode &&
        (deltaX || Math.abs(deltaY) < 48 || !Number.isInteger(deltaY) || timeStamp - lastPan < 150)
      if (!pinch && (space || shiftKey || trackpad || !deltaY)) {
        if (!space && !shiftKey) lastPan = timeStamp
        wheelZoom = null
        x -= (shiftKey ? deltaX || deltaY : deltaX) * unit
        y -= shiftKey ? 0 : deltaY * unit
      } else {
        const { px, py } = local(event)
        const step = Math.max(-0.4, Math.min(0.4, -deltaY * unit * (pinch ? 0.01 : 0.002)))
        if (pinch) {
          wheelZoom = null
          anchor(scale * Math.exp(step), px, py)
        } else {
          const target = limit((wheelZoom?.target ?? scale) * Math.exp(step))
          wheelZoom = { target, px, py }
        }
      }
      schedule('user')
    },
    { passive: false },
  )

  const points = new Map()
  let grabbing = false,
    blockClick = false

  // Safari의 트랙패드는 Ctrl+wheel 대신 시작 시점 대비 누적 배율을 전달한다.
  let gestureScale
  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
    view.addEventListener(
      type,
      (event) => {
        event.preventDefault()
        if (type === 'gesturestart') gestureScale = event.scale
        if (type === 'gesturechange' && gestureScale && !points.size) {
          const { px, py } = local(event)
          wheelZoom = null
          anchor((scale * event.scale) / gestureScale, px, py)
          gestureScale = event.scale
          schedule('user')
        }
        if (type === 'gestureend') gestureScale = null
      },
      { passive: false },
    )
  }

  function grab() {
    grabbing = blockClick = true
    if (space) spaceDragged = true
    wheelZoom = null
    view.classList.add('grabbing')
    // 브라우저가 추적하는 실제 포인터만 뷰포트 밖에서도 계속 받을 수 있다.
    for (const point of points.values()) {
      if (point.isTrusted) view.setPointerCapture(point.pointerId)
    }
  }

  // 내부 스크롤 영역에서도 두 번째 손가락을 올리면 브라우저가 보드의 핀치를 가로채지 않게 한다.
  view.addEventListener(
    'touchstart',
    (event) => {
      if (event.touches.length > 1 && event.cancelable) event.preventDefault()
    },
    { passive: false },
  )

  view.addEventListener(
    'pointerdown',
    (event) => {
      const touch = event.pointerType === 'touch'
      if (!points.size) blockClick = false
      if (event.button !== 0 && event.button !== 1) return
      const interactive = event.target.closest('.card,.mount,.edge,button,input,textarea,a,[data-act]')
      if (!touch && !space && !event.button && interactive) return
      if (points.size >= 2) return
      points.set(event.pointerId, event)
      // 한 손가락은 탭과 내부 스크롤을 위해 이동을 확인할 때까지 원래 대상에 둔다.
      if (!touch || points.size === 2 || space) {
        event.preventDefault()
        grab()
      }
    },
    true,
  )

  view.addEventListener('pointermove', (event) => {
    const prev = points.get(event.pointerId)
    if (!prev) return
    const dx = event.clientX - prev.clientX,
      dy = event.clientY - prev.clientY
    if (!grabbing) {
      if (Math.hypot(dx, dy) < 5) return
      if (scrolls(prev.target, dx, dy)) {
        points.set(event.pointerId, event)
        return
      }
      grab()
    }
    event.preventDefault()
    const [a, b] = points.values()
    if (b) {
      // 먼저 이전 중점을 고정한 채 거리를 반영하고, 두 손가락의 새 중점까지 이동한다.
      const other = a === prev ? b : a
      const distance = (p) => Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY)
      const { px, py } = local(prev)
      const before = distance(prev)
      if (before > 0) {
        anchor(
          (scale * distance(event)) / before,
          px + (other.clientX - prev.clientX) / 2,
          py + (other.clientY - prev.clientY) / 2,
        )
      }
    }
    points.set(event.pointerId, event)
    x += dx / points.size
    y += dy / points.size
    schedule('user')
  })

  function release(id) {
    if (!points.delete(id)) return
    if (view.hasPointerCapture(id)) view.releasePointerCapture(id)
    if (!points.size) {
      grabbing = false
      view.classList.remove('grabbing')
    }
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    view.addEventListener(type, (event) => {
      if (type !== 'lostpointercapture' || event.target === view) release(event.pointerId)
    })
  }

  // 키보드로 누른 버튼은 허용하고 이동이나 글자 선택 끝에 생긴 클릭은 막는다.
  view.addEventListener(
    'click',
    (event) => {
      if (!event.detail) return
      const selection = window.getSelection()
      if (!blockClick && (selection.isCollapsed || !event.target.contains(selection.anchorNode))) return
      event.preventDefault()
      event.stopImmediatePropagation()
    },
    true,
  )

  function reset() {
    space = false
    gestureScale = null
    view.classList.remove('space')
    for (const id of points.keys()) release(id)
  }
  window.addEventListener('blur', reset)
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && grabbing) {
        event.stopImmediatePropagation()
        reset()
        return
      }
      if (event.code !== 'Space' || event.ctrlKey || event.metaKey || event.altKey) return
      if (event.target.isContentEditable || event.target.closest?.('input,textarea,select')) return
      if (!event.target.closest?.('button,summary')) event.preventDefault()
      if (!space) spaceDragged = false
      space = true
      view.classList.add('space')
    },
    true,
  )
  document.addEventListener('keyup', (event) => {
    if (event.code !== 'Space' || !space) return
    if (spaceDragged) event.preventDefault()
    view.classList.remove('space')
    space = false
  })

  return {
    get x() {
      return x
    },
    get y() {
      return y
    },
    get scale() {
      return scale
    },
    zoomTo,
    center,
    fit,
    panBy,
  }
}
