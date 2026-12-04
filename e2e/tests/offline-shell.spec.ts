import { test, expect } from '@playwright/test'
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

  test('offline, a chunk the page could not load opens after a reload from the worker’s cache', async ({
    page,
    context,
  }) => {
    // A tab still running the build before a deploy asks for a chunk only the
    // old build had; the new worker has the whole new build. Here: the page
    // cannot get the ingestion wizard's chunk (taken out of the worker's
    // cache, offline), then the worker has it again. The page must recover
    // offline, by reloading from the worker, not wait for a connection.
    await installApiStub(page)
    await page.goto('/timeline')
    const canvas = page.locator('svg[data-timeline-canvas]')
    await expect(canvas).toBeVisible()
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready
    })
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true)

    // Take the wizard's chunk out of the worker's cache, keeping it here (a
    // second cache would not do: the worker matches across every cache).
    const moved = await page.evaluate(async () => {
      for (const name of await caches.keys()) {
        if (!name.startsWith('althistory-shell-')) continue
        const cache = await caches.open(name)
        for (const request of await cache.keys()) {
          if (!/\/assets\/IngestionWizard-[^/]+\.js$/.test(new URL(request.url).pathname)) continue
          const response = (await cache.match(request))!
          const body = await response.text()
          await cache.delete(request)
          return { url: request.url, body, type: response.headers.get('content-type') ?? 'text/javascript' }
        }
      }
      return null
    })
    expect(moved).not.toBeNull()
    // Nor can the worker's own fetch get it (the browser's HTTP cache has it
    // from the install, which an offline emulation would still serve).
    await context.route(/\/assets\/IngestionWizard-[^/]+\.js$/, (route) => route.abort('internetdisconnected'))

    let loads = 0
    page.on('load', () => {
      loads += 1
    })
    const openWizard = async () => {
      await page.getByRole('button', { name: 'Bring in history' }).click()
      await page.getByRole('menuitem', { name: /^Extract from text or Wikipedia/ }).click()
    }
    const failure = page.getByRole('alert').filter({ hasText: 'Couldn’t load the ingestion wizard.' })
    const wizard = page.getByRole('dialog').getByRole('heading', { name: 'Bring in history' })

    await context.setOffline(true)
    await openWizard()
    // The first failure reloads by itself (from the worker); the second shows the message.
    await expect.poll(async () => (await failure.count()) > 0 || loads > 0).toBe(true)
    if ((await failure.count()) === 0) {
      await expect(canvas).toBeVisible()
      await openWizard()
    }
    await expect(failure).toBeVisible()
    // Not "needs a connection": the worker can answer a reload.
    await expect(failure).toContainText('Try again reloads the page.')

    // The worker has the chunk again (as a new build's worker has its own).
    await page.evaluate(async (chunk) => {
      const name = (await caches.keys()).find((key) => key.startsWith('althistory-shell-'))!
      await (await caches.open(name)).put(chunk.url, new Response(chunk.body, { headers: { 'content-type': chunk.type } }))
    }, moved!)
    const loadsBefore = loads
    await failure.getByRole('button', { name: 'Try again' }).click()
    await expect.poll(() => loads > loadsBefore).toBe(true)
    await expect(canvas).toBeVisible()
    await openWizard()
    await expect(wizard).toBeVisible()

    await context.setOffline(false)
  })
})
