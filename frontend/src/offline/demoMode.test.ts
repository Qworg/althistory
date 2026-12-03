/**
 * The Pages demo answers its API in the browser (`demo/server.ts`), with or
 * without a connection. A write there is never queued: a queued write would
 * be replayed with `fetch` to GitHub Pages, refused, and dropped.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { clearMutationQueue, readMutationQueue } from './mutationQueue'
import { discardDemoQueue, submitMutation } from './offlineSync'
import { enqueueMutation } from './mutationQueue'

vi.mock('@/demo/flag', () => ({ DEMO_MODE: true }))
vi.mock('./connectivity', () => ({
  isOnline: vi.fn(() => false),
  subscribeConnectivity: vi.fn(() => () => {}),
}))

describe('a write in the demo while the browser is offline', () => {
  beforeEach(() => {
    localStorage.clear()
    clearMutationQueue()
  })

  it('is sent to the demo server, not queued', async () => {
    const send = vi.fn().mockResolvedValue({ id: 'e1' })
    const outcome = await submitMutation({ method: 'POST', url: '/events', body: {} }, { send, notify: false })
    expect(outcome).toEqual({ delivery: 'sent', value: { id: 'e1' } })
    expect(send).toHaveBeenCalledTimes(1)
    expect(readMutationQueue()).toHaveLength(0)
  })

  it('is not held behind a queue an earlier version left, which the demo drops at start', async () => {
    enqueueMutation({ method: 'POST', url: '/events', body: {}, graphId: 'g1' })
    const send = vi.fn().mockResolvedValue({ id: 'e2' })
    const outcome = await submitMutation({ method: 'POST', url: '/events', body: {} }, { send, notify: false })
    expect(outcome.delivery).toBe('sent')
    expect(readMutationQueue()).toHaveLength(1)
    discardDemoQueue()
    expect(readMutationQueue()).toHaveLength(0)
  })
})
