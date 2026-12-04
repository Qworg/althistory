import { test, expect } from '@playwright/test'
import { installApiStub } from './support/api'

/**
 * A dialog whose chunk failed to load opens after Try again (#103).
 *
 * Chromium keeps a failed dynamic import() in the page's module map: every
 * later import of that chunk fails at once, without a request. So the only
 * recovery is a new page, which is what Try again does. Here the chunk's
 * requests fail until the connection "comes back", then Try again must end
 * with the dialog open.
 */
test.describe('a chunk that failed to load', () => {
  test('opens after Try again once the network is back', async ({ page }) => {
    await installApiStub(page)
    const network = { up: false, aborted: 0 }
    await page.route(/\/assets\/IngestionWizard-[^/]+\.js$/, (route) => {
      if (network.up) return route.continue()
      network.aborted += 1
      return route.abort('failed')
    })
    let loads = 0
    page.on('load', () => {
      loads += 1
    })

    const canvas = page.locator('svg[data-timeline-canvas]')
    const openWizard = async () => {
      await page.getByRole('button', { name: 'Bring in history' }).click()
      await page.getByRole('menuitem', { name: /^Extract from text or Wikipedia/ }).click()
    }
    const failure = page.getByRole('alert').filter({ hasText: 'Couldn’t load the ingestion wizard.' })

    await page.goto('/timeline')
    await expect(canvas).toBeVisible()
    await openWizard()
    // The first failure reloads the page once by itself (a deploy may have
    // removed the chunk); the second is left to the dialog's message.
    await expect.poll(async () => (await failure.count()) > 0 || loads > 1).toBe(true)
    if ((await failure.count()) === 0) {
      await expect(canvas).toBeVisible()
      await openWizard()
    }
    await expect(failure).toBeVisible()
    // The header and toolbar are still there.
    await expect(page.getByRole('button', { name: 'Bring in history' })).toBeVisible()
    expect(network.aborted).toBeGreaterThan(0)

    network.up = true
    const loadsBefore = loads
    await failure.getByRole('button', { name: 'Try again' }).click()
    // Whatever Try again does, the wizard must then open: importing the chunk
    // again in this page fails at once, so it has to be a new page.
    const wizard = page.getByRole('dialog').getByRole('heading', { name: 'Bring in history' })
    await expect.poll(async () => loads > loadsBefore || (await wizard.count()) > 0).toBe(true)
    if (loads > loadsBefore) {
      await expect(canvas).toBeVisible()
      await openWizard()
    }
    await expect(wizard).toBeVisible()
  })
})
