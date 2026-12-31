// Run this function through Playwright MCP against the published offline board.
// It collects evidence from the rendered DOM. Review against the source separately.
export async function inspect(page, url, mobile) {
  await page.setViewportSize({ width: mobile ? 390 : 1440, height: mobile ? 844 : 900 })
  await page.goto(url)
  await page.click('#expand')
  await page.waitForFunction(() => document.querySelectorAll('.card').length > 0)
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  return await page.evaluate(() => {
    const b = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(document.querySelector('template').content.textContent), (s) => s.charCodeAt(0)),
      ),
    )
    const ids = new Map(
      Object.values(b)
        .filter(Array.isArray)
        .flat()
        .map((v) => [v.id, v]),
    )
    const cards = [...document.querySelectorAll('.card')]
    const mounts = cards.filter((c) => c.querySelector('.mount'))
    const pages = b.routes.map((r) => {
      let sc = b.screens.find((x) => x.routeRef === r.id)
      if (!sc) return [r.path, r.redirect ? 'redirect' : 'unresolved', r.redirect || r.reason]
      const card = cards.find((c) => c.dataset.id === (sc.defaultStateRef || sc.id))
      return [
        r.path,
        sc.status,
        sc.states.length,
        card?.querySelector('.mount') ? 'HTML' : card?.querySelector('.missing')?.textContent || 'absent',
      ]
    })
    const absent = [],
      clip = [],
      wide = [],
      unwired = [],
      missingRows = [],
      overlays = [],
      empty = [],
      controls = []
    for (let c of mounts) {
      let root = c.querySelector('.mount'),
        id = c.dataset.id,
        st = ids.get(id),
        rect = root.getBoundingClientRect()
      if (st.overlayRef) overlays.push(id)
      const nodes = [...root.querySelectorAll('[data-key]')]
      if (!nodes.length || !root.innerText.trim()) empty.push(id)
      if (root.scrollWidth > root.clientWidth + 1 || root.scrollHeight > root.clientHeight + 1)
        wide.push([id, root.scrollWidth, root.scrollHeight])
      for (let n of nodes) {
        const k = n.dataset.key,
          el = ids.get(k),
          nr = n.getBoundingClientRect()
        if (el.tag !== n.localName) absent.push([id, k, 'tag'])
        if (el.repeatRef) {
          const count = nodes.filter((o) => o.dataset.key === k).length
          if (count !== ids.get(el.repeatRef).data.length) missingRows.push([id, k, count])
        }
        const css = getComputedStyle(n)
        if (
          n.clientWidth &&
          n.scrollWidth > n.clientWidth + 3 &&
          css.overflowX === 'hidden' &&
          css.textOverflow !== 'ellipsis'
        )
          clip.push([id, k, 'width', n.scrollWidth - n.clientWidth])
        if (n.clientHeight && n.scrollHeight > n.clientHeight + 3 && css.overflowY === 'hidden')
          clip.push([id, k, 'height', n.scrollHeight - n.clientHeight])
        if (n.localName === 'button' && !el.actionRefs?.length) controls.push(k)
        if (
          el.actionRefs?.length &&
          (!st.overlayRef || n.closest('[data-key="' + st.overlayRef + '"]')) &&
          !b.transitions.some((t) => [t.from].flat().includes(id) && el.actionRefs.includes(t.actionRef))
        )
          unwired.push([id, k])
      }
      for (let t of b.transitions.filter((t) => [t.from].flat().includes(id)))
        if (!nodes.some((n) => n.dataset.key === ids.get(t.actionRef).elementRef)) absent.push([id, t.id])
    }
    return {
      pages,
      totalStates: mounts.length,
      overlays,
      empty,
      wide,
      clip,
      absent,
      missingRows,
      unwired,
      buttonsWithoutActions: [...new Set(controls)],
      documentOverflow: document.documentElement.scrollWidth > innerWidth,
    }
  })
}

export async function visibility(page, url, mobile) {
  await page.setViewportSize({ width: mobile ? 390 : 1440, height: mobile ? 844 : 900 })
  await page.goto(url)
  await page.click('#expand')
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  return await page.evaluate(() => {
    const b = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(document.querySelector('template').content.textContent), (x) => x.charCodeAt(0)),
      ),
    )
    const nodes = new Map(b.elements.map((n) => [n.id, n]))
    const acts = new Map(b.actions.map((n) => [n.id, n]))
    const unbound = [],
      hidden = [],
      missing = [],
      count = {},
      assets = [],
      rows = [],
      noBody = []
    for (const state of b.states) {
      const root = document.querySelector('.card[data-id="' + state.id + '"] .mount')
      if (!root) {
        noBody.push(state.id)
        continue
      }
      const all = [...root.querySelectorAll('[data-key]')],
        r = root.getBoundingClientRect()
      const visible = (e) => {
        let b = e.getBoundingClientRect()
        return (
          b.width > 0 &&
          b.height > 0 &&
          b.right > r.left &&
          b.left < r.right &&
          b.bottom > r.top &&
          b.top < r.bottom &&
          e.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        )
      }
      const body = all.find((e) => e.dataset.key === state.rootRef)
      const content =
        body &&
        [body, ...body.querySelectorAll('[data-key]')].filter(
          (e) =>
            visible(e) &&
            (['INPUT', 'IMG', 'TEXTAREA', 'SELECT'].includes(e.tagName) ||
              [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())),
        )
      if (!content?.length) noBody.push(state.id)
      count[state.id] = [
        all.length,
        content?.length || 0,
        root.querySelectorAll('[data-act]').length,
        root.querySelectorAll('[data-repeat]').length,
      ]
      for (const img of root.querySelectorAll('img'))
        if (!img.complete || !img.naturalWidth) assets.push([state.id, img.dataset.key])
      for (const el of all.filter((el) => el.dataset.repeat))
        if (el.innerText.includes('미확인') || el.innerText.includes('{{'))
          unbound.push([state.id, el.dataset.key])
      for (const t of b.transitions.filter((t) => [t.from].flat().includes(state.id) && t.binding)) {
        let els = all.filter((el) => el.dataset.key === acts.get(t.actionRef).elementRef)
        const bind = t.binding
        const n = b.samples
          .find((s) => s.id === bind.sampleRef)
          .data.findIndex((row) => String(row[bind.key]) === bind.value)
        const match = els.filter((e) =>
          e.closest('[data-repeat="' + bind.sampleRef + '"][data-row="' + n + '"]'),
        )
        if (!match.length) missing.push([state.id, t.id])
        else rows.push([state.id, t.id, n, match.length])
      }
      for (const n of root.querySelectorAll('[data-act]')) {
        if (state.overlayRef && !n.closest('[data-key="' + state.overlayRef + '"]')) continue
        if (
          !n.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
          !n.offsetHeight ||
          !n.offsetWidth
        )
          hidden.push([state.id, n.dataset.key])
      }
    }
    return {
      count,
      assets,
      unbound,
      hidden,
      noBody,
      missing,
      rows,
      edgeCount: document.querySelectorAll('#edges [data-transition]').length,
    }
  })
}
