/**
 * The timeline's events past the list route's thousand (#106): a sample over
 * the whole history, the window in view by its time bounds, and a wanted
 * event by its id, all merged with the shared first page.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { compareInstants, toInstant } from '@althistory/calendar'
import { apiClient, type EventPageQuery } from '@/services/api'
import type { Event } from '@/types'
import { useTimelineEvents, SAMPLE_PAGES, WINDOW_SETTLE_MS } from './useTimelineEvents'

vi.mock('@/services/api')

const DAY = 86_400_000
const ORIGIN = Date.UTC(1800, 0, 1)
const at = (day: number) => new Date(ORIGIN + day * DAY).toISOString()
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
  vi.mocked(apiClient.events.getSpan).mockResolvedValue({ first: all[0] ?? null, last: all[all.length - 1] ?? null, total: all.length })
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

function setup(wanted: string | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return renderHook(({ id }: { id: string | null }) => useTimelineEvents(id), { wrapper, initialProps: { id: wanted } })
}

const ids = (events: Event[] | undefined) => new Set((events ?? []).map((e) => e.id))

beforeEach(() => {
  vi.clearAllMocks()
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
    expect(apiClient.events.getSpan).not.toHaveBeenCalled()
    expect(apiClient.events.getPage).not.toHaveBeenCalled()
  })

  it('past a thousand, samples the rest of the history, down to the newest event', async () => {
    const all = makeEvents(5000)
    serve(all)
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBeGreaterThan(1000))

    const loaded = ids(result.current.events)
    expect(loaded.has('ev0')).toBe(true)
    expect(loaded.has('ev4999')).toBe(true)
    // Spread over the rest: some events in each quarter past the first page.
    for (const quarter of [1500, 2500, 3500, 4500]) {
      expect([...loaded].some((id) => Math.abs(Number(id.slice(2)) - quarter) < 600)).toBe(true)
    }
    expect(vi.mocked(apiClient.events.getPage)).toHaveBeenCalledTimes(SAMPLE_PAGES)
    expect(result.current.coverage).toEqual({ total: 5000, loaded: 2000, window: null })

    // Oldest first, each once.
    const events = result.current.events!
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length)
    for (let i = 1; i < events.length; i++) {
      expect(compareInstants(toInstant(events[i - 1]!.timestamp), toInstant(events[i]!.timestamp))).toBeLessThanOrEqual(0)
    }
  })

  it('loads every event of the window in view once zooming pauses, by its time bounds', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(2000))
    expect(ids(result.current.events).has('ev2100')).toBe(false)

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // Days 2000–2400 in view: padded by half its width, 1800–2600 are read.
    act(() => {
      result.current.onVisibleRangeChange({ start: toInstant(at(2000)), end: toInstant(at(2400)) })
      result.current.onVisibleRangeChange({ start: toInstant(at(2010)), end: toInstant(at(2410)) })
    })
    act(() => {
      vi.advanceTimersByTime(WINDOW_SETTLE_MS)
    })
    vi.useRealTimers()

    await waitFor(() => expect(ids(result.current.events).has('ev2100')).toBe(true))
    const windowCalls = vi.mocked(apiClient.events.getPage).mock.calls.filter(([q]) => q.startTime)
    // The two moves settled into one request.
    expect(windowCalls).toHaveLength(1)
    expect(windowCalls[0]![0]).toMatchObject({ startTime: at(1810), endTime: at(2610), offset: 0, limit: 1000 })
    const loaded = ids(result.current.events)
    for (let day = 1810; day <= 2610; day++) expect(loaded.has(`ev${day}`)).toBe(true)
    expect(result.current.coverage?.window).toBeNull()
  })

  it('keeps the window inside the span the timeline draws', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(2000))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    act(() => {
      // Zoomed out past the drawn span (days 1000–3000, say a filter's), the window stops at it.
      result.current.onVisibleRangeChange(
        { start: toInstant(at(900)), end: toInstant(at(2000)) },
        { start: toInstant(at(1000)), end: toInstant(at(3000)) }
      )
      vi.advanceTimersByTime(WINDOW_SETTLE_MS)
    })
    vi.useRealTimers()

    await waitFor(() => expect(vi.mocked(apiClient.events.getPage).mock.calls.some(([q]) => q.startTime)).toBe(true))
    const [query] = vi.mocked(apiClient.events.getPage).mock.calls.find(([q]) => q.startTime)!
    expect(query).toMatchObject({ startTime: at(1000), endTime: at(2500) })
  })

  it('says how much of a crowded window it draws, and samples the rest of it', async () => {
    serve(makeEvents(5000))
    const { result } = setup()
    await waitFor(() => expect(result.current.coverage?.loaded).toBe(2000))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    act(() => {
      result.current.onVisibleRangeChange({ start: toInstant(at(1500)), end: toInstant(at(3500)) })
      vi.advanceTimersByTime(WINDOW_SETTLE_MS)
    })
    vi.useRealTimers()

    // 500–4500 padded: 4001 events, a page from its start and a sample over the rest.
    await waitFor(() => expect(result.current.coverage?.window).not.toBeNull())
    expect(result.current.coverage?.window).toEqual({ total: 4001, loaded: 2000 })
    expect(ids(result.current.events).has('ev4500')).toBe(true)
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
