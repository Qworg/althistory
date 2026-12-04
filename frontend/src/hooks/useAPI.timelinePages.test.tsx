/**
 * The app's own event writes reach the timeline's pages past the first (its
 * overview and windows) in place, rather than refetching every one of them
 * (#106): a dozen requests for one edit.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { patchTimelineEvents, queryKeys, useCreateEvent, useDeleteEvent, useUpdateEvent } from './useAPI'
import type { TimelineSample, TimelineWindow } from './useTimelineEvents'
import { apiClient } from '@/services/api'
import { resetTabGraphForTests, setTabGraphId } from '@/services/activeGraph'
import type { Event } from '@/types'

vi.mock('@/offline/offlineSync', () => ({
  submitMutation: async (_req: unknown, { send }: { send: () => Promise<unknown> }) => ({
    delivery: 'sent',
    value: await send(),
  }),
}))

const ev = (id: string, timestamp: string): Event =>
  ({ id, description: id, actor: 'A', target: 'B', timestamp, created_at: '', updated_at: '' }) as Event

const STRETCH = ['1850-01-01T00:00:00.000Z', '1860-01-01T00:00:00.000Z', '1852-01-01T00:00:00.000Z', '1858-01-01T00:00:00.000Z'].join('/')
const sampleKey = queryKeys.events.sample('g1')
const windowKey = queryKeys.events.window('g1', STRETCH)
const otherGraphSample = queryKeys.events.sample('g2')

function seeded() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  client.setQueryData<TimelineSample>(sampleKey, { events: [ev('s1', '1900-01-01T00:00:00Z')], total: 5000 })
  client.setQueryData<TimelineSample>(otherGraphSample, { events: [], total: 7000 })
  client.setQueryData<TimelineWindow>(windowKey, { events: [ev('w1', '1855-01-01T00:00:00Z')], inView: { total: 2001, loaded: 1000 } })
  return client
}

beforeEach(() => {
  resetTabGraphForTests()
  setTabGraphId('g1')
})

describe('patchTimelineEvents', () => {
  it('adds a created event to the windows that hold its date, and counts it', () => {
    const client = seeded()
    patchTimelineEvents(client, { kind: 'create', event: ev('new', '1853-06-01T00:00:00Z') })
    expect(client.getQueryData<TimelineWindow>(windowKey)).toEqual({
      events: [ev('w1', '1855-01-01T00:00:00Z'), ev('new', '1853-06-01T00:00:00Z')],
      inView: { total: 2002, loaded: 1001 },
    })
    expect(client.getQueryData<TimelineSample>(sampleKey)?.total).toBe(5001)
    // Only the open graph's pages.
    expect(client.getQueryData<TimelineSample>(otherGraphSample)?.total).toBe(7000)

    patchTimelineEvents(client, { kind: 'create', event: ev('far', '1700-01-01T00:00:00Z') })
    expect(client.getQueryData<TimelineWindow>(windowKey)?.events.map((e) => e.id)).toEqual(['w1', 'new'])
  })

  it('replaces an edited event where it is held, and drops a deleted one', () => {
    const client = seeded()
    patchTimelineEvents(client, { kind: 'update', event: ev('w1', '1856-01-01T00:00:00Z') })
    expect(client.getQueryData<TimelineWindow>(windowKey)?.events[0]?.timestamp).toBe('1856-01-01T00:00:00Z')

    patchTimelineEvents(client, { kind: 'delete', id: 's1' })
    expect(client.getQueryData<TimelineSample>(sampleKey)).toEqual({ events: [], total: 4999 })
  })
})

describe('event writes leave the timeline pages to the patch', () => {
  /** The three hooks' common face, for one table of cases. */
  type Mutation = { mutateAsync: (variables: never) => Promise<unknown> }
  const pagesRefetched = (invalidate: { mock: { calls: unknown[][] } }, client: QueryClient) =>
    invalidate.mock.calls.some(([filters]) => {
      const { queryKey, predicate } = (filters ?? {}) as { queryKey?: readonly unknown[]; predicate?: (q: unknown) => boolean }
      if (!queryKey || queryKey[0] !== 'events') return false
      const pages = client.getQueryCache().findAll({ queryKey: ['events'] }).filter((q) => q.queryKey[1] === 'sample' || q.queryKey[1] === 'window')
      return pages.some((q) => !predicate || predicate(q))
    })

  it.each([
    ['create', () => useCreateEvent() as unknown as Mutation, (m: Mutation) => m.mutateAsync({ description: 'x', actor: 'a', target: 'b', timestamp: '1853-01-01T00:00:00Z' } as never)],
    ['update', () => useUpdateEvent() as unknown as Mutation, (m: Mutation) => m.mutateAsync({ id: 'w1', data: { description: 'y' } } as never)],
    ['delete', () => useDeleteEvent() as unknown as Mutation, (m: Mutation) => m.mutateAsync('w1' as never)],
  ])('%s does not refetch the overview or the windows', async (_kind, hook, run) => {
    vi.spyOn(apiClient.events, 'create').mockResolvedValue(ev('new', '1853-01-01T00:00:00Z'))
    vi.spyOn(apiClient.events, 'update').mockResolvedValue(ev('w1', '1855-01-01T00:00:00Z'))
    vi.spyOn(apiClient.events, 'delete').mockResolvedValue(undefined)
    const client = seeded()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const { result } = renderHook(hook, { wrapper })
    await act(async () => {
      await run(result.current)
    })
    expect(invalidate).toHaveBeenCalled()
    expect(pagesRefetched(invalidate, client)).toBe(false)
  })
})
