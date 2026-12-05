import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import { render as renderBare, screen, waitFor, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { queryKeys } from '@/hooks/useAPI'
import { act } from 'react'
import type { Core, CytoscapeOptions } from 'cytoscape'
import userEvent from '@testing-library/user-event'
import { CausalGraphComponent, type CausalGraphComponentProps } from './CausalGraphComponent'
import { useGlobalStore } from '@/stores/globalStore'
import { apiClient } from '@/services/api'
import { Event, CausalRelationship } from '@/types'
import {
  MockCytoscape
} from '@/test/__mocks__/cytoscape'
import {
  setupCytoscapeTestEnvironment,
  getEventHandlers
} from '@/test/helpers/cytoscapeTestHelpers'

/**
 * Shape of the store double created by the `vi.mock` factory below; the tests
 * assert against its action mocks and swap in per-test data through `_mockState`.
 */
interface MockStoreState {
  selectedEvents: string[]
  sessionData: {
    viewportState: {
      causalGraph: {
        layout: string
        nodePositions: Record<string, { x: number; y: number }>
      }
    }
  }
  updateSessionData: ReturnType<typeof vi.fn>
  addError: ReturnType<typeof vi.fn>
}

/** The mocked `useGlobalStore`, which supports both selector and plain calls. */
interface MockStoreHook {
  (selector?: (state: MockStoreState) => unknown): unknown
  getState: () => MockStoreState
  _mockState: MockStoreState
}

const mockStoreHook = useGlobalStore as unknown as MockStoreHook

// The assertions below reach for the store double's action mocks by name.
const mockGlobalStore = mockStoreHook._mockState

function newQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
}

/**
 * The canvas saves a drawn link through a mutation hook (useCreateCausalLink),
 * so it renders under a query client: every render here goes through this
 * one, and `rerender` keeps the client.
 */
function render(ui: React.ReactElement, client = newQueryClient()) {
  return renderBare(ui, {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  })
}

/**
 * The graph the canvas is given, as its caller passes it (#95: the canvas
 * reads no events or links from the store). A test swaps the arrays and
 * re-renders, as a refetch hands the canvas new ones.
 */
const graphData: { events: Event[]; causalRelationships: CausalRelationship[] } = {
  events: [],
  causalRelationships: []
}

/** The canvas, given `graphData` as its events and links. */
function Graph(props: Partial<CausalGraphComponentProps>) {
  return <CausalGraphComponent events={graphData.events} causalRelationships={graphData.causalRelationships} {...props} />
}

/**
 * `cytoscape` is an overloaded entry point (factory, registry accessor, registry
 * registrar). `vi.mocked` can only preserve the *last* overload, which returns
 * `void`, so the factory overload is restated here to give `mockReturnValue` the
 * right signature.
 */
const mockedCytoscape = vi.mocked(cytoscape) as unknown as Mock<
  (options?: CytoscapeOptions) => Core
>

// Mock dependencies
vi.mock('@/services/api')

// Mock the global store with getState support and selector support
vi.mock('@/stores/globalStore', () => {
  const mockState: MockStoreState = {
    selectedEvents: [],
    sessionData: {
      viewportState: {
        causalGraph: {
          layout: 'cose',
          nodePositions: {}
        }
      }
    },
    updateSessionData: vi.fn(),
    addError: vi.fn()
  }

  // Support both selector and no-selector usage
  const mockFn = vi.fn((selector?: (state: typeof mockState) => unknown) => {
    if (typeof selector === 'function') {
      return selector(mockState)
    }
    return mockState
  }) as unknown as MockStoreHook
  mockFn.getState = () => mockState
  mockFn._mockState = mockState

  return {
    useGlobalStore: mockFn
  }
})

// Mock Cytoscape
vi.mock('cytoscape')

// Import cytoscape after mocking
import cytoscape from 'cytoscape'

// Mock hooks
vi.mock('@/hooks/useCausalPathExploration', () => ({
  default: () => ({
    availablePaths: [],
    currentHighlight: null,
    navigationState: { isNavigating: false, currentPathIndex: 0, currentStepIndex: 0, autoAdvance: false, autoAdvanceInterval: 2000 },
    isLoading: false,
    startExploration: vi.fn(),
    stopExploration: vi.fn(),
    navigateToPath: vi.fn(),
    navigateToStep: vi.fn(),
    nextStep: vi.fn(),
    previousStep: vi.fn(),
    nextPath: vi.fn(),
    previousPath: vi.fn(),
    toggleAutoAdvance: vi.fn(),
    setAutoAdvanceInterval: vi.fn(),
    explorationOptions: { maxDepth: 3, minConfidence: 0.1, minWeight: 0.1, includeIndirect: true },
    updateExplorationOptions: vi.fn()
  })
}))

vi.mock('@/hooks/useCausalSuggestions', () => ({
  default: () => ({
    suggestions: [],
    isLoading: false,
    loadSuggestions: vi.fn(),
    acceptSuggestion: vi.fn(),
    rejectSuggestion: vi.fn(),
    hideSuggestion: vi.fn(),
    showAllSuggestions: vi.fn(),
    addFeedback: vi.fn()
  })
}))

// Mock child components
vi.mock('./CausalPathHighlighter', () => ({
  default: () => null
}))
vi.mock('./CausalChainNavigationControls', () => ({
  default: () => null
}))
vi.mock('./CausalSuggestionManager', () => ({
  default: () => null
}))
vi.mock('./CausalSuggestionOverlay', () => ({
  default: () => null
}))
vi.mock('./CausalGraphLayoutManager', () => ({
  CausalGraphLayoutManager: () => null
}))
vi.mock('./CausalGraphOverview', () => ({
  CausalGraphOverview: () => null
}))
vi.mock('./CausalGraphPerformanceManager', () => ({
  CausalGraphPerformanceManager: () => null
}))

const mockEvents: Event[] = [
  {
    id: 'event1',
    description: 'First event',
    actor: 'Actor A',
    target: 'Target A',
    timestamp: '2023-01-01T10:00:00Z',
    created_at: '2023-01-01T10:00:00Z',
    updated_at: '2023-01-01T10:00:00Z'
  },
  {
    id: 'event2',
    description: 'Second event',
    actor: 'Actor B',
    target: 'Target B',
    timestamp: '2023-01-01T11:00:00Z',
    created_at: '2023-01-01T11:00:00Z',
    updated_at: '2023-01-01T11:00:00Z'
  },
  {
    id: 'event3',
    description: 'Third event',
    actor: 'Actor C',
    target: 'Target C',
    timestamp: '2023-01-01T09:00:00Z', // Earlier than event1 for temporal validation test
    created_at: '2023-01-01T09:00:00Z',
    updated_at: '2023-01-01T09:00:00Z'
  }
]

const mockCausalRelationships: CausalRelationship[] = [
  {
    id: 'rel1',
    cause_event_id: 'event1',
    effect_event_id: 'event2',
    weight: 0.8,
    evidence: 'Strong evidence',
    confidence: 0.9,
    relationship_type: 'direct',
    created_at: '2023-01-01T12:00:00Z',
    updated_at: '2023-01-01T12:00:00Z'
  }
]

describe('CausalGraphComponent - Relationship Interactions', () => {
  const user = userEvent.setup()
  let mockCy: MockCytoscape

  beforeEach(() => {
    // Create a fresh mock for each test
    mockCy = setupCytoscapeTestEnvironment({
      events: mockEvents,
      relationships: mockCausalRelationships
    })

    // Set up cytoscape mock to return our instance
    mockedCytoscape.mockReturnValue(mockCy as unknown as Core)

    // The graph the canvas is given, and a fresh store double
    graphData.events = mockEvents
    graphData.causalRelationships = mockCausalRelationships
    const mockState = mockStoreHook._mockState
    if (mockState) {
      mockState.selectedEvents = []
      mockState.updateSessionData = vi.fn()
      mockState.addError = vi.fn()
    }
    vi.mocked(apiClient.causal.createLink).mockResolvedValue({
      id: 'new-rel',
      cause_event_id: 'event1',
      effect_event_id: 'event2',
      weight: 0.5,
      evidence: 'User-created relationship',
      confidence: 0.7,
      relationship_type: 'direct',
      created_at: '2023-01-01T13:00:00Z',
      updated_at: '2023-01-01T13:00:00Z'
    })
    vi.mocked(apiClient.causal.updateLink).mockResolvedValue({
      ...mockCausalRelationships[0]!,
      weight: 0.6
    })
    vi.mocked(apiClient.causal.deleteLink).mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('should render causal graph component', () => {
    render(<Graph />)
    expect(screen.getByText('Draw Link')).toBeInTheDocument()
  })

  it('should show draw link button', () => {
    render(<Graph />)
    expect(screen.getByText('Draw Link')).toBeInTheDocument()
  })

  it('should toggle link creation mode when draw link button is clicked', async () => {
    render(<Graph />)

    const drawLinkButton = screen.getByText('Draw Link')
    await user.click(drawLinkButton)

    await waitFor(() => {
      expect(screen.getByText('Cancel Link')).toBeInTheDocument()
    })
    // The instructions are on the canvas for as long as the mode is on
    expect(screen.getByRole('status')).toHaveTextContent('Click the cause, then the effect · Esc to cancel')
  })

  it('should handle keyboard shortcut for toggling link creation mode', async () => {
    render(<Graph />)

    // D is Draw Link; Ctrl+C is left to copy.
    await user.keyboard('d')

    await waitFor(() => {
      expect(screen.getByText('Cancel Link')).toBeInTheDocument()
    })
  })

  it('should cancel link creation with Escape key', async () => {
    render(<Graph />)

    // Start link creation mode
    const drawLinkButton = screen.getByText('Draw Link')
    await user.click(drawLinkButton)

    await waitFor(() => {
      expect(screen.getByText('Cancel Link')).toBeInTheDocument()
    })

    // Press Escape to cancel
    await user.keyboard('{Escape}')

    await waitFor(() => {
      expect(screen.getByText('Draw Link')).toBeInTheDocument()
    })
  })

  it('saves a drawn link through the app\'s mutation, which reads the links again, and tells the caller', async () => {
    const onCausalLinkCreate = vi.fn()
    // The links as a view would hold them: the save must mark them stale itself
    const client = newQueryClient()
    const links = queryKeys.causal.relationships('graph-1')
    client.setQueryData(links, [])
    render(<Graph onCausalLinkCreate={onCausalLinkCreate} />, client)

    // Wait for event handlers to be set up
    await waitFor(() => {
      expect(mockCy.on).toHaveBeenCalledWith('tap', 'node', expect.any(Function))
    })

    // Start link creation mode FIRST
    const drawLinkButton = screen.getByText('Draw Link')
    await user.click(drawLinkButton)

    await waitFor(() => {
      expect(screen.getByText('Cancel Link')).toBeInTheDocument()
    })

    // Get the LATEST tap handlers (after state change may have re-registered them)
    const allHandlers = getEventHandlers(mockCy, 'tap', 'node')
    expect(allHandlers.length).toBeGreaterThan(0)

    // Use the most recently registered handler (last in the array)
    const handler = allHandlers[allHandlers.length - 1]!

    // Simulate clicking on the earlier source node (event3 @ 09:00)
    await act(async () => {
      handler({
        target: {
          data: () => ({ id: 'event3', event: mockEvents[2] }),
          hasClass: () => false
        }
      })
    })

    // Check for instruction update after selecting source
    await waitFor(() => {
      expect(screen.getByText(/Now click the effect/)).toBeInTheDocument()
    })

    // Simulate clicking on a later target node (event1 @ 10:00)
    await act(async () => {
      handler({
        target: {
          data: () => ({ id: 'event1', event: mockEvents[0] }),
          hasClass: () => false
        }
      })
    })

    // Picking the effect opens the relationship form instead of saving
    // hardcoded values; nothing is created until the form is submitted.
    expect(await screen.findByRole('heading', { name: 'Create Causal Relationship' })).toBeInTheDocument()
    expect(apiClient.causal.createLink).not.toHaveBeenCalled()

    await user.type(screen.getByPlaceholderText(/evidence/i), 'Treaty clause 4')
    await user.click(screen.getByRole('button', { name: 'Create Relationship' }))

    await waitFor(() => {
      expect(apiClient.causal.createLink).toHaveBeenCalledWith(
        'event3',
        'event1',
        expect.objectContaining({
          weight: 0.5,
          evidence: 'Treaty clause 4',
          confidence: 0.7,
          relationship_type: 'direct'
        })
      )
    })

    // The canvas keeps no copy of the link (#95): the form closes, the graph's
    // links are read again with no help from the caller, and the caller is told.
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Create Causal Relationship' })).not.toBeInTheDocument()
    })
    expect(client.getQueryState(links)?.isInvalidated).toBe(true)
    expect(onCausalLinkCreate).toHaveBeenCalledTimes(1)
    expect(onCausalLinkCreate).toHaveBeenCalledWith(mockEvents[2], mockEvents[0])
  })

  it('should validate temporal ordering when creating causal links', async () => {
    render(<Graph />)

    // Start link creation mode FIRST
    const drawLinkButton = screen.getByText('Draw Link')
    await user.click(drawLinkButton)

    await waitFor(() => {
      expect(screen.getByText('Cancel Link')).toBeInTheDocument()
    })

    // Get the LATEST handlers after state change
    const allHandlers = getEventHandlers(mockCy, 'tap', 'node')
    const handler = allHandlers[allHandlers.length - 1]!

    // Try to create link from later event to earlier event (should fail)
    await act(async () => {
      handler({
        target: {
          data: () => ({ id: 'event2', event: mockEvents[1] }), // 11:00
          hasClass: () => false
        }
      })
    })

    await act(async () => {
      handler({
        target: {
          data: () => ({ id: 'event3', event: mockEvents[2] }), // 09:00 (earlier)
          hasClass: () => false
        }
      })
    })

    await waitFor(() => {
      expect(mockGlobalStore.addError).toHaveBeenCalledWith({
        message: 'Cause event must occur before or at the same time as effect event',
        type: 'validation'
      })
    })

    expect(apiClient.causal.createLink).not.toHaveBeenCalled()
    expect(screen.queryByRole('heading', { name: 'Create Causal Relationship' })).not.toBeInTheDocument()
  })

  it('should prevent duplicate causal relationships', async () => {
    render(<Graph />)

    // Start link creation mode FIRST
    const drawLinkButton = screen.getByText('Draw Link')
    await user.click(drawLinkButton)

    await waitFor(() => {
      expect(screen.getByText('Cancel Link')).toBeInTheDocument()
    })

    // Get the LATEST handlers after state change
    const allHandlers = getEventHandlers(mockCy, 'tap', 'node')
    const handler = allHandlers[allHandlers.length - 1]!

    // Try to create duplicate relationship (event1 -> event2 already exists)
    await act(async () => {
      handler({
        target: {
          data: () => ({ id: 'event1', event: mockEvents[0] }),
          hasClass: () => false
        }
      })
    })

    await act(async () => {
      handler({
        target: {
          data: () => ({ id: 'event2', event: mockEvents[1] }),
          hasClass: () => false
        }
      })
    })

    await waitFor(() => {
      expect(mockGlobalStore.addError).toHaveBeenCalledWith({
        message: 'Causal relationship already exists between these events',
        type: 'validation'
      })
    })

    expect(apiClient.causal.createLink).not.toHaveBeenCalled()
  })

  it('should show relationship tooltip on edge hover', async () => {
    render(<Graph />)

    await waitFor(() => {
      expect(mockCy.on).toHaveBeenCalledWith('mouseover', 'edge', expect.any(Function))
    })

    const allHandlers = getEventHandlers(mockCy, 'mouseover', 'edge')
    const handler = allHandlers[allHandlers.length - 1]!

    // Mock edge with relationship data
    const mockEdge = {
      addClass: vi.fn(),
      data: () => ({
        id: 'rel1',
        relationship: mockCausalRelationships[0]
      }),
      renderedMidpoint: () => ({ x: 100, y: 100 })
    }

    await act(async () => {
      handler({ target: mockEdge })
    })

    await waitFor(() => {
      expect(screen.getByText('Causal Relationship')).toBeInTheDocument()
      expect(screen.getByText('0.80')).toBeInTheDocument() // Weight
      expect(screen.getByText('0.90')).toBeInTheDocument() // Confidence
      expect(screen.getByText('direct')).toBeInTheDocument() // Type (rendered lower-case; CSS capitalizes it)
      expect(screen.getByText('Strong evidence')).toBeInTheDocument() // Evidence
    })
  })

  it('should call onRelationshipEdit on right-click', async () => {
    const onRelationshipEdit = vi.fn()
    render(<Graph onRelationshipEdit={onRelationshipEdit} />)

    await waitFor(() => {
      expect(mockCy.on).toHaveBeenCalledWith('cxttap', 'edge', expect.any(Function))
    })

    const handlers = getEventHandlers(mockCy, 'cxttap', 'edge')

    const mockEdge = {
      data: () => ({
        id: 'rel1',
        relationship: mockCausalRelationships[0]
      })
    }

    handlers[0]!({ target: mockEdge })

    expect(onRelationshipEdit).toHaveBeenCalledWith(mockCausalRelationships[0])
  })

  // The server's reason is shown, under the heading its status calls for
  it.each([
    ['a network failure', new Error('Network error'), 'network'],
    ['a 409', Object.assign(new Error('Causal relationship already exists between these events'), { status: 409 }), 'request'],
    ['a 400', Object.assign(new Error('Evidence is too long'), { status: 400 }), 'validation'],
  ] as const)('reports %s with the reason the server gave, once, and keeps the form', async (_name, failure, type) => {
    vi.mocked(apiClient.causal.createLink).mockRejectedValue(failure)
    const onCausalLinkCreate = vi.fn()

    render(<Graph onCausalLinkCreate={onCausalLinkCreate} />)

    // Start link creation mode FIRST
    const drawLinkButton = screen.getByText('Draw Link')
    await user.click(drawLinkButton)

    await waitFor(() => {
      expect(screen.getByText('Cancel Link')).toBeInTheDocument()
    })

    // Get the LATEST handlers after state change
    const allHandlers = getEventHandlers(mockCy, 'tap', 'node')
    const handler = allHandlers[allHandlers.length - 1]!

    // Create valid relationship (event3 at 09:00 -> event1 at 10:00 is temporally valid)
    await act(async () => {
      handler({
        target: {
          data: () => ({ id: 'event3', event: mockEvents[2] }),
          hasClass: () => false
        }
      })
    })

    await act(async () => {
      handler({
        target: {
          data: () => ({ id: 'event1', event: mockEvents[0] }),
          hasClass: () => false
        }
      })
    })

    await user.type(await screen.findByRole('textbox', { name: /evidence/i }), 'A contemporary letter')
    await user.click(await screen.findByRole('button', { name: 'Create Relationship' }))

    await waitFor(() => {
      expect(mockGlobalStore.addError).toHaveBeenCalledWith({
        message: `Failed to create causal relationship: ${failure.message}`,
        type
      })
    })
    // Reported once, and the form stays open with what the user typed, so
    // they can try again without writing the evidence out a second time.
    expect(mockGlobalStore.addError).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('heading', { name: 'Create Causal Relationship' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /evidence/i })).toHaveValue('A contemporary letter')
    // Nothing was saved, so the caller is not told of a new link
    expect(onCausalLinkCreate).not.toHaveBeenCalled()
  })

  it('says in the form, once, when the pair is linked by someone else while it is open', async () => {
    const { rerender } = render(<Graph />)
    await user.click(screen.getByText('Draw Link'))
    await waitFor(() => expect(screen.getByText('Cancel Link')).toBeInTheDocument())
    const handlers = getEventHandlers(mockCy, 'tap', 'node')
    const handler = handlers[handlers.length - 1]!
    for (const event of [mockEvents[2]!, mockEvents[0]!]) {
      await act(async () => {
        handler({ target: { data: () => ({ id: event.id, event }), hasClass: () => false } })
      })
    }
    await user.type(await screen.findByRole('textbox', { name: /evidence/i }), 'A contemporary letter')

    // Another writer links event 3 to event 1 (the live feed brings it in).
    graphData.causalRelationships = [
      ...mockCausalRelationships,
      { ...mockCausalRelationships[0]!, id: 'rel-elsewhere', cause_event_id: 'event3', effect_event_id: 'event1' }
    ]
    rerender(<Graph />)

    const button = screen.getByRole('button', { name: 'Create Relationship' })
    expect(button).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent('Causal relationship already exists between these events')
    expect(screen.getByRole('textbox', { name: /evidence/i })).toHaveValue('A contemporary letter')
    expect(mockGlobalStore.addError).not.toHaveBeenCalled()
    expect(apiClient.causal.createLink).not.toHaveBeenCalled()
  })

  it('should update node highlighting during link creation', async () => {
    render(<Graph />)

    // Start link creation mode FIRST
    const drawLinkButton = screen.getByText('Draw Link')
    await user.click(drawLinkButton)

    await waitFor(() => {
      expect(screen.getByText('Cancel Link')).toBeInTheDocument()
    })

    // Get the LATEST handlers after state change
    const allHandlers = getEventHandlers(mockCy, 'tap', 'node')
    const handler = allHandlers[allHandlers.length - 1]!

    // Select source node
    await act(async () => {
      handler({
        target: {
          data: () => ({ id: 'event1', event: mockEvents[0] })
        }
      })
    })

    // Check that instruction text updates
    await waitFor(() => {
      // The prompt names the cause by what happened, not by its actor pair.
      expect(screen.getByRole('status')).toHaveTextContent('Cause: “First event”. Now click the effect · Esc to cancel')
    })
  })

  it('should cancel link creation on background click', async () => {
    render(<Graph />)

    // Start link creation mode FIRST
    const drawLinkButton = screen.getByText('Draw Link')
    await user.click(drawLinkButton)

    await waitFor(() => {
      expect(screen.getByText('Cancel Link')).toBeInTheDocument()
    })

    // Let the same-task guard lapse so the tap below models a genuine user tap
    // arriving in a later task, rather than re-render fallout.
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    // Get the LATEST background tap handlers after state change
    const allHandlers = getEventHandlers(mockCy, 'tap')
    const handler = allHandlers[allHandlers.length - 1]!

    // Simulate a deliberate background tap
    await act(async () => {
      handler({ target: mockCy })
    })

    await waitFor(() => {
      expect(screen.getByText('Draw Link')).toBeInTheDocument()
    })
    expect(screen.queryByText('Cancel Link')).not.toBeInTheDocument()
  })

  it('should not cancel link creation for a background tap in the same turn as entering link mode', async () => {
    render(<Graph />)

    // The core background tap handler is registered on mount.
    const allHandlers = getEventHandlers(mockCy, 'tap')
    const handler = allHandlers[allHandlers.length - 1]!

    // Enter link mode, then deliver a background tap synchronously in the same
    // task, without yielding to the task queue. This models the gesture /
    // re-render fallout that must not cancel the interaction the user just began.
    fireEvent.click(screen.getByText('Draw Link'))
    act(() => {
      handler({ target: mockCy })
    })

    await waitFor(() => {
      expect(screen.getByText('Cancel Link')).toBeInTheDocument()
    })
    expect(screen.queryByText('Create Link')).not.toBeInTheDocument()
  })
  describe('Draw Link with two events selected', () => {
    it('opens the relationship form for the pair, the earlier event as the cause', async () => {
      // Selected later-first: event1 (10:00) then event3 (09:00)
      mockGlobalStore.selectedEvents = ['event1', 'event3']
      render(<Graph />)

      const drawLink = screen.getByRole('button', { name: 'Draw Link' })
      expect(drawLink).toHaveAttribute('title', expect.stringContaining('“Third event” → “First event”'))
      await user.click(drawLink)

      // Straight to the form: no click-the-cause mode
      expect(await screen.findByRole('heading', { name: 'Create Causal Relationship' })).toBeInTheDocument()
      expect(screen.queryByText('Cancel Link')).not.toBeInTheDocument()

      await user.type(screen.getByPlaceholderText(/evidence/i), 'Selected pair')
      await user.click(screen.getByRole('button', { name: 'Create Relationship' }))
      await waitFor(() => {
        expect(apiClient.causal.createLink).toHaveBeenCalledWith('event3', 'event1', expect.objectContaining({ evidence: 'Selected pair' }))
      })
    })

    it('orders a pair beyond a Date\'s range by the exact rule, the earlier event as the cause', async () => {
      // +300000 is past what a Date holds: the pair must not pass as "never an inversion".
      const deepLate: Event = { ...mockEvents[0]!, id: 'deep-late', description: 'Deep late', timestamp: '+300000-01-01T00:00:00.000Z' }
      const deepEarly: Event = { ...mockEvents[0]!, id: 'deep-early', description: 'Deep early', timestamp: '+299000-01-01T00:00:00.000Z' }
      graphData.events = [...mockEvents, deepLate, deepEarly]
      mockGlobalStore.selectedEvents = ['deep-late', 'deep-early']
      render(<Graph />)

      const drawLink = screen.getByRole('button', { name: 'Draw Link' })
      expect(drawLink).toHaveAttribute('title', expect.stringContaining('“Deep early” → “Deep late”'))
    })

    it('says why when the selected pair is already linked, and opens nothing', async () => {
      mockGlobalStore.selectedEvents = ['event2', 'event1']
      render(<Graph />)

      await user.click(screen.getByRole('button', { name: 'Draw Link' }))

      expect(mockGlobalStore.addError).toHaveBeenCalledWith({
        message: 'Causal relationship already exists between these events',
        type: 'validation'
      })
      expect(screen.queryByRole('heading', { name: 'Create Causal Relationship' })).not.toBeInTheDocument()
      expect(screen.queryByText('Cancel Link')).not.toBeInTheDocument()
    })

    it('runs the click mode as usual with one event selected', async () => {
      mockGlobalStore.selectedEvents = ['event1']
      render(<Graph />)

      await user.click(screen.getByRole('button', { name: 'Draw Link' }))
      expect(await screen.findByText('Cancel Link')).toBeInTheDocument()
    })
  })

  describe('read-only (the Compare dialog)', () => {
    it('hides Draw Link, Explore Paths and Suggest Links, and ignores D', async () => {
      render(<Graph readOnly />)

      expect(screen.queryByRole('button', { name: 'Draw Link' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Explore Paths' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Suggest Links' })).not.toBeInTheDocument()

      await user.keyboard('d')
      expect(screen.queryByText('Cancel Link')).not.toBeInTheDocument()
      expect(screen.queryByRole('status', { name: /cause/i })).not.toBeInTheDocument()
      // The legend still explains the drawing
      expect(screen.getByRole('note', { name: 'Legend' })).toBeInTheDocument()
    })

    it('opens no edit form on right-click', async () => {
      const onRelationshipEdit = vi.fn()
      render(<Graph readOnly onRelationshipEdit={onRelationshipEdit} />)
      await waitFor(() => {
        expect(getEventHandlers(mockCy, 'cxttap', 'edge').length).toBeGreaterThan(0)
      })

      act(() => {
        getEventHandlers(mockCy, 'cxttap', 'edge')[0]!({
          target: { data: () => ({ relationship: mockCausalRelationships[0] }) },
          originalEvent: { clientX: 0, clientY: 0 }
        })
      })
      expect(onRelationshipEdit).not.toHaveBeenCalled()
    })
  })
})
