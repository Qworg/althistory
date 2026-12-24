import { test, expect, type Page } from '@playwright/test'

/**
 * The GitHub Pages demo: the real frontend, with its API answered in the
 * browser from a recording of the real backend (frontend/src/demo).
 */

const COUNTS = '19 events · 4 arcs · 24 links'

/** Fails the test on any request that leaves the page's own origin. */
function forbidNetwork(page: Page, baseURL: string): string[] {
  const outside: string[] = []
  page.on('request', (request) => {
    const url = request.url()
    if (!url.startsWith(baseURL) && !url.startsWith('data:')) outside.push(url)
  })
  return outside
}

test('boots with the seeded history and nothing leaves the page', async ({ page, baseURL }) => {
  const outside = forbidNetwork(page, baseURL!)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))

  await page.goto('./')
  await expect(page.getByRole('region', { name: 'About this demo' })).toBeVisible()
  await expect(page.getByText(COUNTS)).toBeVisible()
  await expect(page.locator('g[data-timeline-mark="event"]')).toHaveCount(19)

  for (const view of ['causal-graph', 'actor-perspective', 'timeline']) {
    await page.goto(`./#/${view}`)
    await expect(page.getByRole('main')).toBeVisible()
  }
  await expect(page.getByText(COUNTS)).toBeVisible()
  expect(outside).toEqual([])
  expect(errors).toEqual([])
})

test('an edit lasts for the tab, and Start over undoes it', async ({ page }) => {
  await page.goto('./')
  await expect(page.getByText(COUNTS)).toBeVisible()

  await page.getByRole('button', { name: 'Create Event' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel(/Description/).fill('The engines reach Calcutta')
  await dialog.getByLabel(/Actor/).fill('East India Company')
  await dialog.getByLabel(/Target/).fill('Calcutta')
  await dialog.getByLabel(/^Date/).fill('1857-03-01 09:00')
  await dialog.getByRole('button', { name: 'Create Event' }).click()
  await expect(dialog).toHaveCount(0)

  await expect(page.getByText('20 events · 4 arcs · 24 links')).toBeVisible()
  await expect(page.locator('g[data-timeline-mark="event"][aria-label*="The engines reach Calcutta"]')).toBeVisible()

  await page.reload()
  await expect(page.getByText('20 events · 4 arcs · 24 links')).toBeVisible()

  // Start over is a fresh visit from the landing page: the edit is gone, and
  // the demo opens on the branch.
  await page.getByRole('button', { name: 'Start over' }).click()
  await expect(page.getByText('21 events · 4 arcs · 25 links')).toBeVisible()
  await expect(page.locator('g[data-timeline-mark="event"][aria-label*="The engines reach Calcutta"]')).toHaveCount(0)
})

test('the landing page link opens on the branch', async ({ page }) => {
  await page.goto('./?start=branch')
  await expect(page.getByText('21 events · 4 arcs · 25 links')).toBeVisible()
  await expect(page.getByText(/Branch of\s*The Engine Age/)).toBeVisible()
  // The parameter is consumed, so a reload keeps whatever the visitor chose.
  expect(new URL(page.url()).searchParams.has('start')).toBe(false)
})

test('a link from the landing page can open a view of the branch', async ({ page }) => {
  await page.goto('./?start=branch#/causal-graph')
  await expect(page).toHaveURL(/#\/causal-graph$/)
  await expect(page.getByRole('main')).toBeVisible()
  await page.goto('./#/timeline')
  await expect(page.getByText('21 events · 4 arcs · 25 links')).toBeVisible()
})

test('a link can switch graphs in a tab that already has edits', async ({ page }) => {
  await page.goto('./?start=branch')
  await expect(page.getByText('21 events · 4 arcs · 25 links')).toBeVisible()
  await page.goto('./?start=main')
  await expect(page.getByText(COUNTS)).toBeVisible()
})

/** The timeline's zoom and its canvas's width, once two frames pass without either changing. */
async function settledTimelineView(page: Page): Promise<{ width: number; k: number }> {
  const read = () =>
    page.evaluate(() => {
      const svg = document.querySelector('svg[data-timeline-canvas]') as (SVGSVGElement & { __zoom?: { k: number } }) | null
      return { width: svg?.getBoundingClientRect().width ?? 0, k: svg?.__zoom?.k ?? 1 }
    })
  const frames = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  let view = await read()
  await expect.poll(async () => {
    const before = JSON.stringify(view)
    await frames()
    view = await read()
    return view.width > 0 && before === JSON.stringify(view)
  }).toBe(true)
  return view
}

// #142: the opening zoom is for phones and touch screens. At 1280 px the
// sidebar and the inspector leave the canvas under 600 px, and The Engine Age
// opened at 1.685x on a desktop.
test('on a desktop with both side panels open, the history opens whole', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()
  await page.goto('./?start=main')
  await expect(page.getByText(COUNTS)).toBeVisible()
  await expect(page.locator('g[data-timeline-mark="event"]')).toHaveCount(19)
  const view = await settledTimelineView(page)
  // The narrow canvas that used to count as a phone's.
  expect(view.width).toBeLessThan(600)
  expect(view.k).toBe(1)
  await context.close()
})

/**
 * The zoom a phone opens at: a touch target (44 px) per event of the extent,
 * on the plot of the canvas as measured (the canvas less its 56 + 16 px
 * margins), never past 20x. Not the 800 px placeholder the view renders at
 * before it has measured its card (#142 review).
 */
function touchTargetZoom(eventCount: number, canvasWidth: number): number {
  return Math.min(20, (eventCount * 44) / (canvasWidth - 72))
}

test('on a phone, the history opens at a touch target per event', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const phone = await context.newPage()
  await phone.goto('./?start=main')
  await expect(phone.getByText(/19 events/).first()).toBeVisible()
  const view = await settledTimelineView(phone)
  expect(view.width).toBeLessThan(390)
  expect(view.k).toBeGreaterThan(1.2)
  expect(view.k).toBeCloseTo(touchTargetZoom(19, view.width), 2)
  await context.close()
})

test('on a phone, a branch opens at its divergence', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const phone = await context.newPage()
  await phone.goto('./?start=branch')
  await expect(phone.getByText(/21 events/).first()).toBeVisible()
  // A touch target per event of the extent: the branch's 21 and the 19 of
  // the history it came from, drawn as its baseline.
  const view = await settledTimelineView(phone)
  expect(view.k).toBeCloseTo(touchTargetZoom(40, view.width), 2)
  // The divergence (12 Jul 1860) is on screen, and the first event (1834) is not.
  const inView = async (label: RegExp) => {
    const box = await phone.locator('g[data-timeline-mark="event"]').evaluateAll(
      (marks, source) => {
        const pattern = new RegExp(source)
        const mark = marks.find((m) => pattern.test(m.getAttribute('aria-label') ?? ''))
        if (!mark) return null
        const r = mark.getBoundingClientRect()
        return { left: r.left, right: r.right }
      },
      label.source
    )
    return box !== null && box.right > 0 && box.left < 390
  }
  await expect.poll(() => inView(/Parliament bans/)).toBe(true)
  expect(await inView(/Babbage completes the full design/)).toBe(false)
  await context.close()
})

// #128: the wheel zooms about the pointer, so a mark under it stays under it
// (it drifted by the plot's left margin, a little more at every step).
async function expectWheelAnchors(page: Page, markSelector: string): Promise<void> {
  const marks = page.locator(markSelector)
  await expect(marks.first()).toBeVisible()
  const frames = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  // The canvas is measured after it mounts, and on a phone it then opens zoomed in: wait for the view to settle.
  const view = () =>
    page.evaluate((selector) => {
      const svg = document.querySelector(selector)?.closest('svg') as (SVGSVGElement & { __zoom?: { k: number; x: number } }) | null
      return `${svg?.getBoundingClientRect().width} ${svg?.__zoom?.k} ${svg?.__zoom?.x}`
    }, markSelector)
  await expect.poll(async () => {
    const before = await view()
    await frames()
    return before === (await view())
  }).toBe(true)

  // The view's zoom and where a mark is drawn, read together.
  const read = (label: string) =>
    page.evaluate(
      ([selector, label]) => {
        const all = [...document.querySelectorAll(selector)]
        const svg = all[0]?.closest('svg') as (SVGSVGElement & { __zoom?: { k: number } }) | null
        const mark = all.find((m) => m.getAttribute('aria-label') === label)
        const shape = mark?.querySelector('circle, rect, path') ?? mark
        const box = shape?.getBoundingClientRect()
        return { k: svg?.__zoom?.k ?? 1, x: box ? box.left + box.width / 2 : null, y: box ? box.top + box.height / 2 : null }
      },
      [markSelector, label] as const
    )

  // A mark in the middle of those on screen.
  const label = await marks.evaluateAll((all) => {
    const svg = all[0]!.closest('svg')!.getBoundingClientRect()
    const shown = all
      .map((m) => ({ label: m.getAttribute('aria-label') ?? '', x: m.getBoundingClientRect().left }))
      .filter((m) => m.x > svg.left + 20 && m.x < svg.right - 20)
      .sort((a, b) => a.x - b.x)
    return shown[Math.floor(shown.length / 2)]!.label
  })
  const start = await read(label)
  expect(start.x).not.toBeNull()
  await page.mouse.move(start.x!, start.y!)

  let k = start.k
  for (const deltaY of [-100, -100, -100, -100, -300, 300, 100, 100, 100, 100]) {
    await page.mouse.wheel(0, deltaY)
    await expect.poll(async () => (await read(label)).k).not.toBe(k)
    // d3 holds the new zoom at once; the marks are drawn on React's next render.
    await frames()
    const now = await read(label)
    k = now.k
    expect(now.x, `after a wheel of ${deltaY} (zoom ${k.toFixed(2)})`).not.toBeNull()
    expect(Math.abs(now.x! - start.x!), `after a wheel of ${deltaY} (zoom ${k.toFixed(2)})`).toBeLessThanOrEqual(2)
  }
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`the wheel zooms about the pointer, at ${viewport.width} px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport })
    const page = await context.newPage()
    await page.goto('./')
    await expect(page.getByText(COUNTS)).toBeVisible()
    await expectWheelAnchors(page, 'g[data-timeline-mark="event"]')
    await context.close()
  })
}

test('the wheel zooms the actor perspective about the pointer', async ({ page }) => {
  await page.goto('./#/actor-perspective?actor=Parliament')
  await expectWheelAnchors(page, '.actor-event[data-event-id]')
})

test('a link can open the demo on one event, selected', async ({ page }) => {
  // The landing page's hero cards link this way.
  await page.goto('./?start=main#/timeline?event=event_noteg')
  const inspector = page.getByRole('region', { name: 'Selection inspector' })
  await expect(inspector).toContainText('Ada Lovelace publishes Note G')
  await expect(page).toHaveURL(/#\/timeline$/)
})

test('forks the history in the browser', async ({ page }) => {
  const refused = unanswered(page)
  await page.goto('./')
  await expect(page.getByText(COUNTS)).toBeVisible()

  await page.getByRole('button', { name: 'Graph', exact: true }).first().click()
  await page.getByRole('menuitem', { name: /^Branch or copy/ }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Branch name').fill('The Engine Stays Secret')
  await dialog.getByRole('button', { name: 'Create branch' }).click()
  await dialog.getByRole('button', { name: 'Switch to branch' }).click()
  await expect(page.getByText(/Branch of\s*The Engine Age/)).toBeVisible()
  await expect(page.getByText(COUNTS)).toBeVisible()

  // Change the branch, and it diverges from the history it came from.
  await page.getByRole('button', { name: 'Create Event' }).click()
  const create = page.getByRole('dialog')
  await create.getByLabel(/Description/).fill('Babbage burns the plans')
  await create.getByLabel(/Actor/).fill('Charles Babbage')
  await create.getByLabel(/Target/).fill('Analytical Engine')
  await create.getByLabel(/^Date/).fill('1842-02-01 09:00')
  await create.getByRole('button', { name: 'Create Event' }).click()
  await expect(page.getByText('20 events · 4 arcs · 24 links')).toBeVisible()
  await expect(page.getByText(/diverges/).first()).toBeVisible()
  // It reads the history it came from at its branch point, which the demo holds (#149).
  expect(refused).toEqual([])
})

test('switches to the branch', async ({ page }) => {
  await page.goto('./')
  await expect(page.getByText(COUNTS)).toBeVisible()
  await page.getByRole('button', { name: /The Engine Age/ }).first().click()
  await page.getByText('Clerks Prevail').first().click()
  await expect(page.getByText('21 events · 4 arcs · 25 links')).toBeVisible()
  await expect(page.getByText(/Branch of\s*The Engine Age/)).toBeVisible()
})

/**
 * Every failed read of a graph at a version (`GET /graphs/:id/data`, how the
 * app reads a branch's parent at its branch point). The demo's answers never
 * reach the network, so a failure is seen in the API client's console log, as
 * "API Error: {url: /graphs/…/data, …, status: 405, …}": any 4xx or 5xx, so a
 * 404 or a 400 fails the test as the 405 did.
 */
function unanswered(page: Page): string[] {
  const refused: string[] = []
  page.on('console', (message) => {
    const text = message.text()
    if (message.type() !== 'error' || !text.startsWith('API Error')) return
    if (/url: \/graphs\/[^/,\s]+\/data\b/.test(text) && /status: [45]\d\d\b/.test(text)) refused.push(text)
  })
  return refused
}

// #149: a branch reads its parent at its branch point (`GET /graphs/:id/data?version=`).
test('opening a branch asks nothing the demo cannot answer', async ({ page }) => {
  const refused = unanswered(page)
  await page.goto('./?start=branch')
  await expect(page.getByText('21 events · 4 arcs · 25 links')).toBeVisible()
  await expect(page.getByText(/Branch of\s*The Engine Age · diverges Jul 12, 1860/)).toBeVisible()
  // The history it came from, which measures where each of its branches departs.
  await page.goto('./?start=main')
  await expect(page.getByText(COUNTS)).toBeVisible()
  await expect(page.getByRole('list', { name: 'Branches from this history' })).toContainText('diverges Jul 12, 1860')
  expect(refused).toEqual([])
})

test('an edit to the history a branch came from does not move where the branch departs', async ({ page }) => {
  await page.goto('./?start=main')
  await expect(page.getByText(COUNTS)).toBeVisible()
  await page.getByRole('button', { name: 'Create Event' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel(/Description/).fill('The engines reach Calcutta')
  await dialog.getByLabel(/Actor/).fill('East India Company')
  await dialog.getByLabel(/Target/).fill('Calcutta')
  await dialog.getByLabel(/^Date/).fill('1845-03-01 09:00')
  await dialog.getByRole('button', { name: 'Create Event' }).click()
  await expect(page.getByText('20 events · 4 arcs · 24 links')).toBeVisible()

  // Measured against the history as the branch found it, not as it is now (#111): here, and in the branch.
  await expect(page.getByRole('list', { name: 'Branches from this history' })).toContainText('diverges Jul 12, 1860')
  await page.goto('./?start=branch')
  await expect(page.getByText('21 events · 4 arcs · 25 links')).toBeVisible()
  await expect(page.getByText(/Branch of\s*The Engine Age · diverges Jul 12, 1860/)).toBeVisible()
})

test('a feature that needs the server says so', async ({ page }) => {
  await page.goto('./')
  await expect(page.getByText(COUNTS)).toBeVisible()
  await page.getByRole('button', { name: 'Bring in history', exact: true }).click()
  await page.getByRole('menuitem', { name: /^Extract from text or Wikipedia/ }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('tab', { name: 'Text' }).click()
  await dialog.getByRole('textbox').first().fill('On 14 February 1870, the Royal Society honoured Ada Lovelace with the Copley Medal.')
  await dialog.getByRole('button', { name: /Extract/ }).click()
  await expect(dialog.getByText(/needs the althistory server/)).toBeVisible()
})

/* -------------------------------------------------------- invented world --- */

const WORLD_COUNTS = '9 events · 3 arcs · 9 links'

/** The labels on the timeline's time axis. */
const axisLabels = (page: Page) =>
  page.locator('svg text.font-mono-code').evaluateAll((texts) => texts.map((t) => t.textContent ?? ''))

test('a link opens on the invented world, in its own years', async ({ page }) => {
  await page.goto('./?start=world')
  await expect(page.getByText(WORLD_COUNTS)).toBeVisible()
  await expect(page.getByRole('button', { name: /^Vael/ }).first()).toBeVisible()
  expect(new URL(page.url()).searchParams.has('start')).toBe(false)

  // The Reckoning's own dates: twelve months and two festivals, on its own 30-hour days.
  const marks = page.locator('g[data-timeline-mark="event"]')
  await expect(marks).toHaveCount(9)
  await expect(page.locator('g[data-timeline-mark="event"][aria-label*="the first salt-king"]')).toHaveAttribute('aria-label', /at Thaw 4, 1 AR\b/)
  await expect(page.locator('g[data-timeline-mark="event"][aria-label*="Siege of Hollow Isle"]')).toHaveAttribute('aria-label', /at Gale 1, 163 AR\b/)
  // The axis counts in the same years, and never shows a Gregorian one.
  await expect.poll(async () => (await axisLabels(page)).filter((l) => /^\d+ AR$/.test(l)).length).toBeGreaterThan(2)
  expect((await axisLabels(page)).filter((l) => /^1\d{3}$/.test(l))).toEqual([])

  // An event's details are in world years too.
  await page.locator('g[data-timeline-mark="event"][aria-label*="the first salt-king"] .event-marker').click({ force: true })
  const inspector = page.getByRole('region', { name: 'Selection inspector' })
  await expect(inspector).toContainText('Thaw 4, 1 AR')

  // The causal graph opens on the world too (its labels are drawn on a canvas).
  await page.goto('./#/causal-graph')
  await expect(page.getByText('9 events · 9 links')).toBeVisible()
})

test("the world's dates read in either of its calendars", async ({ page }) => {
  await page.goto('./?start=world')
  await expect(page.getByText(WORLD_COUNTS)).toBeVisible()
  const siege = page.locator('g[data-timeline-mark="event"][aria-label*="Siege of Hollow Isle"]')
  await expect(siege).toHaveAttribute('aria-label', /at Gale 1, 163 AR\b/)

  // The coast's Tide-count: every date, and the axis, in its half-years and years.
  const calendar = page.getByLabel('Calendar', { exact: true })
  await calendar.selectOption({ label: 'the Tide-count' })
  await expect(siege).toHaveAttribute('aria-label', /at (Ebbing|Flooding) \d+, \d+ TC\b/)
  await expect.poll(async () => (await axisLabels(page)).filter((l) => /^\d+ TC$/.test(l)).length).toBeGreaterThan(2)
  expect((await axisLabels(page)).filter((l) => / AR$/.test(l))).toEqual([])

  await calendar.selectOption({ label: 'the Reckoning of the Rising' })
  await expect(siege).toHaveAttribute('aria-label', /at Gale 1, 163 AR\b/)
})

test('the graph picker shows the world in its own years', async ({ page }) => {
  await page.goto('./?start=main')
  await expect(page.getByText(COUNTS)).toBeVisible()
  await page.getByRole('button', { name: /The Engine Age/ }).first().click()
  const vael = page.getByRole('button', { name: /^Vael/ })
  await expect(vael).toContainText('1 AR–173 AR')
  await vael.click()
  await expect(page.getByText(WORLD_COUNTS)).toBeVisible()
  await expect(page.locator('g[data-timeline-mark="event"][aria-label*="Siege of Hollow Isle"]')).toHaveAttribute('aria-label', /163 AR/)
})

test('a branch of the world keeps its calendar', async ({ page }) => {
  await page.goto('./?start=world')
  await expect(page.getByText(WORLD_COUNTS)).toBeVisible()

  await page.getByRole('button', { name: 'Graph', exact: true }).first().click()
  await page.getByRole('menuitem', { name: /^Branch or copy/ }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Branch name').fill('The Last King Lives')
  await dialog.getByRole('button', { name: 'Create branch' }).click()
  await dialog.getByRole('button', { name: 'Switch to branch' }).click()
  await expect(page.getByText(/Branch of\s*Vael/)).toBeVisible()
  await expect(page.getByText(WORLD_COUNTS)).toBeVisible()
  await expect(page.locator('g[data-timeline-mark="event"][aria-label*="Siege of Hollow Isle"]')).toHaveAttribute('aria-label', /at Gale 1, 163 AR\b/)
  await expect.poll(async () => (await axisLabels(page)).filter((l) => /^\d+ AR$/.test(l)).length).toBeGreaterThan(2)

  // And after a reload, from the demo's saved state.
  await page.reload()
  await expect(page.getByText(/Branch of\s*Vael/)).toBeVisible()
  await expect(page.locator('g[data-timeline-mark="event"][aria-label*="the first salt-king"]')).toHaveAttribute('aria-label', /at Thaw 4, 1 AR\b/)
})

/* ------------------------------------------------------------- deep time --- */

const DEEP_COUNTS = '13 events · 4 arcs · 10 links'

test('a link opens on deep time, 252 million years on one axis', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto('./?start=deep')
  await expect(page.getByText(DEEP_COUNTS)).toBeVisible()
  expect(new URL(page.url()).searchParams.has('start')).toBe(false)

  // Every event is drawn, most of them far beyond a JavaScript Date (±275,760 years).
  const marks = page.locator('g[data-timeline-mark="event"]')
  await expect(marks).toHaveCount(13)
  await expect(page.locator('g[data-timeline-mark="event"][aria-label*="Siberian Traps reach"]')).toHaveAttribute('aria-label', /at 252100000 BC\b/)
  await expect(page.locator('g[data-timeline-mark="event"][aria-label*="Chicxulub"]')).toHaveAttribute('aria-label', /at 66000000 BC\b/)
  // Inside a Date's range, in the same graph.
  await expect(page.locator('g[data-timeline-mark="event"][aria-label*="Toba erupts"]')).toHaveAttribute('aria-label', /at 72000 BC\b/)

  // The axis takes the calendar package's year ticks, written as a person
  // types a year ("250000000 BCE"), never d3's astronomical "-200000000s",
  // and never empty. Full dates (the marks below) keep the locale's "BC".
  await expect.poll(async () => (await axisLabels(page)).filter((l) => /^\d+ BCE$/.test(l)).length).toBeGreaterThan(2)
  expect((await axisLabels(page)).filter((l) => l.startsWith('-'))).toEqual([])
  expect(await axisLabels(page)).toContain('250000000 BCE')

  // An arc's span, and an event's details, in the same years.
  await expect(page.getByRole('button', { name: /^Arc: The Mesozoic, Jan 1, 251900000 BC – Dec 31, 66000000 BC/ })).toBeVisible()
  // Homo sapiens and Toba overlap at this zoom, so the click goes to the mark itself.
  await page.locator('g[data-timeline-mark="event"][aria-label*="Homo sapiens"] .event-marker').dispatchEvent('click')
  await expect(page.getByRole('region', { name: 'Selection inspector' })).toContainText('300000 BC')

  // The other views open on it too.
  await page.goto('./#/causal-graph')
  await expect(page.getByText('13 events · 10 links')).toBeVisible()
  await page.goto('./#/actor-perspective')
  await expect(page.getByRole('button', { name: /Search and select an actor/ })).toBeVisible()
  expect(errors).toEqual([])
})

test('feedback goes to GitHub’s form, with nothing sent from the page itself', async ({ page, context, baseURL }) => {
  const outside = forbidNetwork(page, baseURL!)
  const opened: string[] = []
  await context.route('https://github.com/**', (route) => {
    opened.push(route.request().url())
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>GitHub</title>' })
  })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])

  await page.goto('./')
  await expect(page.getByText(COUNTS)).toBeVisible()
  await page.getByRole('button', { name: /Send feedback/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Send feedback' })
  await expect(dialog.getByRole('img', { name: 'The page as it was when you opened this' })).toBeVisible()
  await dialog.getByLabel('Title').fill('A demo report')

  const tab = context.waitForEvent('page')
  await dialog.getByRole('link', { name: /Continue on GitHub/ }).click()
  await (await tab).waitForLoadState()

  const url = new URL(opened[0]!)
  expect(url.origin + url.pathname).toBe('https://github.com/Qworg/althistory/issues/new')
  expect(url.searchParams.get('body')).toContain('the Pages demo')
  await expect(dialog.getByText(/screenshot is on your clipboard: paste it/)).toBeVisible()
  // The demo has no server to ask, and the capture fetched nothing from elsewhere.
  expect(outside).toEqual([])
})
