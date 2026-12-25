/**
 * The timeline of a graph past a thousand events while the server applies
 * the filters (#106): until it has answered for them, nothing matching among
 * the events at hand is not an answer, so the view says it is searching
 * rather than that nothing matches.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter } from 'react-router'
import { TimelineView } from './TimelineView'
import { useEvents } from '@/hooks/useEvents'
import { useArcs } from '@/hooks/useArcs'
import { WINDOW_SETTLE_MS } from '@/hooks/useTimelineEvents'
import { apiClient, type EventPage, type EventPageQuery } from '@/services/api'
import { useGlobalStore } from '@/stores/globalStore'
import { answerEmptyGraphContent, answerGraphReads } from '@/test/apiStubs'
import type { Event, FilterState } from '@/types'
import type { TimelineProps } from '@/components/timeline/Timeline'

vi.mock('@/hooks/useEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useEvents')>()),
  useEvents: vi.fn(),
}))
vi.mock('@/hooks/useArcs')
vi.mock('@/hooks/useAPI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useAPI')>()
  return {
    ...actual,
    useCausalRelationships: () => ({ data: [], isLoading: false, error: null }),
  }
})
// Says what is in view as the canvas does, in an effect: its whole span and some room at each end.
const canvas = vi.hoisted(() => ({ props: null as TimelineProps | null }))
vi.mock('@/components/timeline/Timeline', async () => {
  const { useEffect } = await import('react')
  return {
    Timeline: (props: TimelineProps) => {
      canvas.props = props
      const { events, arcs, onTimeRangeChange } = props
      const [first, last] = arcs[0] ? [arcs[0].start_time, arcs[0].end_time] : [events[0]?.timestamp, events[events.length - 1]?.timestamp]
      useEffect(() => {
        if (!first || !last) return
        const room = 30 * 86_400_000
        onTimeRangeChange?.({ start: new Date(Date.parse(first) - room), end: new Date(Date.parse(last) + room) }, { atMaxZoom: false })
      }, [first, last, onTimeRangeChange])
      return <div data-testid="timeline">{events.length}</div>
    },
  }
})

const all: Event[] = Array.from({ length: 5000 }, (_, i) => ({
  id: `ev${i}`,
  description: `Event ${i}`,
  actor: 'A',
  target: 'B',
  timestamp: new Date(Date.UTC(1800, 0, 1 + i)).toISOString(),
  created_at: '',
  updated_at: '',
}))

const filters: FilterState = {
  dateRange: null,
  actors: [],
  targets: [],
  eventTypes: [],
  arcLevels: [],
  causalWeightRange: [0, 1],
  confidenceThreshold: 0,
  searchQuery: 'quokkafest',
}

describe('TimelineView searching a graph past a thousand events (#106)', () => {
  let answer: (page: EventPage) => void
  let getPage: MockInstance<typeof apiClient.events.getPage>

  beforeEach(() => {
    // The background reads (the graph, its pressures) answered, not sent.
    answerGraphReads()
    answerEmptyGraphContent()
    useGlobalStore.setState({ activeFilters: { ...filters }, selectedEvents: [], selectedArcs: [] })
    vi.mocked(useEvents).mockReturnValue({ data: all.slice(0, 1000), isLoading: false, error: null } as never)
    vi.mocked(useArcs).mockReturnValue({ data: [], isLoading: false, error: null } as never)
    vi.spyOn(apiClient.events, 'getPeriods').mockResolvedValue({ total: 5000, first: all[0]!.timestamp, last: all[4999]!.timestamp, periods: [] })
    getPage = vi.spyOn(apiClient.events, 'getPage').mockImplementation((query: EventPageQuery) => {
      // The search's answer waits for the test; the rest answers at once.
      if (query.q === 'quokkafest') return new Promise<EventPage>((resolve) => (answer = resolve))
      return Promise.resolve({ events: all.slice(query.offset, query.offset + query.limit), total: all.length })
    })
  })
  afterEach(() => {
    getPage.mockRestore()
  })

  it('says it is searching until the server answers, then that nothing matches', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <BrowserRouter>
          <TimelineView />
        </BrowserRouter>
      </QueryClientProvider>
    )

    // Nothing at hand matches, but the server has not been asked yet, then has not answered.
    expect(await screen.findByTestId('timeline-searching')).toBeInTheDocument()
    expect(screen.queryByTestId('empty-graph-filtered')).toBeNull()
    await waitFor(() => expect(getPage.mock.calls.some(([q]) => q.q === 'quokkafest')).toBe(true))
    expect(screen.getByTestId('timeline-searching')).toBeInTheDocument()

    answer({ events: [], total: 0 })
    expect(await screen.findByTestId('empty-graph-filtered')).toBeInTheDocument()
    expect(screen.queryByTestId('timeline-searching')).toBeNull()
  })

  it('says the whole graph could not be searched, with a way to try again (#171)', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    let fails = true
    getPage.mockImplementation((query: EventPageQuery) =>
      query.q && fails ? Promise.reject(new Error('down')) : Promise.resolve({ events: all.slice(4990, 4992), total: 2 })
    )
    render(
      <QueryClientProvider client={client}>
        <BrowserRouter>
          <TimelineView />
        </BrowserRouter>
      </QueryClientProvider>
    )
    const notice = await screen.findByTestId('not-searched')
    expect(notice).toHaveTextContent('The whole graph could not be searched. None of the events loaded match.')
    // Nothing loaded matches, but it is not known that nothing does.
    expect(screen.queryByTestId('empty-graph-filtered')).toBeNull()
    expect(screen.queryByTestId('timeline-searching')).toBeNull()

    // Some loaded match: 99 and 990 to 999.
    act(() => useGlobalStore.setState({ activeFilters: { ...filters, searchQuery: 'Event 99' } }))
    await waitFor(() => expect(screen.getByTestId('timeline')).toHaveTextContent('11'))
    expect(await screen.findByTestId('not-searched')).toHaveTextContent('These are the matches among the events loaded.')

    fails = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByTestId('not-searched')).toBeNull())
  })

  it('offline, says so instead of searching for ever, and searches once back online (#171)', async () => {
    onlineManager.setOnline(false)
    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={client}>
          <BrowserRouter>
            <TimelineView />
          </BrowserRouter>
        </QueryClientProvider>
      )
      expect(await screen.findByTestId('not-searched')).toHaveTextContent('You are offline: the rest is searched when you are back online.')
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
      act(() => onlineManager.setOnline(true))
      expect(await screen.findByTestId('timeline-searching')).toBeInTheDocument()
    } finally {
      onlineManager.setOnline(true)
    }
  })

  it('opened on the whole history, reads no window of it, and hands the canvas the counts only while they hold (#171)', async () => {
    useGlobalStore.setState({ activeFilters: { ...filters, searchQuery: '' } })
    // The arc spans it all, so the canvas says what is in view once, before the overview is there.
    const [start_time, end_time] = [all[0]!.timestamp, all[4999]!.timestamp]
    const age = { id: 'age', name: 'The age', description: '', start_time, end_time, level: 0, parent_arc_id: null, created_at: '', updated_at: '' }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = () => (
      <QueryClientProvider client={client}>
        <BrowserRouter>
          <TimelineView />
        </BrowserRouter>
      </QueryClientProvider>
    )
    // The canvas comes with the events, a moment after the view.
    vi.mocked(useEvents).mockReturnValue({ data: undefined, isLoading: true, error: null } as never)
    const { rerender } = render(view())
    vi.mocked(useEvents).mockReturnValue({ data: all.slice(0, 1000), isLoading: false, error: null } as never)
    vi.mocked(useArcs).mockReturnValue({ data: [age], isLoading: false, error: null } as never)
    rerender(view())
    await waitFor(() => expect(canvas.props?.periods?.whole.total).toBe(5000))
    await act(() => new Promise((resolve) => setTimeout(resolve, WINDOW_SETTLE_MS * 2)))
    expect(getPage.mock.calls.filter(([q]) => q.startTime)).toEqual([])
    expect(canvas.props?.searched).toBe(false)

    // The confidence filter is the view's own: the server's counts are not of what it leaves.
    act(() => useGlobalStore.setState({ activeFilters: { ...filters, searchQuery: '', confidenceThreshold: 0.5 } }))
    expect(canvas.props?.periods ?? null).toBeNull()
  })
})
