/**
 * The app's own event writes reach the timeline's pages past the first (its
 * overview and windows) in place, rather than refetching every one of them
 * (#106): a dozen requests for one edit.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { patchTimelineEvents, queryKeys, useCreateEvent, useDeleteEvent, useUpdateEvent, type TimelineEventChange } from './useAPI'
import type { TimelineSample, TimelineWindow } from './useTimelineEvents'
import { apiClient } from '@/services/api'
import { resetTabGraphForTests, setTabGraphId } from '@/services/activeGraph'
import { resetPatchedForTests, wasPatched } from '@/services/timelinePages'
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
  resetPatchedForTests()
  setTabGraphId('g1')
})

describe('patchTimelineEvents', () => {
  it('adds a created event to the windows that hold its date, and counts it', () => {
    const client = seeded()
    patchTimelineEvents(client, { kind: 'create', event: ev('new', '1853-06-01T00:00:00Z') }, 'g1')
    expect(client.getQueryData<TimelineWindow>(windowKey)).toEqual({
      events: [ev('w1', '1855-01-01T00:00:00Z'), ev('new', '1853-06-01T00:00:00Z')],
      inView: { total: 2002, loaded: 1001 },
    })
    expect(client.getQueryData<TimelineSample>(sampleKey)?.total).toBe(5001)
    // Only the open graph's pages.
    expect(client.getQueryData<TimelineSample>(otherGraphSample)?.total).toBe(7000)

    patchTimelineEvents(client, { kind: 'create', event: ev('far', '1700-01-01T00:00:00Z') }, 'g1')
    expect(client.getQueryData<TimelineWindow>(windowKey)?.events.map((e) => e.id)).toEqual(['w1', 'new'])
  })

  it('adds a created event to the overview, so it is drawn with the whole history in view', () => {
    const client = seeded()
    patchTimelineEvents(client, { kind: 'create', event: ev('far', '1950-06-01T00:00:00Z') }, 'g1')
    expect(client.getQueryData<TimelineSample>(sampleKey)).toEqual({
      events: [ev('s1', '1900-01-01T00:00:00Z'), ev('far', '1950-06-01T00:00:00Z')],
      total: 5001,
    })
    // Noted, so the live feed's echo of it leaves the pages be.
    expect(wasPatched('g1', 'far')).toBe(true)
    expect(wasPatched('g2', 'far')).toBe(false)
  })

  it('replaces an edited event where it is held, and drops a deleted one', () => {
    const client = seeded()
    patchTimelineEvents(client, { kind: 'update', event: ev('w1', '1856-01-01T00:00:00Z') }, 'g1')
    expect(client.getQueryData<TimelineWindow>(windowKey)?.events[0]?.timestamp).toBe('1856-01-01T00:00:00Z')

    patchTimelineEvents(client, { kind: 'delete', id: 's1' }, 'g1')
    expect(client.getQueryData<TimelineSample>(sampleKey)).toEqual({ events: [], total: 4999 })
  })
})

describe('patchTimelineEvents, as pages are read and events move', () => {
  const WHOLE = ['1854-01-01T00:00:00.000Z', '1857-01-01T00:00:00.000Z', '1855-01-01T00:00:00.000Z', '1856-01-01T00:00:00.000Z'].join('/')
  const wholeKey = queryKeys.events.window('g1', WHOLE)

  /**
   * The overview, served by a fake server: each read answers what the server
   * held when the read began, once the test lets it finish.
   */
  function readsOfTheOverview(client: QueryClient, first: TimelineSample) {
    let server = first
    const pending: Array<() => void> = []
    const queryFn = () => {
      const answer = server
      return new Promise<TimelineSample>((resolve) => pending.push(() => resolve(answer)))
    }
    client.fetchQuery({ queryKey: sampleKey, queryFn }).catch(() => {})
    return {
      write: (next: TimelineSample) => { server = next },
      finishAll: () => { for (const finish of pending.splice(0)) finish() },
      reads: () => pending.length,
    }
  }

  it('applies a write that lands while the overview is read to the read after it, which need not hold it', async () => {
    const client = seeded()
    const overview = readsOfTheOverview(client, { events: [ev('s1', '1900-01-01T00:00:00Z')], total: 5000 })
    // The write lands; the overview's sample of the server does not hold it.
    overview.write({ events: [ev('s1', '1900-01-01T00:00:00Z')], total: 5001 })
    patchTimelineEvents(client, { kind: 'create', event: ev('late', '1950-01-01T00:00:00Z') }, 'g1')
    expect(wasPatched('g1', 'late')).toBe(false)

    // Meanwhile the page as it was shows it.
    await vi.waitFor(() => expect(client.getQueryData<TimelineSample>(sampleKey)?.events.map((e) => e.id)).toEqual(['s1', 'late']))
    // The read begun before the write was called off; the one after it is applied to.
    await vi.waitFor(() => expect(overview.reads()).toBeGreaterThan(0))
    overview.finishAll()
    await vi.waitFor(() => expect(client.getQueryData<TimelineSample>(sampleKey)).toEqual({
      events: [ev('s1', '1900-01-01T00:00:00Z'), ev('late', '1950-01-01T00:00:00Z')],
      total: 5001,
    }))
    await vi.waitFor(() => expect(wasPatched('g1', 'late')).toBe(true))
  })

  it("keeps the write through the echo's own call-off and fresh read", async () => {
    const client = seeded()
    const overview = readsOfTheOverview(client, { events: [ev('s1', '1900-01-01T00:00:00Z')], total: 5000 })
    // s1 is moved far, past where the sample reads.
    overview.write({ events: [], total: 5000 })
    patchTimelineEvents(client, { kind: 'update', event: ev('s1', '1999-01-01T00:00:00Z') }, 'g1')
    await vi.waitFor(() => expect(overview.reads()).toBeGreaterThan(0))
    // The live feed's echo reads every page again before that read ends.
    const before = overview.reads()
    void client.invalidateQueries({ queryKey: ['events'], refetchType: 'all' })
    await vi.waitFor(() => expect(overview.reads()).toBe(before + 1))
    overview.finishAll()
    await vi.waitFor(() => expect(client.getQueryData<TimelineSample>(sampleKey)).toEqual({
      events: [ev('s1', '1999-01-01T00:00:00Z')],
      total: 5000,
    }))
  })

  it('does not note a write while a window with nothing in it yet is loading', () => {
    const client = seeded()
    const loading = queryKeys.events.window('g1', 'a/b/c/d')
    client.fetchQuery({ queryKey: loading, queryFn: () => new Promise<TimelineWindow>(() => {}) }).catch(() => {})
    patchTimelineEvents(client, { kind: 'update', event: ev('w1', '1855-06-01T00:00:00Z') }, 'g1')
    expect(wasPatched('g1', 'w1')).toBe(false)
  })

  it('moves an edited event out of the windows it leaves, and into those it enters', () => {
    const client = seeded()
    client.setQueryData<TimelineWindow>(wholeKey, { events: [ev('w1', '1855-01-01T00:00:00Z')], inView: null })
    const otherKey = queryKeys.events.window('g1', ['1900-01-01T00:00:00.000Z', '1910-01-01T00:00:00.000Z', '1902-01-01T00:00:00.000Z', '1908-01-01T00:00:00.000Z'].join('/'))
    client.setQueryData<TimelineWindow>(otherKey, { events: [], inView: null })

    patchTimelineEvents(client, { kind: 'update', event: ev('w1', '1905-01-01T00:00:00Z') }, 'g1')
    expect(client.getQueryData<TimelineWindow>(wholeKey)?.events).toEqual([])
    expect(client.getQueryData<TimelineWindow>(otherKey)?.events).toEqual([ev('w1', '1905-01-01T00:00:00Z')])
    // The crowded window counted it in view, and it has left the view.
    expect(client.getQueryData<TimelineWindow>(windowKey)).toEqual({ events: [], inView: { total: 2000, loaded: 999 } })
    expect(wasPatched('g1', 'w1')).toBe(true)
  })

  it("counts a move into a crowded window's view, from where another page held it", () => {
    const client = seeded()
    // s1 is the overview's, at 1900; moved into the crowded view (1852–1858).
    patchTimelineEvents(client, { kind: 'update', event: ev('s1', '1853-01-01T00:00:00Z') }, 'g1')
    expect(client.getQueryData<TimelineWindow>(windowKey)?.inView).toEqual({ total: 2002, loaded: 1001 })
  })

  it('reads a crowded window again when nothing says where an edited event it never loaded was', async () => {
    const client = seeded()
    const refetch = vi.spyOn(client, 'refetchQueries')
    patchTimelineEvents(client, { kind: 'delete', id: 'unknown' }, 'g1')
    await vi.waitFor(() => expect(refetch).toHaveBeenCalledWith(expect.objectContaining({ queryKey: windowKey, exact: true })))
    expect(wasPatched('g1', 'unknown')).toBe(false)
  })

  it('counts a created event once, even where a read got there first', () => {
    const client = seeded()
    client.setQueryData<TimelineSample>(sampleKey, { events: [ev('new', '1853-06-01T00:00:00Z')], total: 5001 })
    client.setQueryData<TimelineWindow>(windowKey, { events: [ev('new', '1853-06-01T00:00:00Z')], inView: { total: 2002, loaded: 1001 } })
    patchTimelineEvents(client, { kind: 'create', event: ev('new', '1853-06-01T00:00:00Z') }, 'g1')
    expect(client.getQueryData<TimelineSample>(sampleKey)).toEqual({ events: [ev('new', '1853-06-01T00:00:00Z')], total: 5001 })
    expect(client.getQueryData<TimelineWindow>(windowKey)).toEqual({ events: [ev('new', '1853-06-01T00:00:00Z')], inView: { total: 2002, loaded: 1001 } })
  })
})

describe('a write re-read across the timeline closing', () => {
  /**
   * The overview read while the timeline shows it, then closed mid-read (its
   * read called off), then opened again and the same event written again.
   */
  async function closedMidRead(second: TimelineEventChange, after: TimelineSample) {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 5 * 60 * 1000, retry: false } } })
    let server: TimelineSample = { events: [ev('A', '1900-01-01T00:00:00Z')], total: 5000 }
    const pending: Array<() => void> = []
    const queryFn = ({ signal }: { signal: AbortSignal }) => {
      void signal // a read the timeline's closing can call off
      const answer = server
      return new Promise<TimelineSample>((resolve) => pending.push(() => resolve(answer)))
    }
    client.setQueryData(sampleKey, server)
    const first = new QueryObserver(client, { queryKey: sampleKey, queryFn })
    const closeFirst = first.subscribe(() => {})
    void client.invalidateQueries({ queryKey: sampleKey })
    await vi.waitFor(() => expect(client.getQueryState(sampleKey)?.fetchStatus).toBe('fetching'))

    // A moves to 1950 while the overview is read; the sample read after it does not hold it.
    server = { events: [], total: 5000 }
    patchTimelineEvents(client, { kind: 'update', event: ev('A', '1950-01-01T00:00:00Z') }, 'g1')
    await vi.waitFor(() => expect(client.getQueryData<TimelineSample>(sampleKey)?.events[0]?.timestamp).toBe('1950-01-01T00:00:00Z'))
    await vi.waitFor(() => expect(client.getQueryState(sampleKey)?.fetchStatus).toBe('fetching'))
    // The timeline closes before that read ends.
    closeFirst()
    await vi.waitFor(() => expect(client.getQueryState(sampleKey)?.fetchStatus).toBe('idle'))

    // It opens again (nothing read: the page is fresh), and A is written again.
    const closeSecond = new QueryObserver(client, { queryKey: sampleKey, queryFn }).subscribe(() => {})
    server = after
    patchTimelineEvents(client, second, 'g1')
    // Later, a read of the overview for any reason.
    void client.invalidateQueries({ queryKey: sampleKey })
    await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0))
    for (const finish of pending.splice(0)) finish()
    await vi.waitFor(() => expect(client.getQueryState(sampleKey)?.fetchStatus).toBe('idle'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    closeSecond()
    return client.getQueryData<TimelineSample>(sampleKey)
  }

  it('does not bring an older move back over a later one', async () => {
    const page = await closedMidRead(
      { kind: 'update', event: ev('A', '1999-01-01T00:00:00Z') },
      { events: [ev('A', '1999-01-01T00:00:00Z')], total: 5000 }
    )
    expect(page?.events.map((e) => e.timestamp)).toEqual(['1999-01-01T00:00:00Z'])
  })

  it('does not bring a deleted event back', async () => {
    const page = await closedMidRead({ kind: 'delete', id: 'A' }, { events: [], total: 4999 })
    expect(page).toEqual({ events: [], total: 4999 })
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

  it("patches the pages of the graph a write went to, not of one opened while it was on its way", async () => {
    let answer: (created: Event) => void = () => {}
    vi.spyOn(apiClient.events, 'create').mockImplementation(() => new Promise<Event>((resolve) => { answer = resolve }))
    const client = seeded()
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const { result } = renderHook(() => useCreateEvent(), { wrapper })
    let done: Promise<unknown> = Promise.resolve()
    act(() => {
      done = result.current.mutateAsync({ description: 'x', actor: 'a', target: 'b', timestamp: '1950-01-01T00:00:00Z' })
    })
    await vi.waitFor(() => expect(apiClient.events.create).toHaveBeenCalled())
    setTabGraphId('g2')
    await act(async () => {
      answer(ev('late', '1950-01-01T00:00:00Z'))
      await done
    })
    expect(client.getQueryData<TimelineSample>(sampleKey)?.events.map((e) => e.id)).toContain('late')
    expect(client.getQueryData<TimelineSample>(otherGraphSample)).toEqual({ events: [], total: 7000 })
  })
})
