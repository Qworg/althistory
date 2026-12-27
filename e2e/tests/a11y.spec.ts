import { createRequire } from 'node:module'
import { test, expect, type Page } from '@playwright/test'
import { defaultGraphs, installApiStub } from './support/api'

/**
 * What only a real browser can say about keyboard, screen reader, contrast and
 * touch use (issues 170, 182, 183): axe with real layout and colours, focus
 * that is seen when the system replaces the colours, and a finger's swipe.
 *
 * axe is the copy the frontend's unit suite already uses; the e2e package has
 * no dependency of its own for it.
 */
const axePath = createRequire(new URL('../../frontend/package.json', import.meta.url)).resolve('axe-core/axe.min.js')

interface AxeResults {
  violations: Array<{ id: string; nodes: Array<{ target: unknown; failureSummary?: string }> }>
}

async function violations(page: Page): Promise<string[]> {
  await page.addScriptTag({ path: axePath })
  const results = await page.evaluate(async () => {
    const { axe } = window as unknown as { axe: { run: (root: Document, options: object) => Promise<AxeResults> } }
    return axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] })
  })
  return results.violations.flatMap(({ id, nodes }) => nodes.map((node) => `${id}: ${JSON.stringify(node.target)} ${node.failureSummary ?? ''}`))
}

function twoGraphs() {
  const [main] = defaultGraphs()
  return [main!, { ...main!, id: 'graph-alt', name: 'Alternative Branch' }]
}

const views = [
  { path: '/timeline', ready: 'svg[data-timeline-canvas]', title: 'Timeline · Main Timeline · althistory' },
  { path: '/causal-graph', ready: '[data-graph-canvas] canvas', title: 'Causal Graph · Main Timeline · althistory' },
  { path: '/actor-perspective', ready: 'main h3', title: 'Actor Perspective · Main Timeline · althistory' },
]

async function open(page: Page, view: (typeof views)[number]) {
  await installApiStub(page, { graphs: twoGraphs() })
  await page.goto(view.path)
  await expect(page.locator(view.ready).first()).toBeVisible()
}

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`axe, ${colorScheme}`, () => {
    test.use({ colorScheme })
    for (const view of views) {
      test(`${view.path} has no violations, and a title that names it`, async ({ page }) => {
        await open(page, view)
        await expect(page).toHaveTitle(view.title)
        expect(await violations(page)).toEqual([])
      })
    }

    test('a selection, the filters, Settings and Help have no violations', async ({ page }) => {
      await open(page, views[0]!)
      await page.locator('.event-hit-area').first().click()
      await page.getByRole('button', { name: 'Show Filters' }).click()
      await expect(page.getByRole('combobox').first()).toBeFocused()
      expect(await violations(page)).toEqual([])
      await page.getByRole('button', { name: 'Settings' }).click()
      expect(await violations(page)).toEqual([])
      await page.keyboard.press('Escape')
      await page.getByRole('button', { name: /^Help/ }).click()
      await expect(page.getByRole('dialog', { name: 'Help & reference' })).toBeVisible()
      expect(await violations(page)).toEqual([])
    })
  })
}

test.describe('forced colours', () => {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`show the focus and the current view, ${colorScheme}`, async ({ page }) => {
      await page.emulateMedia({ forcedColors: 'active', colorScheme })
      await open(page, views[0]!)

      const [current, other] = await Promise.all(
        ['Timeline', 'Causal Graph'].map((name) =>
          page.getByRole('link', { name: new RegExp(`^${name}`) }).first().evaluate((link) => getComputedStyle(link).backgroundColor),
        ),
      )
      expect(current).not.toBe(other)

      await page.getByRole('button', { name: 'Graph', exact: true }).focus()
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('ArrowDown')
      const items = page.getByRole('menuitem')
      const outline = (index: number) => items.nth(index).evaluate((item) => `${getComputedStyle(item).outlineStyle} ${getComputedStyle(item).outlineWidth}`)
      expect(await outline(1)).toBe('solid 3px')
      expect(await outline(0)).not.toContain('solid')
    })
  }
})

test('forced colours draw an edge around a filled button', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' })
  await open(page, views[0]!)
  await page.getByRole('button', { name: /Main Timeline/ }).first().click()
  await page.getByRole('button', { name: 'Manage' }).click()
  const filled = page.getByRole('dialog', { name: 'Graph Manager' }).getByRole('button', { name: 'New Graph' })
  expect(await filled.evaluate((button) => `${getComputedStyle(button).borderTopStyle} ${getComputedStyle(button).borderTopWidth}`)).toBe('solid 1px')
})

test('forced colours keep the thumb of a switch that is on', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' })
  await open(page, views[0]!)
  await page.getByRole('button', { name: 'Settings' }).click()
  const item = page.getByRole('menuitemcheckbox', { name: 'Single-key shortcuts', checked: true })
  const fill = (selector: string) => item.locator(selector).evaluate((part) => getComputedStyle(part).backgroundColor)
  expect(await fill('[data-switch-thumb]')).not.toBe('rgba(0, 0, 0, 0)')
})

// The class was there and its rule was not: only the built CSS could tell.
for (const [width, height] of [[768, 1024], [900, 800]] as const) {
  test(`the inspector is a sheet over the page at ${width} by ${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    await open(page, views[0]!)
    await page.locator('.event-hit-area').first().click({ force: true })
    const inspector = page.getByRole('complementary', { name: 'Selection' })
    await expect(inspector).toHaveCSS('position', 'fixed')
    await expect(inspector.getByRole('button', { name: 'Edit', exact: true })).toBeInViewport()
    const box = (await inspector.boundingBox())!
    expect(box.y + box.height).toBeLessThanOrEqual(height)
  })
}

// The page scrolled what Tab reached to the edge of the window, under the sheet
// or the bottom bar, where nothing of it showed.
for (const [width, height] of [[900, 800], [640, 512], [390, 844]] as const) {
  test(`Tab reaches nothing that the sheet or the bottom bar covers whole, at ${width} by ${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    await open(page, views[0]!)
    await page.locator('[data-timeline-mark="event"]').first().focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('complementary', { name: 'Selection' })).toBeVisible()
    const covered: string[] = []
    let stops = 0
    for (; stops < 60; stops += 1) {
      await page.keyboard.press('Tab')
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const stop = await page.evaluate(() => {
        const at = document.activeElement
        if (!at || at === document.body) return null
        if (at instanceof SVGElement) return { name: '', shown: true }
        const box = at.getBoundingClientRect()
        const shown = [0.1, 0.5, 0.9].some((down) =>
          [0.05, 0.5, 0.95].some((across) => {
            const top = document.elementFromPoint(box.x + box.width * across, box.y + box.height * down)
            return !!top && (at.contains(top) || top.contains(at))
          })
        )
        return { name: at.getAttribute('aria-label') ?? at.textContent ?? '', shown }
      })
      if (!stop) break
      if (!stop.shown) covered.push(stop.name)
    }
    expect(stops).toBeGreaterThan(10)
    expect(covered).toEqual([])
  })
}

test('Escape closes Settings alone, and what loses the focus with a selection gives it to the mark', async ({ page }) => {
  await open(page, views[0]!)
  const mark = page.locator('[data-timeline-mark="event"]').first()
  await mark.focus()
  await page.keyboard.press('Enter')
  const inspector = page.getByRole('complementary', { name: 'Selection' })
  await expect(inspector.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()

  const settings = page.getByRole('button', { name: 'Settings' })
  await settings.focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Escape')
  await expect(settings).toBeFocused()
  await expect(inspector.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()

  await inspector.getByRole('button', { name: 'Edit', exact: true }).focus()
  await page.keyboard.press('Escape')
  await expect(mark).toBeFocused()
})

test('closing the Graph Manager gives the focus back to the graph button', async ({ page }) => {
  await open(page, views[0]!)
  const picker = page.getByRole('button', { name: /Main Timeline/ }).first()
  await picker.focus()
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Manage' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: 'Graph Manager' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(picker).toBeFocused()
})

test('the calendar dialog of a graph without one starts on its first field, and asks before Escape loses what was typed', async ({ page }) => {
  await open(page, views[0]!)
  await page.getByRole('button', { name: /^Graph\b/ }).first().click()
  await page.getByRole('menuitem', { name: /^Calendar/ }).click()
  const day = page.getByLabel('Length of the world’s day')
  await expect(day).toBeFocused()
  await day.fill('30')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('heading', { name: 'Discard your changes?' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(day).toBeFocused()
})

test('after an actor is picked for an export, Tab goes on in the panel', async ({ page }) => {
  await open(page, views[0]!)
  // Enough of them that the list scrolls: Chromium makes what scrolls a Tab stop.
  const actors = Array.from({ length: 40 }, (_, i) => ({ name: `Actor ${i + 1}`, asActor: 1, asTarget: 0 }))
  await page.route('**/api/events/stats/actors**', (route) =>
    route.fulfill({ json: { success: true, data: actors, pagination: { total: actors.length, limit: 100, offset: 0, hasMore: false } } })
  )
  await page.getByRole('button', { name: /^Graph\b/ }).first().click()
  await page.getByRole('menuitem', { name: /^Export/ }).click()
  await page.getByText('Only some events').click()
  await page.getByRole('button', { name: 'Choose which events' }).click()
  const field = page.getByRole('combobox', { name: 'Actors' })
  await field.click()
  const list = page.getByRole('listbox', { name: 'Matching actors' })
  await expect(list).toBeVisible()
  expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: /Actor 1\b/ })).toBeVisible()
  // The list covered what is under the field; an arrow opens it again.
  await expect(list).toBeHidden()
  await page.keyboard.press('ArrowDown')
  await expect(list).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(list).toBeHidden()
  expect(await page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null)).toBe(true)
})

test('switching graph by keyboard keeps the focus and says which graph is open', async ({ page }) => {
  await open(page, views[0]!)
  const picker = page.getByRole('button', { name: /Main Timeline/ }).first()
  await picker.focus()
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: /^Alternative Branch/ }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: /Alternative Branch/ }).first()).toBeFocused()
  await expect(page.getByTestId('announcer')).toContainText('Now showing Alternative Branch')
  await expect(page).toHaveTitle('Timeline · Alternative Branch · althistory')
})

for (const colorScheme of ['light', 'dark'] as const) {
  test(`the Deleted tab has no violations, and a restore leaves the focus on its result, ${colorScheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme })
    const [main, other] = twoGraphs()
    await installApiStub(page, { graphs: [main!, { ...other!, status: 'deleted' }] })
    await page.goto('/timeline')
    await expect(page.locator('svg[data-timeline-canvas]')).toBeVisible()
    await page.getByRole('button', { name: /Main Timeline/ }).first().click()
    await page.getByRole('button', { name: 'Manage' }).click()
    const manager = page.getByRole('dialog', { name: 'Graph Manager' })
    await manager.getByRole('tab', { name: 'deleted' }).click()
    const restore = manager.getByRole('button', { name: 'Restore Alternative Branch' })
    await expect(restore).toBeVisible()
    expect(await violations(page)).toEqual([])
    await restore.focus()
    await page.keyboard.press('Enter')
    await expect(manager.getByRole('status')).toHaveText('“Alternative Branch” was restored. It is in Graphs again.')
    await expect(manager.getByRole('group', { name: 'Result' })).toBeFocused()
  })
}

test('single-key shortcuts can be switched off, and stay off', async ({ page }) => {
  await open(page, views[0]!)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Single-key shortcuts' }).click()
  await page.keyboard.press('Escape')
  await page.reload()
  await expect(page.locator('svg[data-timeline-canvas]')).toBeVisible()
  await page.keyboard.press('e')
  await page.keyboard.press('Shift+F')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Show Filters' })).toBeVisible()
  // Alt+digit is not a single key, so it is the way left.
  await page.keyboard.press('Alt+2')
  await expect(page).toHaveURL(/causal-graph/)
})

test.describe('a phone held sideways', () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true })

  test('a swipe up over the timeline scrolls the page, and one sideways pans the timeline', async ({ page }) => {
    await open(page, views[0]!)
    const session = await page.context().newCDPSession(page)
    const swipe = async (from: [number, number], to: [number, number]) => {
      const at = (i: number) => [{ x: from[0] + ((to[0] - from[0]) * i) / 10, y: from[1] + ((to[1] - from[1]) * i) / 10 }]
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) })
      for (let i = 1; i <= 10; i++) await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(i) })
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    // Zoomed in, so that there is somewhere to pan to.
    await page.locator('svg[data-timeline-canvas]').focus()
    for (let i = 0; i < 4; i++) await page.keyboard.press('+')
    await expect(page.getByText(/^Swipe sideways to move in time/)).toBeAttached()

    const ticks = () => page.locator('svg[data-timeline-canvas]').evaluate((svg) => svg.querySelector('[data-timeline-mark="event"]')?.getAttribute('transform') ?? 'none')
    const before = await ticks()
    await swipe([420, 300], [420, 140])
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(50)
    expect(await ticks()).toBe(before)

    // The page glides on after the finger lifts; let it come to rest first.
    let last = -1
    await expect.poll(async () => {
      const now = await page.evaluate(() => window.scrollY)
      const still = now === last
      last = now
      return still
    }, { intervals: [250] }).toBe(true)
    await page.evaluate(() => window.scrollTo(0, 0))
    await swipe([420, 250], [560, 256])
    await expect.poll(ticks).not.toBe(before)
    expect(await page.evaluate(() => window.scrollY)).toBe(0)
  })
})

test.describe('a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

  test('offline, the notices leave the selected event’s Edit button free', async ({ page, context }) => {
    await open(page, views[0]!)
    await page.locator('.event-hit-area').first().click({ force: true })
    const edit = page.getByRole('complementary', { name: 'Selection' }).getByRole('button', { name: 'Edit', exact: true })
    await expect(edit).toBeVisible()
    await context.setOffline(true)
    const notices = page.getByRole('region', { name: 'Notifications' })
    await expect(notices.getByText(/You are offline/)).toBeVisible()
    // Playwright's own check: the button is what a tap on it would hit.
    await edit.click({ trial: true, timeout: 5000 })
    const sheet = await page.getByRole('complementary', { name: 'Selection' }).boundingBox()
    const stack = await notices.boundingBox()
    expect(stack!.y + stack!.height).toBeLessThanOrEqual(sheet!.y)
  })
})
