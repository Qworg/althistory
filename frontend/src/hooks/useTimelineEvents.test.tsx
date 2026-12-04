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
import { useTimelineEvents, SAMPLE_PAGES, CROWDED_PAGES, CROWDED_PAGE_SIZE, WINDOW_SETTLE_MS } from './useTimelineEvents'
import { useCreateEvent } from './useAPI'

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

/** The list route over `all`, oldest first: bounds (both included), offset, limit, total. */
function serve(all: Event[]) {
  vi.mocked(apiClient.events.getAll).mockImplementation(async (filters) => all.slice(0, filters?.limit ?? 50))
  vi.mocked(apiClient.events.getPage).mockImplementation(async (query: EventPageQuery) => {
    const inside = query.startTime && query.endTime
      ? all.filter((e) =>
          compareInstants(toInstant(query.startTime!), toInstant(e.timestamp)) <= 0 &&
          compareInstants(toInstant(e.timestamp), toInstant(query.endTime!)) <= 0)
      : all
    return { events: inside.slice(query.offset, query.offset + query.limit), total: inside.length }
  })
  vi.mocked(apiClient.events.getById).mockImplementation(async (id: string) => {
    const found = all.find((e) => e.id === id)
    if (!found) throw new Error('not found')
    return found
  })
}

let client: QueryClient
function setup(wanted: string | null = null) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return renderHook(({ id }: { id: string | null }) => useTimelineEvents(id), { wrapper, initialProps: { id: wanted } })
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
    for (const quarter of [1500, 2500, 3500, 4500]) {
      expect([...loaded].some((id) => Math.abs(Number(id.slice(2)) - quarter) < 600)).toBe(true)
    }
    // One request for the count, then the pages.
    expect(vi.mocked(apiClient.events.getPage)).toHaveBeenCalledTimes(SAMPLE_PAGES + 1)
    expect(result.current.coverage).toEqual({ total: 5000, loaded: 2000, window: null })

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
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(2000))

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
    expect(result.current.events!.length).toBeGreaterThanOrEqual(2000)

    release()
    await waitFor(() => expect(result.current.coverage?.total).toBe(5001))
    expect(ids(result.current.events).has('ev5000')).toBe(true)
  })

  it('loads every event of the stretch in view once zooming pauses, by its time bounds', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(2000))
    expect(ids(result.current.events).has('ev2100')).toBe(false)

    // Days 2000–2400 in view: padded by half its width, 1800–2600 are read.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    act(() => {
      result.current.onVisibleRangeChange(range(2000, 2400), range(0, 4999))
      result.current.onVisibleRangeChange(range(2010, 2410), range(0, 4999))
      vi.advanceTimersByTime(WINDOW_SETTLE_MS)
    })
    vi.useRealTimers()

    await waitFor(() => expect(ids(result.current.events).has('ev2100')).toBe(true))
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
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(2000))
    // The whole history in view (the timeline reports it on load): the overview's.
    view(result, range(-50, 5050))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(windowCalls()).toHaveLength(0)
  })

  it('in a crowded stretch, draws small pages spread evenly over the view, and says how many', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(2000))

    view(result, range(1500, 3500))

    // 2,001 in view, padded to 4,001: pages spread across the view itself.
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
    // The padded read, the view's head, then the rest of the pages (the first is the head's),
    // each read at the size it is used at.
    expect(windowCalls()).toHaveLength(2 + CROWDED_PAGES - 1)
    expect(windowCalls().slice(1).map(([q]) => q.limit)).toEqual(Array(CROWDED_PAGES).fill(CROWDED_PAGE_SIZE))
  })

  it('reads a stretch in view that fits a page whole, from the small page it starts with', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(2000))

    // 601 in view, padded to 1,201: the view, whole, in two reads.
    view(result, range(2000, 2600))
    const missing = () => Array.from({ length: 601 }, (_, i) => `ev${2000 + i}`).filter((id) => !ids(result.current.events).has(id))
    await waitFor(() => expect(missing()).toEqual([]))
    expect(windowCalls().slice(1).map(([q]) => [q.offset, q.limit])).toEqual([[0, CROWDED_PAGE_SIZE], [CROWDED_PAGE_SIZE, 601 - CROWDED_PAGE_SIZE]])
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
    await waitFor(() => expect(result.current.timeline.coverage?.loaded).toBe(2000))
    // The whole history in view: no window.
    view({ get current() { return result.current.timeline } }, range(-50, 5050))
    const requests = vi.mocked(apiClient.events.getPage).mock.calls.length

    await act(async () => {
      await result.current.create.mutateAsync({ description: 'made', actor: 'A', target: 'B', timestamp: at(4321) })
    })
    await waitFor(() => expect(ids(result.current.timeline.events).has('made')).toBe(true))
    expect(result.current.timeline.coverage).toMatchObject({ total: 5001, loaded: 2001 })
    // In place: the overview is not read again.
    expect(vi.mocked(apiClient.events.getPage).mock.calls.length).toBe(requests)
  })

  it('tells the legend when the crowded stretch is as far as the timeline zooms', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(2000))
    view(result, range(1500, 3500), range(0, 4999), true)
    await waitFor(() => expect(result.current.coverage?.window?.atMaxZoom).toBe(true))
  })

  it('keeps the window inside the span the timeline draws', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(2000))

    // Zoomed out past the drawn span (days 1000–3000, say a filter's), the window stops at it.
    view(result, range(900, 2000), range(1000, 3000))

    await waitFor(() => expect(windowCalls().length).toBeGreaterThan(0))
    expect(windowCalls()[0]![0]).toMatchObject({ startTime: at(1000), endTime: at(2500) })
  })

  it('drops a view still settling when the graph changes', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(2000))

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

  it('stops looking for a wanted event the graph does not have', async () => {
    serve(makeEvents(5000))
    const { result } = setup('nowhere')
    await waitFor(() => expect(apiClient.events.getById).toHaveBeenCalled())
    await waitFor(() => expect(result.current.wantedPending).toBe(false))
    expect(ids(result.current.events).has('nowhere')).toBe(false)
  })
})
