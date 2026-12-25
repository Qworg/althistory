/**
 * The timeline's events past the list route's thousand (#106): a sample over
 * the whole history, the stretch in view by its time bounds, and a wanted
 * event by its id, all merged with the shared first page.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { compareInstants, toInstant } from '@althistory/calendar'
import { apiClient, type EventPageQuery } from '@/services/api'
import { resetTabGraphForTests, setTabGraphId } from '@/services/activeGraph'
import type { Event, TimeRange } from '@/types'
import { useTimelineEvents, WHOLE_PERIODS, WINDOW_PERIODS, WINDOW_SETTLE_MS } from './useTimelineEvents'
import { useCreateEvent, useUpdateEvent } from './useAPI'
import { matchesEventFilter, type ServerEventFilter } from '@/services/eventFilter'

vi.mock('@/services/api')
vi.mock('@/offline/offlineSync', () => ({
  submitMutation: async (_req: unknown, { send }: { send: () => Promise<unknown> }) => ({
    delivery: 'sent',
    value: await send(),
  }),
}))

const DAY = 86_400_000
const ORIGIN = Date.UTC(1800, 0, 1)
const at = (day: number) => new Date(ORIGIN + day * DAY).toISOString()
const range = (from: number, to: number): TimeRange => ({ start: toInstant(at(from)), end: toInstant(at(to)) })
const makeEvents = (count: number): Event[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `ev${i}`,
    description: `Event ${i}`,
    actor: 'A',
    target: 'B',
    timestamp: at(i),
    created_at: '',
    updated_at: '',
  }))

/** The list route over `all`, oldest first: its filters, bounds (both included, either alone), offset, limit, total. */
function serve(all: Event[]) {
  vi.mocked(apiClient.events.getAll).mockImplementation(async (filters) => all.slice(0, filters?.limit ?? 50))
  vi.mocked(apiClient.events.getPage).mockImplementation(async (query: EventPageQuery) => {
    const inside = all.filter((e) => matchesEventFilter(e, query))
    const spread = (n: number) => Math.round((n * (inside.length - 1)) / (query.limit - 1))
    const events =
      query.spread && inside.length > query.limit
        ? Array.from({ length: query.limit }, (_, n) => inside[spread(n)]!)
        : inside.slice(query.offset, query.offset + query.limit)
    return { events, total: inside.length }
  })
  vi.mocked(apiClient.events.getPeriods).mockImplementation(async ({ periods, ...filter }) => {
    const times = all.filter((e) => matchesEventFilter(e, filter)).map((e) => toInstant(e.timestamp).getTime()).sort((a, b) => a - b)
    if (times.length === 0) return { total: 0, first: null, last: null, periods: [] }
    const [first, last] = [times[0]!, times[times.length - 1]!]
    const width = Math.floor((last - first) / periods) + 1
    const counts = new Map<number, number>()
    for (const t of times) counts.set(Math.floor((t - first) / width), (counts.get(Math.floor((t - first) / width)) ?? 0) + 1)
    const iso = (n: number) => new Date(first + n * width).toISOString()
    return {
      total: times.length,
      first: new Date(first).toISOString(),
      last: new Date(last).toISOString(),
      periods: [...counts].map(([n, count]) => ({ start: iso(n), end: iso(n + 1), count })),
    }
  })
  vi.mocked(apiClient.events.getById).mockImplementation(async (id: string) => {
    const found = all.find((e) => e.id === id)
    if (!found) throw new Error('not found')
    return found
  })
}

/** Of 5,000: the first thousand, and every fifth of the rest. */
const LOADED = 1000 + 800

let client: QueryClient
function setup(wanted: string | null = null, filter: ServerEventFilter | null = null) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return renderHook(({ id, filter }: { id: string | null; filter: ServerEventFilter | null }) => useTimelineEvents(id, filter), {
    wrapper,
    initialProps: { id: wanted, filter },
  })
}

const ids = (events: Event[] | undefined) => new Set((events ?? []).map((e) => e.id))
const windowCalls = () => vi.mocked(apiClient.events.getPage).mock.calls.filter(([q]) => q.startTime)

/** Report a view (with the drawn span), and let it settle. */
function view(
  result: { current: ReturnType<typeof useTimelineEvents> },
  visible: TimeRange,
  bounds: TimeRange | null = range(0, 4999),
  atMaxZoom = false
) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  act(() => {
    result.current.onVisibleRangeChange(visible, bounds, { atMaxZoom })
    vi.advanceTimersByTime(WINDOW_SETTLE_MS)
  })
  vi.useRealTimers()
}

beforeEach(() => {
  vi.clearAllMocks()
  resetTabGraphForTests()
  setTabGraphId('g1')
})
afterEach(() => {
  vi.useRealTimers()
})

describe('useTimelineEvents', () => {
  it('under a thousand events, is the shared list itself, and asks for nothing more', async () => {
    serve(makeEvents(40))
    const { result } = setup()
    await waitFor(() => expect(result.current.events).toHaveLength(40))
    expect(result.current.coverage).toBeNull()
    expect(apiClient.events.getPage).not.toHaveBeenCalled()
  })

  it('past a thousand, samples the rest of the history, down to the newest event', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBeGreaterThan(1000))

    const loaded = ids(result.current.events)
    expect(loaded.has('ev0')).toBe(true)
    expect(loaded.has('ev4999')).toBe(true)
    // No stretch of the history is without one: every fifth event at the least.
    for (let n = 0; n < 5000; n += 10) {
      expect(Array.from({ length: 10 }, (_, i) => `ev${n + i}`).some((id) => loaded.has(id))).toBe(true)
    }
    // One request, that says how many there are too.
    expect(vi.mocked(apiClient.events.getPage).mock.calls.map(([q]) => q)).toEqual([{ limit: 1000, offset: 0, spread: true }])
    expect(result.current.coverage).toEqual({ total: 5000, loaded: LOADED, window: null })

    const events = result.current.events!
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length)
    for (let i = 1; i < events.length; i++) {
      expect(compareInstants(toInstant(events[i - 1]!.timestamp), toInstant(events[i]!.timestamp))).toBeLessThanOrEqual(0)
    }
  })

  it('keeps the overview drawn while a write reloads it, so the axis never shrinks under the view', async () => {
    const all = makeEvents(5000)
    serve(all)
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(LOADED))

    // A write elsewhere: the graph grows by one, and everything reloads (slowly).
    all.push({ ...all[0]!, id: 'ev5000', timestamp: at(5000) })
    let release = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const served = vi.mocked(apiClient.events.getPage).getMockImplementation()!
    vi.mocked(apiClient.events.getPage).mockImplementation(async (q, o) => { await gate; return served(q, o) })
    act(() => {
      void client.invalidateQueries({ queryKey: ['events'] })
    })
    await waitFor(() => expect(apiClient.events.getAll).toHaveBeenCalledTimes(2))
    expect(ids(result.current.events).has('ev4999')).toBe(true)
    expect(result.current.events!.length).toBeGreaterThanOrEqual(LOADED)

    release()
    await waitFor(() => expect(result.current.coverage?.total).toBe(5001))
    expect(ids(result.current.events).has('ev5000')).toBe(true)
  })

  it('loads every event of the stretch in view once zooming pauses, by its time bounds', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(LOADED))
    expect(ids(result.current.events).has('ev2103')).toBe(false)

    // Days 2000–2400 in view: padded by half its width, 1800–2600 are read.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    act(() => {
      result.current.onVisibleRangeChange(range(2000, 2400), range(0, 4999))
      result.current.onVisibleRangeChange(range(2010, 2410), range(0, 4999))
      vi.advanceTimersByTime(WINDOW_SETTLE_MS)
    })
    vi.useRealTimers()

    await waitFor(() => expect(ids(result.current.events).has('ev2103')).toBe(true))
    // The two moves settled into one request, which can be called off.
    expect(windowCalls()).toHaveLength(1)
    expect(windowCalls()[0]![0]).toMatchObject({ startTime: at(1810), endTime: at(2610), offset: 0, limit: 1000 })
    expect(windowCalls()[0]![1]).toMatchObject({ signal: expect.any(AbortSignal) })
    const loaded = ids(result.current.events)
    for (let day = 1810; day <= 2610; day++) expect(loaded.has(`ev${day}`)).toBe(true)
    expect(result.current.coverage?.window).toBeNull()

    // A window is dropped soon after the view leaves it.
    const query = client.getQueryCache().findAll({ queryKey: ['events', 'window'] })[0]!
    expect((query.options as { gcTime?: number }).gcTime).toBe(30_000)
  })

  it('fetches no window while the whole span is in view, nor before the overview says the graph is larger', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    // Too early: the drawn span is only the first page's.
    view(result, range(100, 300), range(0, 999))
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(LOADED))
    // The whole history in view (the timeline reports it on load): the overview's.
    view(result, range(-50, 5050))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(windowCalls()).toHaveLength(0)
  })

  it('in a crowded stretch, takes a sample evenly from the view, and says how many', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(LOADED))

    view(result, range(1500, 3500))

    // 2,001 in view, padded to 4,001: a sample across the view itself.
    await waitFor(() => expect(result.current.coverage?.window).not.toBeNull())
    const viewed = (result.current.events ?? [])
      .map((e) => Number(e.id.slice(2)))
      .filter((n) => n >= 1500 && n <= 3500)
    // It counts what is drawn there: the window's thousand, and the overview's events in it too.
    expect(viewed.length).toBeGreaterThan(1000)
    expect(result.current.coverage?.window).toEqual({ total: 2001, loaded: viewed.length, atMaxZoom: false })
    // Every tenth of the view has events drawn in it, from its first to its last.
    for (let tenth = 0; tenth < 10; tenth++) {
      const lo = 1500 + tenth * 200
      expect(viewed.some((n) => n >= lo && n < lo + 200)).toBe(true)
    }
    expect(ids(result.current.events).has('ev1500')).toBe(true)
    expect(ids(result.current.events).has('ev3500')).toBe(true)
    // The padded read, then the view's.
    expect(windowCalls().map(([q]) => [q.startTime, q.spread])).toEqual([[at(500), undefined], [at(1500), true]])
  })

  it('reads a stretch in view that fits a page whole', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(LOADED))

    // 601 in view, padded to 1,201: the view, whole, in two reads.
    view(result, range(2000, 2600))
    const missing = () => Array.from({ length: 601 }, (_, i) => `ev${2000 + i}`).filter((id) => !ids(result.current.events).has(id))
    await waitFor(() => expect(missing()).toEqual([]))
    expect(windowCalls()).toHaveLength(2)
    expect(result.current.coverage?.window).toBeNull()
  })

  it('draws an event the app creates with the whole history in view, and counts it', async () => {
    const all = makeEvents(5000)
    serve(all)
    const created = { ...all[0]!, id: 'made', timestamp: at(4321) }
    vi.mocked(apiClient.events.create).mockResolvedValue(created)
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const { result } = renderHook(() => ({ timeline: useTimelineEvents(null), create: useCreateEvent() }), { wrapper })
    await waitFor(() => expect(result.current.timeline.coverage?.loaded).toBe(LOADED))
    // The whole history in view: no window.
    view({ get current() { return result.current.timeline } }, range(-50, 5050))
    const requests = vi.mocked(apiClient.events.getPage).mock.calls.length

    await act(async () => {
      await result.current.create.mutateAsync({ description: 'made', actor: 'A', target: 'B', timestamp: at(4321) })
    })
    await waitFor(() => expect(ids(result.current.timeline.events).has('made')).toBe(true))
    expect(result.current.timeline.coverage).toMatchObject({ total: 5001, loaded: LOADED + 1 })
    // In place: the overview is not read again.
    expect(vi.mocked(apiClient.events.getPage).mock.calls.length).toBe(requests)
  })

  it('tells the legend when the crowded stretch is as far as the timeline zooms', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(LOADED))
    view(result, range(1500, 3500), range(0, 4999), true)
    await waitFor(() => expect(result.current.coverage?.window?.atMaxZoom).toBe(true))
  })

  it('keeps the window inside the span the timeline draws', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(LOADED))

    // Zoomed out past the drawn span (days 1000–3000, say a filter's), the window stops at it.
    view(result, range(900, 2000), range(1000, 3000))

    await waitFor(() => expect(windowCalls().length).toBeGreaterThan(0))
    expect(windowCalls()[0]![0]).toMatchObject({ startTime: at(1000), endTime: at(2500) })
  })

  it('drops a view still settling when the graph changes', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(LOADED))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    act(() => {
      result.current.onVisibleRangeChange(range(2000, 2400), range(0, 4999))
      setTabGraphId('g2')
    })
    act(() => {
      vi.advanceTimersByTime(WINDOW_SETTLE_MS * 2)
    })
    vi.useRealTimers()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(windowCalls()).toHaveLength(0)
  })

  it('fetches a wanted event that nothing loaded holds, by its id', async () => {
    serve(makeEvents(5000))
    const { result } = setup('ev3333')
    await waitFor(() => expect(ids(result.current.events).has('ev3333')).toBe(true))
    expect(apiClient.events.getById).toHaveBeenCalledWith('ev3333', expect.anything())
    expect(result.current.wantedPending).toBe(false)
  })

  it('reads the rest of a graph of two pages whole, not as a sample', async () => {
    serve(makeEvents(1300))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.total).toBe(1300))
    expect(vi.mocked(apiClient.events.getPage).mock.calls.map(([q]) => [q.offset, q.spread])).toEqual([[0, true], [1000, undefined]])
    expect(result.current.coverage).toMatchObject({ total: 1300, loaded: 1300 })
  })

  describe('counts of what is not loaded (#171)', () => {
    it('counts the whole history by period, and each write counts it again', async () => {
      const all = makeEvents(5000)
      serve(all)
      const created = { ...all[0]!, id: 'made', timestamp: at(4321) }
      vi.mocked(apiClient.events.create).mockImplementation(async () => {
        all.push(created)
        return created
      })
      client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
      const { result } = renderHook(() => ({ timeline: useTimelineEvents(null), create: useCreateEvent() }), { wrapper })
      await waitFor(() => expect(result.current.timeline.periods).not.toBeNull())
      expect(vi.mocked(apiClient.events.getPeriods).mock.calls.map(([q]) => q)).toEqual([{ periods: WHOLE_PERIODS }])
      expect(result.current.timeline.periods).toMatchObject({ whole: { total: 5000 }, window: null, loadedWhole: null })
      expect(result.current.timeline.loadedUntil).toEqual(toInstant(at(999)))

      await act(async () => {
        await result.current.create.mutateAsync({ description: 'made', actor: 'A', target: 'B', timestamp: at(4321) })
      })
      await waitFor(() => expect(result.current.timeline.periods?.whole.total).toBe(5001))
    })

    it('counts a crowded window finer, and says which stretch is loaded whole', async () => {
      serve(makeEvents(5000))
      const { result } = setup()
      await waitFor(() => expect(result.current.coverage?.loaded).toBe(LOADED))
      // Read whole, margins and all: nothing of it is missing, so nothing is asked.
      view(result, range(2000, 2400))
      await waitFor(() => expect(result.current.periods?.loadedWhole).toEqual(range(1800, 2600)))
      expect(result.current.periods?.window).toBeNull()
      expect(apiClient.events.getPeriods).toHaveBeenCalledTimes(1)
      // The view whole, its margins not.
      view(result, range(3000, 3600))
      await waitFor(() => expect(result.current.periods?.window?.stretch).toEqual(range(2700, 3900)))
      expect(result.current.periods?.loadedWhole).toEqual(range(3000, 3600))
      expect(result.current.periods?.window?.counts.total).toBe(1201)
      expect(vi.mocked(apiClient.events.getPeriods).mock.lastCall![0]).toEqual({
        periods: WINDOW_PERIODS,
        startTime: at(2700),
        endTime: at(3900),
      })
      // Too full to read.
      view(result, range(1500, 3500))
      await waitFor(() => expect(result.current.periods?.window?.counts.total).toBe(4001))
      expect(result.current.periods?.loadedWhole).toBeNull()
    })

    it('counts what the filters match, and nothing of a graph a page holds', async () => {
      serve(makeEvents(5000).map((e, i) => ({ ...e, actor: `A${i % 2}` })))
      const { result } = setup(null, { actor: ['A1'] })
      await waitFor(() => expect(result.current.periods?.whole.total).toBe(2500))
      expect(vi.mocked(apiClient.events.getPeriods).mock.calls.every(([q]) => q.actor?.[0] === 'A1')).toBe(true)

      vi.mocked(apiClient.events.getPeriods).mockClear()
      serve(makeEvents(40))
      const small = setup()
      await waitFor(() => expect(small.result.current.events).toHaveLength(40))
      expect(small.result.current.periods).toBeNull()
      expect(small.result.current.loadedUntil).toBeNull()
      expect(apiClient.events.getPeriods).not.toHaveBeenCalled()
    })
  })

  describe('with filters (#106)', () => {
    it('asks for no window under a new filter while the last overview stands in for its own', async () => {
      serve(
        makeEvents(5000).map((e, i) => (i === 4321 ? { ...e, description: 'The Needle Treaty' } : e))
      )
      const { result, rerender } = setup()
      await waitFor(() => expect(result.current.coverage?.loaded).toBe(LOADED))
      view(result, range(1000, 3000))
      await waitFor(() => expect(windowCalls().length).toBeGreaterThan(1))

      rerender({ id: null, filter: { q: 'needle' } })
      await waitFor(() => expect(ids(result.current.events).has('ev4321')).toBe(true))
      await waitFor(() => expect(result.current.filtering).toBe(false))
      // One match: no window was read for it, not even while the unfiltered overview stood in.
      expect(windowCalls().filter(([q]) => q.q === 'needle')).toEqual([])
      expect(result.current.coverage).toBeNull()
    })

    /** Five thousand events; one in two is actor A1's, and one, far past the first thousand, is the needle. */
    const filterable = () =>
      makeEvents(5000).map((e, i) => ({
        ...e,
        actor: `A${i % 2}`,
        description: i === 4321 ? 'The Needle Treaty' : e.description,
      }))

    it('under a thousand events, leaves the filters to the view and asks the server nothing', async () => {
      serve(makeEvents(40))
      const { result } = setup(null, { q: 'event 3' })
      await waitFor(() => expect(result.current.events).toHaveLength(40))
      expect(result.current.filteredByServer).toBe(false)
      expect(apiClient.events.getPage).not.toHaveBeenCalled()
    })

    it('past a thousand, finds by search an event outside the first thousand', async () => {
      serve(filterable())
      const { result } = setup(null, { q: 'needle' })
      await waitFor(() => expect(ids(result.current.events).has('ev4321')).toBe(true))
      expect(result.current.filteredByServer).toBe(true)
      // The server was asked with the search, over the whole graph.
      expect(vi.mocked(apiClient.events.getPage).mock.calls.some(([q]) => q.q === 'needle' && q.offset === 0)).toBe(true)
      // One match: all of them are loaded, so the legend has nothing to say.
      expect(result.current.coverage).toBeNull()
    })

    it('reads the matches past a page as the overview, and counts them as matches', async () => {
      serve(filterable())
      const { result } = setup(null, { actor: ['A1'] })
      await waitFor(() => expect(result.current.coverage).not.toBeNull())
      expect(result.current.coverage).toEqual({ total: 2500, loaded: expect.any(Number), window: null, filtered: true })
      const matches = result.current.events!.filter((e) => e.actor === 'A1')
      expect(result.current.coverage!.loaded).toBe(matches.length)
      expect(matches.some((e) => Number(e.id.slice(2)) > 4000)).toBe(true)
      expect(vi.mocked(apiClient.events.getPage).mock.calls.every(([q]) => q.actor?.[0] === 'A1')).toBe(true)
    })

    it('reads the stretch in view under the filter, inside the filter’s own dates', async () => {
      serve(filterable())
      const { result } = setup(null, { actor: ['A1'], startTime: at(1600) })
      await waitFor(() => expect(result.current.coverage?.filtered).toBe(true))
      view(result, range(1000, 3000))
      await waitFor(() => expect(windowCalls().length).toBeGreaterThan(1))
      for (const [query] of windowCalls().filter(([q]) => q.endTime)) {
        expect(query.actor).toEqual(['A1'])
        expect(compareInstants(toInstant(query.startTime!), toInstant(at(1600)))).toBeGreaterThanOrEqual(0)
      }
    })

    it('reads the stretch in view under a filter of one instant, as the list route does', async () => {
      // 1500 events at one moment: a filter of that instant matches more than a page.
      serve(makeEvents(5000).map((e, i) => (i < 1500 ? { ...e, timestamp: at(2000) } : e)))
      const { result } = setup(null, { startTime: at(2000), endTime: at(2000) })
      await waitFor(() => expect(result.current.coverage?.filtered).toBe(true))
      // The overview's reads carry the filter's bounds too: count the window's after them.
      const before = windowCalls().length
      view(result, range(1000, 3000))
      await waitFor(() => expect(windowCalls().length).toBeGreaterThan(before))
      expect(windowCalls().slice(before).every(([q]) => q.startTime === at(2000) && q.endTime === at(2000))).toBe(true)
    })

    it('takes a write in place: a match joins the filtered overview, an edit out of the filter leaves it', async () => {
      const all = filterable()
      serve(all)
      client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
      const { result } = renderHook(
        () => ({ timeline: useTimelineEvents(null, { q: 'needle' }), create: useCreateEvent(), update: useUpdateEvent() }),
        { wrapper }
      )
      await waitFor(() => expect(ids(result.current.timeline.events).has('ev4321')).toBe(true))
      const requests = vi.mocked(apiClient.events.getPage).mock.calls.length

      const made = { ...all[0]!, id: 'made', description: 'Another needle', timestamp: at(4500) }
      vi.mocked(apiClient.events.create).mockResolvedValue(made)
      await act(async () => {
        await result.current.create.mutateAsync({ description: 'Another needle', actor: 'A0', target: 'B', timestamp: at(4500) })
      })
      await waitFor(() => expect(ids(result.current.timeline.events).has('made')).toBe(true))

      const renamed = { ...all[4321]!, description: 'The Thread Treaty' }
      vi.mocked(apiClient.events.update).mockResolvedValue(renamed)
      await act(async () => {
        await result.current.update.mutateAsync({ id: 'ev4321', data: { description: 'The Thread Treaty' } })
      })
      await waitFor(() => expect(ids(result.current.timeline.events).has('ev4321')).toBe(false))
      // In place: the filtered overview is not read again.
      const sampleReads = vi.mocked(apiClient.events.getPage).mock.calls.slice(requests).filter(([q]) => q.q === 'needle')
      expect(sampleReads).toEqual([])
    })
  })

  it('stops looking for a wanted event the graph does not have', async () => {
    serve(makeEvents(5000))
    const { result } = setup('nowhere')
    await waitFor(() => expect(apiClient.events.getById).toHaveBeenCalled())
    await waitFor(() => expect(result.current.wantedPending).toBe(false))
    expect(ids(result.current.events).has('nowhere')).toBe(false)
  })
})
