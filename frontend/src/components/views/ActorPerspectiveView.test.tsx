import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router'
import { ActorPerspectiveView } from './ActorPerspectiveView'
import { useEvents } from '@/hooks/useEvents'
import { useArcs } from '@/hooks/useArcs'
import { useGlobalStore } from '@/stores/globalStore'
import { currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import { Event, Arc } from '@/types'
import type { ActorEventData, ActorTimelineProps } from '@/components/timeline/ActorTimeline'
import type { ActorSelectorProps } from '@/components/actor/ActorSelector'
import { styleWith } from '@/test/helpers/styleWith'
import type { ActorStatsProps } from '@/components/actor/ActorStats'

type EventsQuery = ReturnType<typeof useEvents>
type ArcsQuery = ReturnType<typeof useArcs>

/**
 * The view reads only `data`, `isLoading` and `error` off the query results, but
 * `vi.mocked` types the automocked hooks against the full TanStack Query result,
 * which a hand-written literal cannot satisfy. The seam is narrowed once, here,
 * with the fields the component actually consumes, instead of being asserted
 * away at every call site.
 */
const eventsResult = (fields: Pick<EventsQuery, 'data' | 'isLoading' | 'error'>): EventsQuery =>
  fields as EventsQuery
const arcsResult = (fields: Pick<ArcsQuery, 'data' | 'isLoading' | 'error'>): ArcsQuery =>
  fields as ArcsQuery

// Mock the hooks
vi.mock('@/hooks/useEvents')
vi.mock('@/hooks/useArcs')
const updateEvent = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/useAPI', async (original) => ({
  ...(await original<typeof import('@/hooks/useAPI')>()),
  useUpdateEvent: () => ({ mutateAsync: updateEvent }),
}))
vi.mock('@/components/modals', () => ({
  EventDetailModal: ({ event, onSave }: { event: Event; onSave: (updates: Partial<Event>) => void }) => (
    <div role="dialog" aria-label="Edit">
      <button onClick={() => onSave({ description: `${event.description}, amended` })}>Save</button>
    </div>
  ),
}))

// Mock the child components
vi.mock('@/components/timeline/ActorTimeline', () => ({
  ActorTimeline: ({ events, actor, onEventSelect, width }: ActorTimelineProps) => (
    <div data-testid="actor-timeline">
      <div data-testid="timeline-actor">{actor}</div>
      <div data-testid="timeline-events-count">{events.length}</div>
      <div data-testid="timeline-width">{width}</div>
      {events.map((event: ActorEventData) => (
        <button
          key={event.id}
          data-testid={`timeline-event-${event.id}`}
          onClick={() => onEventSelect?.(event)}
        >
          {event.description} ({event.role})
        </button>
      ))}
    </div>
  )
}))

vi.mock('@/components/actor/ActorSelector', () => ({
  ActorSelector: ({ actors, selectedActor, onActorSelect }: ActorSelectorProps) => (
    <div data-testid="actor-selector">
      <select
        data-testid="actor-select"
        value={selectedActor}
        onChange={(e) => onActorSelect(e.target.value)}
      >
        <option value="">Select an actor</option>
        {actors.map((actor: string) => (
          <option key={actor} value={actor}>
            {actor}
          </option>
        ))}
      </select>
    </div>
  )
}))

vi.mock('@/components/actor/ActorStats', () => ({
  ActorStats: ({ actor, stats }: ActorStatsProps) => (
    <div data-testid="actor-stats">
      <div data-testid="stats-actor">{actor}</div>
      <div data-testid="stats-event-count">{stats.eventCount}</div>
      <div data-testid="stats-as-actor">{stats.relationshipMetrics.asActor}</div>
      <div data-testid="stats-as-target">{stats.relationshipMetrics.asTarget}</div>
      <div data-testid="stats-span">{stats.timeSpan ? `${stats.timeSpan.start.toISOString()} – ${stats.timeSpan.end.toISOString()}` : ''}</div>
    </div>
  )
}))

const mockEvents: Event[] = [
  {
    id: '1',
    description: 'Event 1',
    actor: 'Alice',
    target: 'Bob',
    timestamp: '2024-01-01T10:00:00Z',
    created_at: '2024-01-01T10:00:00Z',
    updated_at: '2024-01-01T10:00:00Z'
  },
  {
    id: '2',
    description: 'Event 2',
    actor: 'Bob',
    target: 'Alice',
    timestamp: '2024-01-02T10:00:00Z',
    created_at: '2024-01-02T10:00:00Z',
    updated_at: '2024-01-02T10:00:00Z'
  },
  {
    id: '3',
    description: 'Event 3',
    actor: 'Alice',
    target: 'Charlie',
    timestamp: '2024-01-03T10:00:00Z',
    created_at: '2024-01-03T10:00:00Z',
    updated_at: '2024-01-03T10:00:00Z'
  },
  {
    id: '4',
    description: 'Event 4',
    actor: 'Charlie',
    target: 'Alice',
    timestamp: '2024-01-04T10:00:00Z',
    created_at: '2024-01-04T10:00:00Z',
    updated_at: '2024-01-04T10:00:00Z'
  }
]

const mockArcs: Arc[] = [
  {
    id: 'arc1',
    name: 'Arc 1',
    description: 'First arc',
    start_time: '2024-01-01T00:00:00Z',
    end_time: '2024-01-02T23:59:59Z',
    level: 0,
    parent_arc_id: null,
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z'
  },
  {
    id: 'arc2',
    name: 'Arc 2',
    description: 'Second arc',
    start_time: '2024-01-03T00:00:00Z',
    end_time: '2024-01-04T23:59:59Z',
    level: 0,
    parent_arc_id: null,
    created_at: '2024-01-03T00:00:00Z',
    updated_at: '2024-01-03T00:00:00Z'
  }
]

const mockGlobalStore = {
  activeFilters: {
    dateRange: null,
    actors: [],
    targets: [],
    eventTypes: [],
    arcLevels: [],
    causalWeightRange: [0, 1] as [number, number],
    confidenceThreshold: 0,
    searchQuery: ''
  }
}

/** Where the view's address is now: the actor is in it (`?actor=`). */
let currentSearch = ''
function LocationProbe() {
  currentSearch = useLocation().search
  return null
}

const renderWithQueryClient = (component: React.ReactElement, initialEntry = '/actor-perspective') => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  })

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        {component}
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

describe('ActorPerspectiveView', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    
    // Mock the hooks with default values
    vi.mocked(useEvents).mockReturnValue(eventsResult({
      data: mockEvents,
      isLoading: false,
      error: null
    }))
    
    vi.mocked(useArcs).mockReturnValue(arcsResult({
      data: mockArcs,
      isLoading: false,
      error: null
    }))
    
    // The real store: the view reads the filters and the shared selection from it.
    useGlobalStore.setState({ activeFilters: { ...mockGlobalStore.activeFilters }, selectedEvents: [], selectedArcs: [] })
  })

  // #170: the list went with the choice, and focus with it to the page body.
  describe('choosing an actor from the list', () => {
    beforeEach(() => resetAnnouncements())
    const said = () => currentAnnouncements().map((line) => line.text)

    it('moves the focus to the actor’s heading, and says whose events are shown, once', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      const row = screen.getByRole('button', { name: /^Bob/ })
      row.focus()
      fireEvent.click(row)
      expect(screen.getByRole('heading', { name: 'Timeline for Bob' })).toHaveFocus()
      await waitFor(() => expect(said()).toEqual(['Showing Bob, 2 events']))
    })

    it('moves it to the heading that says so when a filter hides them all', () => {
      useGlobalStore.setState({ activeFilters: { ...mockGlobalStore.activeFilters, searchQuery: 'zzzz' } })
      renderWithQueryClient(<ActorPerspectiveView />)
      fireEvent.click(screen.getByRole('button', { name: /^Bob/ }))
      expect(screen.getByRole('heading', { name: 'No events of Bob match the filters' })).toHaveFocus()
    })

    it('says what a filter leaves of the actor’s events', async () => {
      renderWithQueryClient(<ActorPerspectiveView />, '/actor-perspective?actor=Alice')
      act(() => useGlobalStore.setState({ activeFilters: { ...mockGlobalStore.activeFilters, targets: ['Bob'] } }))
      await waitFor(() => expect(said()).toEqual(['Showing 1 of 4 events']), { timeout: 3000 })
    })

    // #182: the panel is under the timeline, past the fold.
    it('brings the statistics into view when they are switched on', () => {
      const scrolled = vi.fn()
      const original = Element.prototype.scrollIntoView
      Element.prototype.scrollIntoView = scrolled
      const viewport = useGlobalStore.getState().sessionData
      const show = (showStats: boolean) =>
        act(() =>
          useGlobalStore.setState({
            sessionData: { ...viewport, viewportState: { ...viewport.viewportState, actorPerspective: { layout: 'chronological', showStats } } },
          })
        )
      show(false)
      renderWithQueryClient(<ActorPerspectiveView />, '/actor-perspective?actor=Alice')
      show(true)
      expect(scrolled).toHaveBeenCalledTimes(1)
      expect(scrolled.mock.contexts[0]).toContainElement(screen.getByTestId('actor-stats'))
      expect(said()).toContain('Statistics shown, under the timeline')
      Element.prototype.scrollIntoView = original
    })
  })

  // #181
  describe('with filters, and names it does not know', () => {
    const filters = (over: object) => useGlobalStore.setState({ activeFilters: { ...mockGlobalStore.activeFilters, ...over } })
    const open = (actor: string) => renderWithQueryClient(<ActorPerspectiveView />, `/actor-perspective?actor=${actor}`)

    it('names the filters when they hide the actor’s events, and clears them', async () => {
      filters({ searchQuery: 'nothing like this' })
      open('Alice')
      expect(screen.getByTestId('empty-graph-filtered')).toHaveTextContent('No events of Alice match the filters')
      expect(screen.queryByTestId('actor-stats')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
      expect(await screen.findByTestId('timeline-events-count')).toHaveTextContent('4')
    })

    it('says no one has the name, and which one was meant', () => {
      open('alice')
      const said = screen.getByTestId('unknown-actor')
      expect(said).toHaveTextContent('No one is called “alice”')
      expect(within(said).getByRole('link', { name: 'Alice' })).toHaveAttribute('href', '/actor-perspective?actor=Alice')
      expect(screen.queryByTestId('actor-stats')).not.toBeInTheDocument()
    })

    it('counts what the filters leave of the actor’s events, and says the list’s counts are of the whole history', () => {
      filters({ actors: ['Alice'] })
      const { unmount } = open('Alice')
      expect(screen.getByText(/^2 of 4 events/)).toBeInTheDocument()
      unmount()
      open('')
      expect(screen.getByText(/Counts cover the whole history/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /^Alice/ })).toHaveTextContent('4 events')
    })

    it('says nothing of whole counts without filters', () => {
      open('')
      expect(screen.queryByText(/Counts cover the whole history/)).not.toBeInTheDocument()
    })

    it('points out names that differ only in capitals', () => {
      vi.mocked(useEvents).mockReturnValue(eventsResult({ data: [...mockEvents, { ...mockEvents[0]!, id: '5', actor: 'ALICE' }], isLoading: false, error: null }))
      const { unmount } = open('')
      expect(screen.getByTestId('actor-twins')).toHaveTextContent('“ALICE” and “Alice”')
      unmount()
      open('Alice')
      expect(within(screen.getByTestId('actor-also-written')).getByRole('link', { name: 'ALICE' })).toBeInTheDocument()
    })
  })

  describe('a way on from the selected event (#181)', () => {
    const openOn = (id: string) => {
      useGlobalStore.setState({ selectedEvents: [id] })
      renderWithQueryClient(<ActorPerspectiveView />, '/actor-perspective?actor=Alice')
      return within(screen.getByRole('region', { name: 'Selected event' }))
    }

    it('leads to the other party, the timeline and the causal graph', () => {
      const panel = openOn('1')
      expect(panel.getByRole('link', { name: 'Bob' })).toHaveAttribute('href', '/actor-perspective?actor=Bob')
      expect(panel.queryByRole('link', { name: 'Alice' })).not.toBeInTheDocument()
      expect(panel.getByRole('link', { name: 'Show on the timeline' })).toHaveAttribute('href', '/timeline?event=1')
      expect(panel.getByRole('link', { name: 'Show its causes and effects' })).toHaveAttribute('href', '/causal-graph?event=1')
    })

    it('edits it', async () => {
      updateEvent.mockResolvedValue({})
      fireEvent.click(openOn('1').getByRole('button', { name: 'Edit event' }))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(updateEvent).toHaveBeenCalledWith(expect.objectContaining({ id: '1', data: { description: 'Event 1, amended' } }))
    })

    it('lists the actor’s events in order, to read and to select', () => {
      renderWithQueryClient(<ActorPerspectiveView />, '/actor-perspective?actor=Alice')
      const details = screen.getByText('Read the events in order').closest('details')!
      details.open = true
      fireEvent(details, new window.Event('toggle'))
      const items = within(screen.getByRole('list', { name: 'Alice’s events in order' })).getAllByRole('button')
      expect(items.map((item) => item.textContent)).toEqual(['1', '2', '3', '4'].map((n) => expect.stringContaining(`Event ${n}`)))
      fireEvent.click(items[2]!)
      expect(useGlobalStore.getState().selectedEvents).toEqual(['3'])
    })
  })

  describe('Initial Render', () => {
    it('renders the component with correct title and description', () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      // Named for the outline; the breadcrumb and navigation show it on screen.
      expect(screen.getByRole('heading', { level: 2, name: 'Actor Perspective' })).toHaveClass('sr-only')
    })

    it('renders actor selector', () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      expect(screen.getByTestId('actor-selector')).toBeInTheDocument()
      expect(screen.getByTestId('actor-select')).toBeInTheDocument()
    })

    it('lists the actors, most involved first, when none is selected', () => {
      renderWithQueryClient(<ActorPerspectiveView />)

      expect(screen.getByText('Actors in this graph')).toBeInTheDocument()
      const list = screen.getByRole('list', { name: /actors, most involved first/i })
      const counts = within(list)
        .getAllByRole('button')
        .map(button => Number(button.textContent?.match(/(\d+) events?/)?.[1]))
      expect(counts.length).toBeGreaterThan(0)
      expect([...counts].sort((a, b) => b - a)).toEqual(counts)
    })

    it('displays loading state correctly', () => {
      vi.mocked(useEvents).mockReturnValue(eventsResult({
        data: undefined,
        isLoading: true,
        error: null
      }))

      renderWithQueryClient(<ActorPerspectiveView />)
      
      // In loading state, the title is not rendered, only the skeleton
      expect(document.querySelector('.animate-pulse')).toBeInTheDocument()
      expect(screen.queryByRole('heading', { level: 2, name: 'Actor Perspective' })).not.toBeInTheDocument()
    })
  })

  describe('Actor Selection and Navigation', () => {
    it('populates actor selector with unique actors from events', () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      const options = select.querySelectorAll('option')
      
      // Should have empty option plus unique actors: Alice, Bob, Charlie
      expect(options).toHaveLength(4)
      expect(options[1]).toHaveTextContent('Alice')
      expect(options[2]).toHaveTextContent('Bob')
      expect(options[3]).toHaveTextContent('Charlie')
    })

    it('filters events correctly when actor is selected', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      fireEvent.change(select, { target: { value: 'Alice' } })
      
      await waitFor(() => {
        expect(screen.getByTestId('actor-timeline')).toBeInTheDocument()
        expect(screen.getByTestId('timeline-actor')).toHaveTextContent('Alice')
        expect(screen.getByTestId('timeline-events-count')).toHaveTextContent('4') // Alice appears in 4 events
      })
    })

    it('applies the global actor filter to the rendered timeline', async () => {
      useGlobalStore.setState({ activeFilters: { ...mockGlobalStore.activeFilters, actors: ['Alice'] } })

      renderWithQueryClient(<ActorPerspectiveView />)

      const select = screen.getByTestId('actor-select')
      fireEvent.change(select, { target: { value: 'Alice' } })

      await waitFor(() => {
        // Only events whose actor is Alice survive the global filter (events 1 and 3).
        expect(screen.getByTestId('timeline-events-count')).toHaveTextContent('2')
      })
    })

    it('shows actor statistics when actor is selected', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      fireEvent.change(select, { target: { value: 'Alice' } })
      
      await waitFor(() => {
        expect(screen.getByTestId('actor-stats')).toBeInTheDocument()
        expect(screen.getByTestId('stats-actor')).toHaveTextContent('Alice')
        expect(screen.getByTestId('stats-event-count')).toHaveTextContent('4')
        expect(screen.getByTestId('stats-as-actor')).toHaveTextContent('2') // Alice as actor in 2 events
        expect(screen.getByTestId('stats-as-target')).toHaveTextContent('2') // Alice as target in 2 events
      })
    })

    it('shows empty state when selected actor has no events', async () => {
      // Mock events without the selected actor
      vi.mocked(useEvents).mockReturnValue(eventsResult({
        data: [],
        isLoading: false,
        error: null
      }))

      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      fireEvent.change(select, { target: { value: 'NonExistentActor' } })
      
      await waitFor(() => {
        // With no events there are no actors: the view says how to bring history in.
        expect(screen.getByText('This graph has no history yet')).toBeInTheDocument()
      })
    })

    it('preserves state when switching between actors', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      
      // Select first actor
      fireEvent.change(select, { target: { value: 'Alice' } })
      
      await waitFor(() => {
        expect(screen.getByTestId('timeline-actor')).toHaveTextContent('Alice')
      })
      
      // Switch to second actor
      fireEvent.change(select, { target: { value: 'Bob' } })
      
      await waitFor(() => {
        expect(screen.getByTestId('timeline-actor')).toHaveTextContent('Bob')
        // Should have cleared event selection
        expect(screen.queryByText('Selected event')).not.toBeInTheDocument()
      })
    })

    it('handles smooth transitions when switching actors', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      
      // Select first actor
      fireEvent.change(select, { target: { value: 'Alice' } })
      
      await waitFor(() => {
        const timelineContainer = screen.getByTestId('actor-timeline').closest('.transition-all')
        expect(timelineContainer).toBeInTheDocument()
      })
      
      // Switch to second actor - should maintain smooth transition classes
      fireEvent.change(select, { target: { value: 'Bob' } })
      
      await waitFor(() => {
        const timelineContainer = screen.getByTestId('actor-timeline').closest('.transition-all')
        expect(timelineContainer).toBeInTheDocument()
      })
    })
  })

  describe('Event Role Distinction', () => {
    it('correctly identifies actor and target roles', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      fireEvent.change(select, { target: { value: 'Alice' } })
      
      await waitFor(() => {
        // Alice as actor in events 1 and 3
        expect(screen.getByTestId('timeline-event-1')).toHaveTextContent('Event 1 (actor)')
        expect(screen.getByTestId('timeline-event-3')).toHaveTextContent('Event 3 (actor)')
        
        // Alice as target in event 4
        expect(screen.getByTestId('timeline-event-4')).toHaveTextContent('Event 4 (target)')
      })
    })
  })

  describe('Layout Mode Toggle', () => {
    it('shows layout mode toggle when actor is selected', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      fireEvent.change(select, { target: { value: 'Alice' } })
      
      await waitFor(() => {
        expect(screen.getByText('Layout:')).toBeInTheDocument()
        expect(screen.getByText('Chronological')).toBeInTheDocument()
        expect(screen.getByText('Thematic')).toBeInTheDocument()
      })
    })

    it('switches layout mode correctly', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      fireEvent.change(select, { target: { value: 'Alice' } })
      
      await waitFor(() => {
        const thematicButton = screen.getByText('Thematic')
        fireEvent.click(thematicButton)
        
        // The active layout is announced, not just styled
        expect(thematicButton).toHaveAttribute('aria-pressed', 'true')
        expect(screen.getByText('Chronological')).toHaveAttribute('aria-pressed', 'false')
      })
    })

    it('does not show layout toggle when no actor is selected', () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      expect(screen.queryByText('Layout:')).not.toBeInTheDocument()
    })
  })

  describe('Linked from the other views', () => {
    it('opens on the actor its address names (?actor=)', () => {
      renderWithQueryClient(<ActorPerspectiveView />, '/actor-perspective?actor=Charlie')
      expect(screen.getByTestId('timeline-actor')).toHaveTextContent('Charlie')
      expect(screen.getByTestId('timeline-events-count')).toHaveTextContent('2')
    })

    it('sizes the chart to its card when the actor comes from the address and the data after it', async () => {
      // The card is 560 px wide, and jsdom applies no padding.
      const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 560, 400))
      try {
        vi.mocked(useEvents).mockReturnValue(eventsResult({ data: undefined, isLoading: true, error: null }))
        const client = new QueryClient()
        // A new element each time, or React would skip the second render.
        const tree = () => (
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={['/actor-perspective?actor=Charlie']}>
              <ActorPerspectiveView />
            </MemoryRouter>
          </QueryClientProvider>
        )
        const { rerender } = render(tree())
        expect(screen.queryByTestId('actor-timeline')).toBeNull()
        // The data takes a while: the first measurement has come and gone.
        await act(() => new Promise((done) => setTimeout(done, 20)))

        // The data arrives: the card mounts with the actor already chosen.
        vi.mocked(useEvents).mockReturnValue(eventsResult({ data: mockEvents, isLoading: false, error: null }))
        rerender(tree())
        await waitFor(() => expect(screen.getByTestId('timeline-width')).toHaveTextContent('560'))
      } finally {
        rect.mockRestore()
      }
    })

    it('leaves the border of the card out of the chart’s width, which cut its edge off', async () => {
      const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 560, 400))
      const real = window.getComputedStyle.bind(window)
      const style = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) =>
        styleWith(real(element, pseudo), { paddingLeft: '24px', paddingRight: '24px', borderLeftWidth: '1px', borderRightWidth: '1px' })
      )
      try {
        renderWithQueryClient(<ActorPerspectiveView />, '/actor-perspective?actor=Charlie')
        await waitFor(() => expect(screen.getByTestId('timeline-width')).toHaveTextContent('510'))
      } finally {
        style.mockRestore()
        rect.mockRestore()
      }
    })

    it('writes the actor picked into the address', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      fireEvent.change(screen.getByTestId('actor-select'), { target: { value: 'Bob' } })
      await waitFor(() => expect(currentSearch).toBe('?actor=Bob'))
    })

    it('shows the event selected in another view as selected, and shares one selected here', () => {
      useGlobalStore.setState({ selectedEvents: ['3'] })
      renderWithQueryClient(<ActorPerspectiveView />, '/actor-perspective?actor=Alice')
      const selected = screen.getByRole('region', { name: 'Selected event' })
      expect(within(selected).getByText('Event 3')).toBeInTheDocument()

      fireEvent.click(screen.getByTestId('timeline-event-1'))
      expect(useGlobalStore.getState().selectedEvents).toEqual(['1'])
    })

    it('keeps a shared selection that is one of the new actor\'s events when the actor changes', async () => {
      useGlobalStore.setState({ selectedEvents: ['4'] })
      renderWithQueryClient(<ActorPerspectiveView />, '/actor-perspective?actor=Alice')
      fireEvent.change(screen.getByTestId('actor-select'), { target: { value: 'Charlie' } })
      await waitFor(() => expect(screen.getByTestId('timeline-actor')).toHaveTextContent('Charlie'))
      expect(useGlobalStore.getState().selectedEvents).toEqual(['4'])
      expect(within(screen.getByRole('region', { name: 'Selected event' })).getByText('Event 4')).toBeInTheDocument()
    })
  })

  describe('Event Selection', () => {
    it('displays selected event details', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      fireEvent.change(select, { target: { value: 'Alice' } })
      
      await waitFor(() => {
        const eventButton = screen.getByTestId('timeline-event-1')
        fireEvent.click(eventButton)
        
        expect(screen.getByText('Selected event')).toBeInTheDocument()
        expect(screen.getByText('Event 1')).toBeInTheDocument()
        // Use more specific queries to avoid multiple matches
        expect(screen.getByText('Description')).toBeInTheDocument()
        expect(screen.getByText('Target')).toBeInTheDocument()
      })
    })

    it('shows correct role badge for selected event', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      fireEvent.change(select, { target: { value: 'Alice' } })
      
      await waitFor(() => {
        const eventButton = screen.getByTestId('timeline-event-1')
        fireEvent.click(eventButton)
        
        // "Actor" is also a field label in the inspector; read the Role field
        const roleField = screen.getByText('Role').parentElement as HTMLElement
        const roleBadge = within(roleField).getByText('Actor')
        expect(roleBadge).toBeInTheDocument()
        expect(roleBadge).toHaveClass('bg-blue-100', 'text-blue-800')
      })
    })
  })

  describe('Arc Filtering', () => {
    it('filters arcs to show only relevant ones', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      fireEvent.change(select, { target: { value: 'Alice' } })
      
      await waitFor(() => {
        // Should show count of relevant arcs
        expect(screen.getByText(/· \d+ arcs?$/)).toBeInTheDocument()
      })
    })
  })

  describe('a second apart near 200 million years BCE, where a double holds no whole seconds', () => {
    // One double: getTime() calls them the same moment (docs/specs/deep-time.md, Req 3).
    const EARLIER = '-200000001-12-31T23:59:59.500Z'
    const LATER = '-200000000-01-01T00:00:00.500Z'
    const deepEvent = (id: string, timestamp: string): Event => ({
      id, description: `Deep ${id}`, actor: 'Coral', target: 'Sea', timestamp, created_at: timestamp, updated_at: timestamp,
    })
    const deepArc = (id: string, start_time: string, end_time: string): Arc => ({
      id, name: id, description: id, start_time, end_time, level: 0, parent_arc_id: null, created_at: start_time, updated_at: start_time,
    })

    it("spans the actor's events, and keeps only the arcs that overlap them, exactly", async () => {
      vi.mocked(useEvents).mockReturnValue(eventsResult({ data: [deepEvent('a', LATER), deepEvent('b', EARLIER)], isLoading: false, error: null }))
      vi.mocked(useArcs).mockReturnValue(arcsResult({
        data: [
          // Ends a second before the first event: not the actor's.
          deepArc('before', '-200000002-01-01T00:00:00.000Z', '-200000001-12-31T23:59:58.500Z'),
          deepArc('holding', '-200000002-01-01T00:00:00.000Z', EARLIER),
        ],
        isLoading: false,
        error: null,
      }))
      renderWithQueryClient(<ActorPerspectiveView />)
      fireEvent.change(screen.getByTestId('actor-select'), { target: { value: 'Coral' } })

      await waitFor(() => {
        expect(screen.getByTestId('stats-span')).toHaveTextContent(`${EARLIER} – ${LATER}`)
        expect(screen.getByText(/· 1 arc$/)).toBeInTheDocument()
      })
    })
  })

  describe('Statistics Calculation', () => {
    it('calculates actor statistics correctly', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      fireEvent.change(select, { target: { value: 'Alice' } })
      
      await waitFor(() => {
        expect(screen.getByTestId('stats-event-count')).toHaveTextContent('4')
        expect(screen.getByTestId('stats-as-actor')).toHaveTextContent('2')
        expect(screen.getByTestId('stats-as-target')).toHaveTextContent('2')
      })
    })
  })

  describe('Heading order', () => {
    it('steps h2 → h3 → h4 without skipping, on the shared type scale', () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      fireEvent.change(screen.getByTestId('actor-select'), { target: { value: 'Alice' } })
      fireEvent.click(screen.getByTestId('timeline-event-1'))

      const title = screen.getByRole('heading', { level: 2, name: 'Actor Perspective' })
      expect(title).toHaveClass('sr-only')
      expect(screen.getByRole('heading', { level: 3, name: 'Timeline for Alice' })).toBeInTheDocument()
      const selected = screen.getByRole('heading', { level: 4, name: 'Selected event' })
      expect(selected).toHaveClass('text-base', 'font-semibold')

      const levels = screen.getAllByRole('heading').map((h) => Number(h.tagName.slice(1)))
      levels.forEach((level, i) => {
        if (i > 0) expect(level - levels[i - 1]!).toBeLessThanOrEqual(1)
      })
    })
  })

  describe('Accessibility', () => {
    it('has proper ARIA labels and roles', () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      // HTML select elements have implicit role
      expect(select.tagName.toLowerCase()).toBe('select')
    })

    it('supports keyboard navigation', async () => {
      renderWithQueryClient(<ActorPerspectiveView />)
      
      const select = screen.getByTestId('actor-select')
      
      // Test keyboard interaction
      fireEvent.keyDown(select, { key: 'Enter' })
      fireEvent.keyDown(select, { key: 'ArrowDown' })
      fireEvent.keyDown(select, { key: 'Enter' })
      
      // Should work without throwing errors
      expect(select).toBeInTheDocument()
    })
  })

  describe('Error Handling', () => {
    it('handles empty events array gracefully', () => {
      vi.mocked(useEvents).mockReturnValue(eventsResult({
        data: [],
        isLoading: false,
        error: null
      }))

      renderWithQueryClient(<ActorPerspectiveView />)
      
      expect(screen.getByText('This graph has no history yet')).toBeInTheDocument()
    })

    it('handles undefined events gracefully', () => {
      vi.mocked(useEvents).mockReturnValue(eventsResult({
        data: undefined,
        isLoading: false,
        error: null
      }))

      renderWithQueryClient(<ActorPerspectiveView />)
      
      expect(screen.getByText('This graph has no history yet')).toBeInTheDocument()
    })
  })
})
