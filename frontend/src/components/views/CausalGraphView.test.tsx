import { APIError } from '@/services/api'
import { READS, setBrowserKey } from '@/test/browserKey'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { CausalGraphView } from './CausalGraphView'
import { useEvents, useCausalRelationships, useDeleteEvent } from '@/hooks/useAPI'
import { useGlobalStore } from '@/stores/globalStore'
import type { Event, CausalRelationship } from '@/types'
import type { CausalGraphComponentProps } from '@/components/causal-graph'

vi.mock('@/hooks/useAPI', () => ({
  useEvents: vi.fn(),
  useCausalRelationships: vi.fn(),
  useDeleteCausalLink: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useUpdateCausalLink: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useDeleteEvent: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useRestoreEvent: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useCreateEvent: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useCreateCausalLink: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
  useUpdateEvent: vi.fn(() => ({ mutateAsync: vi.fn(), isPending: false })),
}))

vi.mock('@/components/causal-graph', () => ({
  CausalGraphComponent: ({ events, causalRelationships, focusEventId, onNodeClick, onNodeContextMenu, onRelationshipContextMenu }: CausalGraphComponentProps) => (
    <div data-testid="causal-graph-component">
      {events?.[0] && (
        <button data-testid="context-first-event" onClick={() => onNodeContextMenu?.(events[0]!, { x: 10, y: 10 })}>
          Event menu
        </button>
      )}
      {causalRelationships?.[0] && (
        <button data-testid="context-first-link" onClick={() => onRelationshipContextMenu?.(causalRelationships[0]!, { x: 10, y: 10 })}>
          Link menu
        </button>
      )}
      <span data-testid="rendered-events-count">{events?.length ?? 0}</span>
      <span data-testid="rendered-rel-count">{causalRelationships?.length ?? 0}</span>
      <span data-testid="focus-event-id">{focusEventId ?? ''}</span>
      {events?.[0] && (
        <button data-testid="select-first-event" onClick={() => onNodeClick?.(events[0]!)}>
          Select First
        </button>
      )}
    </div>
  )
}))

const mockUseEvents = vi.mocked(useEvents)
const mockUseCausalRelationships = vi.mocked(useCausalRelationships)

const sampleEvents: Event[] = [
  {
    id: 'e1',
    description: 'Event One',
    actor: 'Actor A',
    target: 'Target B',
    timestamp: '2023-01-01T00:00:00.000Z',
    created_at: '2023-01-01T00:00:00.000Z',
    updated_at: '2023-01-01T00:00:00.000Z'
  },
  {
    id: 'e2',
    description: 'Event Two',
    actor: 'Actor B',
    target: 'Target C',
    timestamp: '2023-01-02T00:00:00.000Z',
    created_at: '2023-01-02T00:00:00.000Z',
    updated_at: '2023-01-02T00:00:00.000Z'
  }
]

const sampleRelationships: CausalRelationship[] = [
  {
    id: 'r1',
    cause_event_id: 'e1',
    effect_event_id: 'e2',
    weight: 0.8,
    confidence: 0.9,
    relationship_type: 'direct',
    evidence: 'Direct observation',
    created_at: '2023-01-01T00:00:00.000Z',
    updated_at: '2023-01-01T00:00:00.000Z'
  }
]

function renderWithClient(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false }
    }
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>
  )
}

describe('CausalGraphView', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useGlobalStore.getState().clearFilters()
    useGlobalStore.getState().clearSelection()
  })

  it('renders loading state when queries are loading', () => {
    mockUseEvents.mockReturnValue({
      data: [],
      isLoading: true
    } as unknown as ReturnType<typeof useEvents>)
    mockUseCausalRelationships.mockReturnValue({
      data: [],
      isLoading: false
    } as unknown as ReturnType<typeof useCausalRelationships>)

    renderWithClient(<CausalGraphView />)

    expect(screen.getByText('Loading the causal graph…')).toBeInTheDocument()
  })

  it('renders empty state when there are no events without retaining ghost state', () => {
    mockUseEvents.mockReturnValue({
      data: [],
      isLoading: false
    } as unknown as ReturnType<typeof useEvents>)
    mockUseCausalRelationships.mockReturnValue({
      data: [],
      isLoading: false
    } as unknown as ReturnType<typeof useCausalRelationships>)

    renderWithClient(<CausalGraphView />)

    expect(screen.getByText('This graph has no history yet')).toBeInTheDocument()
    expect(screen.queryByTestId('causal-graph-component')).not.toBeInTheDocument()
    expect(screen.getByText('0 events · 0 links')).toBeInTheDocument()
  })

  it('passes filtered events and relationships directly to CausalGraphComponent', () => {
    mockUseEvents.mockReturnValue({
      data: sampleEvents,
      isLoading: false
    } as unknown as ReturnType<typeof useEvents>)
    mockUseCausalRelationships.mockReturnValue({
      data: sampleRelationships,
      isLoading: false
    } as unknown as ReturnType<typeof useCausalRelationships>)

    renderWithClient(<CausalGraphView />)

    expect(screen.getByTestId('causal-graph-component')).toBeInTheDocument()
    expect(screen.getByTestId('rendered-events-count')).toHaveTextContent('2')
    expect(screen.getByTestId('rendered-rel-count')).toHaveTextContent('1')
    expect(screen.getByText('2 events · 1 link')).toBeInTheDocument()
  })

  it('forwards selected event id as focusEventId to CausalGraphComponent', () => {
    mockUseEvents.mockReturnValue({
      data: sampleEvents,
      isLoading: false
    } as unknown as ReturnType<typeof useEvents>)
    mockUseCausalRelationships.mockReturnValue({
      data: sampleRelationships,
      isLoading: false
    } as unknown as ReturnType<typeof useCausalRelationships>)

    renderWithClient(<CausalGraphView />)

    expect(screen.getByTestId('focus-event-id')).toHaveTextContent('')
    fireEvent.click(screen.getByTestId('select-first-event'))
    expect(screen.getByTestId('focus-event-id')).toHaveTextContent('e1')
  })

  it('clears the selection on Escape, as the timeline does', () => {
    mockUseEvents.mockReturnValue({ data: sampleEvents, isLoading: false } as unknown as ReturnType<typeof useEvents>)
    mockUseCausalRelationships.mockReturnValue({
      data: sampleRelationships,
      isLoading: false,
    } as unknown as ReturnType<typeof useCausalRelationships>)

    renderWithClient(<CausalGraphView />)
    fireEvent.click(screen.getByTestId('select-first-event'))
    expect(screen.getByTestId('focus-event-id')).toHaveTextContent('e1')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByTestId('focus-event-id')).toHaveTextContent('')
  })

  it('titles the view on the shared scale and names the selected event by what happened', () => {
    mockUseEvents.mockReturnValue({
      data: sampleEvents,
      isLoading: false
    } as unknown as ReturnType<typeof useEvents>)
    mockUseCausalRelationships.mockReturnValue({
      data: sampleRelationships,
      isLoading: false
    } as unknown as ReturnType<typeof useCausalRelationships>)

    renderWithClient(<CausalGraphView />)

    // The breadcrumb and navigation name the view; the heading is for the outline.
    const title = screen.getByRole('heading', { level: 2, name: 'Causal Graph' })
    expect(title).toHaveClass('sr-only')

    // The inspector takes room only once something is selected, then
    // describes it, and closes again from its own button.
    expect(screen.queryByTestId('causal-inspector')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('select-first-event'))
    const inspector = screen.getByTestId('causal-inspector')
    expect(within(inspector).getByText('Event One')).toBeInTheDocument()
    // The actor and the target each open the actor view on them.
    expect(within(inspector).getByRole('link', { name: 'Actor A' })).toHaveAttribute('href', '/actor-perspective?actor=Actor%20A')
    expect(within(inspector).getByRole('link', { name: 'Target B' })).toHaveAttribute('href', '/actor-perspective?actor=Target%20B')
    fireEvent.click(within(inspector).getByRole('button', { name: /Close the inspector/ }))
    expect(screen.queryByTestId('causal-inspector')).not.toBeInTheDocument()
  })

  it('shares the selected event with the other views, through the store', () => {
    mockUseEvents.mockReturnValue({ data: sampleEvents, isLoading: false } as unknown as ReturnType<typeof useEvents>)
    mockUseCausalRelationships.mockReturnValue({ data: sampleRelationships, isLoading: false } as unknown as ReturnType<typeof useCausalRelationships>)

    // Selected in another view: it is selected here on arrival.
    useGlobalStore.getState().setSelectedEvents(['e2'])
    renderWithClient(<CausalGraphView />)
    expect(within(screen.getByTestId('causal-inspector')).getByText('Event Two')).toBeInTheDocument()

    // Selected here: the store holds it for the next view.
    fireEvent.click(screen.getByTestId('select-first-event'))
    expect(useGlobalStore.getState().selectedEvents).toEqual(['e1'])

    // The toolbar's Clear Selection clears it here too.
    act(() => useGlobalStore.getState().clearSelection())
    expect(screen.queryByTestId('causal-inspector')).not.toBeInTheDocument()
  })

  describe('delete confirmation', () => {
    beforeEach(() => {
      mockUseEvents.mockReturnValue({ data: sampleEvents, isLoading: false } as unknown as ReturnType<typeof useEvents>)
      mockUseCausalRelationships.mockReturnValue({
        data: sampleRelationships,
        isLoading: false
      } as unknown as ReturnType<typeof useCausalRelationships>)
    })

    it('names the event, says its links go with it, and says how to get it back', () => {
      renderWithClient(<CausalGraphView />)
      fireEvent.click(screen.getByTestId('context-first-event'))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))

      const dialog = screen.getByRole('dialog')
      expect(dialog).toHaveTextContent('Delete event')
      expect(dialog).toHaveTextContent('Delete “Event One”? Its causal link goes with it.')
      expect(dialog).toHaveTextContent('Version history keeps the graph as it was, so you can restore it from Versions.')
      expect(dialog).not.toHaveTextContent(/cannot be undone/i)
    })

    it('names a link by its cause and effect', () => {
      renderWithClient(<CausalGraphView />)
      fireEvent.click(screen.getByTestId('context-first-link'))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))

      const dialog = screen.getByRole('dialog')
      expect(dialog).toHaveTextContent('Delete link')
      expect(dialog).toHaveTextContent('Delete the link from “Event One” to “Event Two”?')
      expect(dialog).not.toHaveTextContent(/cannot be undone/i)
    })
  })

  it('says a refused delete was refused, not that the network failed (#178)', async () => {
    useGlobalStore.setState({ errors: [] })
    mockUseEvents.mockReturnValue({ data: sampleEvents, isLoading: false } as unknown as ReturnType<typeof useEvents>)
    mockUseCausalRelationships.mockReturnValue({ data: sampleRelationships, isLoading: false } as unknown as ReturnType<typeof useCausalRelationships>)
    const refusal = new APIError('This browser’s key can’t change events (it needs write:events).', 403, 'PERMISSION_DENIED')
    vi.mocked(useDeleteEvent).mockReturnValue({ mutateAsync: vi.fn().mockRejectedValue(refusal), isPending: false } as unknown as ReturnType<typeof useDeleteEvent>)
    renderWithClient(<CausalGraphView />)
    fireEvent.click(screen.getByTestId('context-first-event'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^Delete/ }))
    })
    const notice = useGlobalStore.getState().errors[0]!
    expect(notice.message).toContain('it needs write:events')
    expect(notice.type).not.toBe('network')
  })

  it('keeps the cue line to one line per input (Draw Link explains itself on its button)', () => {
    mockUseEvents.mockReturnValue({ data: sampleEvents, isLoading: false } as unknown as ReturnType<typeof useEvents>)
    mockUseCausalRelationships.mockReturnValue({ data: [], isLoading: false } as unknown as ReturnType<typeof useCausalRelationships>)
    renderWithClient(<CausalGraphView />)
    expect(screen.getByText(/Click a node to inspect it/)).toBeInTheDocument()
    expect(screen.getByText(/^Tap a node to inspect it · drag to move the graph/)).toBeInTheDocument()
    expect(screen.queryByText(/Draw Link \(D\) links two selected events/)).not.toBeInTheDocument()
  })
})

describe('CausalGraphView with a key that may only read (#178)', () => {
  afterEach(() => setBrowserKey(null))

  it('holds back editing, linking and deleting in the menus, with the reasons', () => {
    setBrowserKey(READS)
    mockUseEvents.mockReturnValue({ data: sampleEvents, isLoading: false } as unknown as ReturnType<typeof useEvents>)
    mockUseCausalRelationships.mockReturnValue({ data: sampleRelationships, isLoading: false } as unknown as ReturnType<typeof useCausalRelationships>)
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><CausalGraphView /></MemoryRouter></QueryClientProvider>)
    fireEvent.click(screen.getByTestId('context-first-event'))
    for (const name of [/^Edit/, /^Add cause/, /^Add effect/, /^Delete/]) {
      expect(screen.getByRole('menuitem', { name })).toBeDisabled()
    }
    expect(screen.getByRole('menu')).toHaveAccessibleDescription('This browser’s key can’t change events (it needs write:events). This browser’s key can’t change links (it needs write:relationships).')
  })
})
