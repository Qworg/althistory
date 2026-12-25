/** A graph's events at one of its versions, and those the server could not read (`GET /graphs/:id/data?version=`). */

import { describe, it, expect, vi } from 'vitest'
import { apiClient } from './api'

describe('events at a version', () => {
  it('tells the events the server could not read from those the version does not have', async () => {
    const event = { id: 'e1', description: 'Kept', actor: 'A', target: 'B', timestamp: '1800-01-01T00:00:00.000Z' }
    const { client } = apiClient as unknown as { client: { get: (...args: unknown[]) => Promise<unknown> } }
    const get = vi.spyOn(client, 'get')

    get.mockResolvedValue({
      data: { success: true, data: { events: [event] }, unreadable: [{ type: 'event', id: 'e2' }, { type: 'arc', id: 'a1' }] },
    })
    expect(await apiClient.graphs.getEventsAt('g1', 4)).toEqual({
      events: [{ ...event, created_at: '', updated_at: '' }],
      unreadable: ['e2'],
    })
    expect(get).toHaveBeenCalledWith('/graphs/g1/data', expect.objectContaining({ params: { version: 4 } }))

    // An older server does not say.
    get.mockResolvedValue({ data: { success: true, data: { events: [event] } } })
    expect((await apiClient.graphs.getEventsAt('g1', 4)).unreadable).toEqual([])
  })
})
