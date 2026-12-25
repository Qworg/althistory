import { beforeEach, describe, expect, it } from 'vitest'
import type { InternalAxiosRequestConfig } from 'axios'
import { apiClient } from './api'
import { useGlobalStore } from '@/stores/globalStore'

const WARNING = 'The version history\'s record of event “Census” was damaged, and this edit wrote it anew.'

/** The API client, answered by `body` whatever it asks. */
function answering(body: unknown): void {
  const { client } = apiClient as unknown as { client: { defaults: { adapter: unknown } } }
  client.defaults.adapter = async (config: InternalAxiosRequestConfig) => ({
    data: body, status: 200, statusText: 'OK', headers: {}, config,
  })
}

const shown = () => useGlobalStore.getState().errors.map(({ type, message }) => ({ type, message }))

describe('the warnings of an edit', () => {
  beforeEach(() => useGlobalStore.getState().clearErrors())

  it('are shown for an event, an arc and a link', async () => {
    answering({ success: true, data: { id: 'x', relationship: {} }, warnings: [WARNING] })
    await apiClient.events.update('x', { description: 'Census' }, { graphId: 'g' })
    await apiClient.arcs.update('x', { name: 'Reign' }, { graphId: 'g' })
    await apiClient.causal.updateLink('a', 'b', { weight: 0.5 }, 'x', { graphId: 'g' })
    expect(shown()).toEqual([1, 2, 3].map(() => ({ type: 'info', message: WARNING })))
  })

  it('are not made up: an ordinary answer shows nothing', async () => {
    answering({ success: true, data: { id: 'x' } })
    await apiClient.events.update('x', { description: 'Census' }, { graphId: 'g' })
    expect(shown()).toEqual([])
  })
})
