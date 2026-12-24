import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import axios from 'axios'

/** The client on a transport that serves `events` a page at a time, fifty unless asked otherwise. */
async function clientServing(events: Array<{ id: string }>) {
  const get = vi.fn((_url: string, { params = {} }: { params?: { limit?: number; offset?: number } } = {}) => {
    const limit = Math.min(params.limit ?? 50, 1000)
    const offset = params.offset ?? 0
    return Promise.resolve({
      data: {
        success: true,
        data: events.slice(offset, offset + limit),
        pagination: { limit, offset, total: events.length, hasMore: offset + limit < events.length },
      },
    })
  })
  const post = vi.fn().mockResolvedValue({ data: { success: true, data: { event: { id: 'e 1' }, links: [], lostLinks: [] } } })
  vi.spyOn(axios, 'create').mockReturnValue({
    get,
    post,
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
    defaults: { headers: { common: {} } },
  } as never)
  const { apiClient } = await import('./api')
  return { apiClient, get, post }
}

describe('reading and restoring events', () => {
  beforeEach(() => vi.resetModules())
  afterEach(() => vi.restoreAllMocks())

  it('reads every event of a graph, not one page of fifty (#154)', async () => {
    const events = Array.from({ length: 2300 }, (_, i) => ({ id: `e${i}` }))
    const { apiClient, get } = await clientServing(events)
    const read = await apiClient.events.getEvery({ graphId: 'g1' })
    expect(read).toHaveLength(2300)
    expect(new Set(read.map((e) => e.id)).size).toBe(2300)
    for (const [, config] of get.mock.calls) {
      expect((config as { headers?: Record<string, string> }).headers).toMatchObject({ 'X-Graph-Id': 'g1' })
    }
  })

  it('restores an event by its id', async () => {
    const { apiClient, post } = await clientServing([])
    await expect(apiClient.events.restore('e 1')).resolves.toMatchObject({ event: { id: 'e 1' } })
    expect(post.mock.calls[0]![0]).toBe('/events/e%201/restore')
  })
})
