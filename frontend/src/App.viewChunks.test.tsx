import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { screen } from '@testing-library/react'
import { renderWithProviders } from './test/utils'
import App from './App'
import { answerShellReads } from '@/test/apiStubs'

// Which view modules the app imports. A failed import() stays failed in
// Chromium for the life of the page, so a view fetched in the background
// that failed (a dropped connection) would fail again when opened (#103).
const imported = vi.hoisted(() => ({ causal: 0, actor: 0 }))
vi.mock('@/components/views/CausalGraphView', () => {
  imported.causal += 1
  return { CausalGraphView: () => <p>Causal view</p> }
})
vi.mock('@/components/views/ActorPerspectiveView', () => {
  imported.actor += 1
  return { ActorPerspectiveView: () => <p>Actor view</p> }
})

// The requests the app makes in the background are answered here, not by
// whatever server happens to be running (see src/test/apiStubs.ts).
beforeEach(() => {
  answerShellReads()
})

describe('App view chunks', () => {
  const idle = window.requestIdleCallback
  afterEach(() => {
    window.requestIdleCallback = idle
  })

  it('imports no view before it is opened, even once the browser is idle', async () => {
    // Idle at once, so anything waiting for idle time runs now.
    window.requestIdleCallback = ((callback: IdleRequestCallback) => {
      callback({ didTimeout: false, timeRemaining: () => 50 })
      return 1
    }) as typeof window.requestIdleCallback
    renderWithProviders(<App />, { withRouter: false })
    expect(screen.getByText('althistory')).toBeInTheDocument()
    await vi.dynamicImportSettled()
    await new Promise((resolve) => setTimeout(resolve, 2100))
    await vi.dynamicImportSettled()

    expect(imported).toEqual({ causal: 0, actor: 0 })
    // It waits 2.1 s itself, which left a busy machine little of vitest's 5 s to load the app in.
  }, 20_000)
})
