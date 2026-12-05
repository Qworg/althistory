/**
 * The timeline of a graph past a thousand events while the server applies
 * the filters (#106): until it has answered for them, nothing matching among
 * the events at hand is not an answer, so the view says it is searching
 * rather than that nothing matches.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter } from 'react-router'
import { TimelineView } from './TimelineView'
import { useEvents } from '@/hooks/useEvents'
import { useArcs } from '@/hooks/useArcs'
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
vi.mock('@/components/timeline/Timeline', () => ({
  Timeline: ({ events }: TimelineProps) => <div data-testid="timeline">{events.length}</div>,
}))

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
    getPage = vi.spyOn(apiClient.events, 'getPage').mockImplementation((query: EventPageQuery) => {
      // The search's answer waits for the test; the rest answers at once.
      if (query.q) return new Promise<EventPage>((resolve) => (answer = resolve))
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
})
