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
})
