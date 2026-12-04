import { test, expect, type Page } from '@playwright/test'
import { installApiStub } from './support/api'

/**
 * The app shell offline after one online visit (Req 14.2, #103).
 *
 * Each view and dialog is a chunk of its own, fetched when first opened, so
 * the service worker caches every chunk the build lists at install
 * (`precache-manifest.json`), not only those the page references. This is the
 * one test that lets the worker run (the suite blocks it, see
 * playwright.config.ts): a reload with the network gone must show the
 * timeline, and a dialog never opened before must open.
 */
test.describe('offline app shell', () => {
  test.use({ serviceWorkers: 'allow' })

  test('a reload offline shows the timeline and opens a dialog not opened before', async ({
    page,
    context,
  }) => {
    await installApiStub(page)
    await page.goto('/timeline')
    await expect(page.locator('svg[data-timeline-canvas]')).toBeVisible()
    // Installed (and so precached) and in control of the page.
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready
    })
    await expect
      .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
      .toBe(true)

    await context.setOffline(true)
    const failures: string[] = []
    page.on('pageerror', (error) => failures.push(error.message))
    await page.reload()

    await expect(page.locator('svg[data-timeline-canvas]')).toBeVisible()
    await page.getByRole('button', { name: 'Bring in history' }).click()
    await page.getByRole('menuitem', { name: /^Extract from text or Wikipedia/ }).click()
    await expect(page.getByRole('dialog').getByRole('heading', { name: 'Bring in history' })).toBeVisible()
    await expect(page.getByText(/Couldn’t load/)).toHaveCount(0)
    expect(failures.filter((message) => /dynamically imported module|Importing a module/i.test(message))).toEqual([])

    await context.setOffline(false)
  })

  const WIZARD_CHUNK = /\/assets\/IngestionWizard-[^/]+\.js$/

  /** Online, controlled by the worker; the wizard's chunk taken out of its cache. */
  async function controlledWithoutWizardChunk(page: Page) {
    await installApiStub(page)
    await page.goto('/timeline')
    await expect(page.locator('svg[data-timeline-canvas]')).toBeVisible()
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready
    })
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true)
    // Kept here, not in a second cache: the worker matches across every cache.
    const chunk = await page.evaluate(async (source) => {
      const pattern = new RegExp(source)
      for (const name of await caches.keys()) {
        if (!name.startsWith('althistory-shell-')) continue
        const cache = await caches.open(name)
        for (const request of await cache.keys()) {
          if (!pattern.test(new URL(request.url).pathname)) continue
          const response = (await cache.match(request))!
          const body = await response.text()
          await cache.delete(request)
          return { body, type: response.headers.get('content-type') ?? 'text/javascript' }
        }
      }
      return null
    }, WIZARD_CHUNK.source)
    expect(chunk).not.toBeNull()
    let loads = 0
    page.on('load', () => {
      loads += 1
    })
    return { chunk: chunk!, loads: () => loads }
  }

  const openWizard = async (page: Page) => {
    await page.getByRole('button', { name: 'Bring in history' }).click()
    await page.getByRole('menuitem', { name: /^Extract from text or Wikipedia/ }).click()
  }

  test('offline, a chunk the page cannot load is loaded by an automatic reload from the worker', async ({
    page,
    context,
  }) => {
    // A tab still running the build before a deploy asks for a chunk only the
    // old build had; the new worker holds the new build. Here the worker can
    // supply the wizard's chunk only after the page has reloaded: its first
    // fetch of it fails, the next succeeds (context routes reach the worker's
    // own fetches). The page must reload by itself, offline, and then open it.
    const { chunk, loads } = await controlledWithoutWizardChunk(page)
    let fetches = 0
    await context.route(WIZARD_CHUNK, (route) => {
      fetches += 1
      if (fetches === 1) return route.abort('internetdisconnected')
      return route.fulfill({ status: 200, contentType: chunk.type, body: chunk.body })
    })
    const failure = page.getByRole('alert').filter({ hasText: 'Couldn’t load' })

    await context.setOffline(true)
    await openWizard(page)
    // The automatic reload, offline, with no message first.
    await expect.poll(loads).toBe(1)
    await expect(page.locator('svg[data-timeline-canvas]')).toBeVisible()
    await openWizard(page)
    await expect(page.getByRole('dialog').getByRole('heading', { name: 'Bring in history' })).toBeVisible()
    expect(loads()).toBe(1)
    await expect(failure).toHaveCount(0)

    await context.setOffline(false)
  })

  test('offline, once that reload lands on the same failure, Try again waits for a connection', async ({
    page,
    context,
  }) => {
    const { loads } = await controlledWithoutWizardChunk(page)
    let available = false
    await context.route(WIZARD_CHUNK, (route) => (available ? route.continue() : route.abort('internetdisconnected')))
    const failure = page.getByRole('alert').filter({ hasText: 'Couldn’t load the ingestion wizard.' })

    await context.setOffline(true)
    await openWizard(page)
    await expect.poll(loads).toBe(1)
    await expect(page.locator('svg[data-timeline-canvas]')).toBeVisible()
    await openWizard(page)
    await expect(failure).toContainText('the page reloaded a moment ago. Try again when you’re back online.')
    // Offline, another reload would land on the same failure: none is made.
    // A reload starts after the click returns, so give one time to show.
    await failure.getByRole('button', { name: 'Try again' }).click()
    await page.waitForTimeout(1_500)
    expect(loads()).toBe(1)
    await expect(failure).toBeVisible()

    // Back online, with the chunk to be had: Try again reloads, and it opens.
    available = true
    await context.setOffline(false)
    await expect(failure).toContainText('Try again reloads the page.')
    await failure.getByRole('button', { name: 'Try again' }).click()
    await expect.poll(loads).toBe(2)
    await expect(page.locator('svg[data-timeline-canvas]')).toBeVisible()
    await openWizard(page)
    await expect(page.getByRole('dialog').getByRole('heading', { name: 'Bring in history' })).toBeVisible()
  })
})
