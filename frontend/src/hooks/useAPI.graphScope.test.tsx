/**
 * The write hooks: the graph a form was opened on is sent, and queued, with
 * the write (#156), and an edit of some metadata keys leaves the others as
 * they are stored now, not as they were when the form opened (#158).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useCreateEvent, useDeleteEvent, useUpdateArc, useUpdateEvent } from './useAPI'
import { apiClient } from '@/services/api'
import type { Arc, Event } from '@/types'

const queue = vi.hoisted(() => ({ requests: [] as Array<{ graphId?: string }> }))
vi.mock('@/offline/offlineSync', () => ({
  submitMutation: async (request: { graphId?: string }, { send }: { send: () => Promise<unknown> }) => {
    queue.requests.push(request)
    return { delivery: 'sent', value: await send() }
  },
}))

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

const stored = {
  id: 'e1',
  description: 'x',
  actor: 'a',
  target: 'b',
  timestamp: '1850-01-01T00:00:00.000Z',
  metadata: { evidence: 'added by someone else', confidence: 0.2, note: 'old' },
} as unknown as Event

beforeEach(() => {
  queue.requests = []
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('the graph a write names', () => {
  it('is sent with it and kept with the queued request', async () => {
    const create = vi.spyOn(apiClient.events, 'create').mockResolvedValue(stored)
    const remove = vi.spyOn(apiClient.events, 'delete').mockResolvedValue(undefined)
    const update = vi.spyOn(apiClient.arcs, 'update').mockResolvedValue({ id: 'a1' } as Arc)
    const { result } = renderHook(
      () => ({ create: useCreateEvent(), remove: useDeleteEvent(), arc: useUpdateArc() }),
      { wrapper }
    )
    const event = { description: 'x', actor: 'a', target: 'b', timestamp: stored.timestamp }
    await act(async () => {
      await result.current.create.mutateAsync({ ...event, graphId: 'g1' })
      await result.current.remove.mutateAsync({ id: 'e1', graphId: 'g1' })
      await result.current.arc.mutateAsync({ id: 'a1', data: { name: 'n' }, graphId: 'g1' })
    })
    expect(create).toHaveBeenCalledWith(event, { graphId: 'g1' })
    expect(remove).toHaveBeenCalledWith('e1', { graphId: 'g1' })
    expect(update).toHaveBeenCalledWith('a1', { name: 'n' }, { graphId: 'g1' })
    expect(queue.requests.map((r) => r.graphId)).toEqual(['g1', 'g1', 'g1'])
  })
})

describe('an edit of some metadata keys', () => {
  const edit = async () => {
    const update = vi.spyOn(apiClient.events, 'update').mockResolvedValue(stored)
    const { result } = renderHook(() => useUpdateEvent(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({
        id: 'e1',
        data: { metadata: { confidence: 0.9 } },
        metadataPatch: { confidence: 0.9, note: undefined },
        graphId: 'g1',
      })
    })
    return update.mock.calls[0]
  }

  it('is laid over the metadata stored now, removing what was cleared', async () => {
    const read = vi.spyOn(apiClient.events, 'getById').mockResolvedValue(stored)
    expect(await edit()).toEqual(['e1', { metadata: { evidence: 'added by someone else', confidence: 0.9 } }, { graphId: 'g1' }])
    expect(read).toHaveBeenCalledWith('e1', { graphId: 'g1' })
  })

  it('is refused, with the reason, when the event cannot be read: nothing is sent', async () => {
    vi.spyOn(apiClient.events, 'getById').mockRejectedValue(new Error('Internal server error'))
    const update = vi.spyOn(apiClient.events, 'update').mockResolvedValue(stored)
    await expect(edit()).rejects.toThrow('Internal server error')
    expect(update).not.toHaveBeenCalled()
  })

  it('is given to the queue as the keys changed, never as the metadata the form held', async () => {
    vi.spyOn(apiClient.events, 'getById').mockResolvedValue(stored)
    await edit()
    expect(queue.requests[0]).toMatchObject({ body: {}, metadataPatch: { set: { confidence: 0.9 }, remove: ['note'] } })
    expect(queue.requests[0]).not.toHaveProperty('body.metadata')
  })
})
