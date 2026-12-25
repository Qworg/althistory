import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest'
import { render as renderBare, waitFor, screen, fireEvent, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import userEvent from '@testing-library/user-event'
import type { Core, CytoscapeOptions } from 'cytoscape'
import { CausalGraphComponent, type CausalGraphComponentProps } from './CausalGraphComponent'
import { useGlobalStore } from '@/stores/globalStore'
import { Event, CausalRelationship, type CausalGraphSavedLayout } from '@/types'
import { NO_GRAPH_KEY } from './causalGraphSavedLayouts'
import { resetTabGraphForTests, setTabGraphId } from '@/services/activeGraph'
import {
  MockCytoscape
} from '@/test/__mocks__/cytoscape'
import {
  setupCytoscapeTestEnvironment,
  getEventHandlers
} from '@/test/helpers/cytoscapeTestHelpers'
import { FIT_PADDING, getDefaultLayoutOptions, markPreviewLayout } from '@/utils/layoutManagerUtils'
import { GRAPH_PALETTES } from './causalGraphPresentation'
import { resetLiveChangesStore, useLiveChangesStore } from '@/stores/liveChangesStore'

/**
 * Shape of the store double created by the `vi.mock` factory below. Only the
 * members the component and these tests actually touch are modelled; `_mockState`
 * is the back door the tests use to swap the data per test case.
 */
interface MockStoreState {
  selectedEvents: string[]
  sessionData: {
    viewportState: {
      causalGraph: {
        layout: string
        causalLayouts?: Record<string, CausalGraphSavedLayout>
        nodePositions?: Record<string, { x: number; y: number }>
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

// Mock Cytoscape - the factory will be set up in beforeEach
vi.mock('cytoscape')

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

// Shared spies for the hook functions the analysis tools call, so a test can
// assert on them across renders (the factories below run on every render).
const hookSpies = vi.hoisted(() => ({
  startExploration: vi.fn(),
  stopExploration: vi.fn(),
  loadSuggestions: vi.fn(),
  nextStep: vi.fn(),
  previousStep: vi.fn(),
  nextPath: vi.fn(),
  previousPath: vi.fn(),
  toggleAutoAdvance: vi.fn(),
  updateExplorationOptions: vi.fn(),
  suggestionGraph: vi.fn(),
  acceptSuggestion: vi.fn(),
  rejectSuggestion: vi.fn(),
  undoRejection: vi.fn(),
  // What the suggestions hook answers (each test sets it)
  suggestions: { list: [] as unknown[], recentlyRejected: null as unknown, error: null as string | null },
  // Whether a chain is being explored (the Explore Paths navigation)
  chain: { isNavigating: false }
}))

// Mock hooks. The chain depth is real state, so choosing one re-renders.
vi.mock('@/hooks/useCausalPathExploration', async () => {
  const { useState } = await import('react')
  const useMockPathExploration = (initial?: { maxDepth?: number }) => {
    const [maxDepth, setMaxDepth] = useState(initial?.maxDepth ?? 3)
    return {
    explorationOptions: { maxDepth, minConfidence: 0.1, minWeight: 0.1, includeIndirect: true },
    updateExplorationOptions: (updates: { maxDepth?: number }) => {
      hookSpies.updateExplorationOptions(updates)
      if (updates.maxDepth !== undefined) setMaxDepth(updates.maxDepth)
    },
    availablePaths: [],
    currentHighlight: null,
    navigationState: { isNavigating: hookSpies.chain.isNavigating, currentPathIndex: 0, currentStepIndex: 0, autoAdvance: false, autoAdvanceInterval: 2000 },
    isLoading: false,
    startExploration: hookSpies.startExploration,
    stopExploration: hookSpies.stopExploration,
    navigateToPath: vi.fn(),
    navigateToStep: vi.fn(),
    nextStep: hookSpies.nextStep,
    previousStep: hookSpies.previousStep,
    nextPath: hookSpies.nextPath,
    previousPath: hookSpies.previousPath,
    toggleAutoAdvance: hookSpies.toggleAutoAdvance,
    setAutoAdvanceInterval: vi.fn()
    }
  }
  return { default: useMockPathExploration }
})

vi.mock('@/hooks/useCausalSuggestions', () => ({
  default: (graph: unknown) => {
    hookSpies.suggestionGraph(graph)
    return {
      suggestions: hookSpies.suggestions.list,
      isLoading: false,
      error: hookSpies.suggestions.error,
      loadSuggestions: hookSpies.loadSuggestions,
      acceptSuggestion: hookSpies.acceptSuggestion,
      rejectSuggestion: hookSpies.rejectSuggestion,
      undoRejection: hookSpies.undoRejection,
      recentlyRejected: hookSpies.suggestions.recentlyRejected,
      hideSuggestion: vi.fn(),
      showAllSuggestions: vi.fn(),
      addFeedback: vi.fn()
    }
  }
}))

// Mock child components
vi.mock('./CausalPathHighlighter', () => ({
  default: () => null
}))
vi.mock('./CausalChainNavigationControls', () => ({
  default: () => null
}))
// The panel's props, as the component last rendered it.
const managerProps = vi.hoisted(() => ({
  last: undefined as undefined | {
    events: unknown
    suggestions: unknown
    recentlyRejected: unknown
    onSuggestionAccept: (suggestion: unknown) => Promise<unknown>
    onUndoReject: (suggestion: unknown) => unknown
  }
}))
vi.mock('./CausalSuggestionManager', () => ({
  default: (props: typeof managerProps.last) => {
    managerProps.last = props
    return null
  }
}))
// The overlay's props, as the component last rendered it.
const overlayProps = vi.hoisted(() => ({
  last: undefined as undefined | {
    suggestions: unknown
    onSuggestionHover: (suggestion: unknown, position?: { x: number; y: number }) => void
  }
}))
vi.mock('./CausalSuggestionOverlay', () => ({
  default: (props: typeof overlayProps.last) => {
    overlayProps.last = props
    return null
  }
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

// Mock API client
vi.mock('@/services/api', () => ({
  apiClient: {
    causal: {
      createLink: vi.fn().mockResolvedValue({
        id: 'new-rel',
        cause_event_id: '1',
        effect_event_id: '2',
        weight: 0.5,
        evidence: 'User-created relationship',
        confidence: 0.7,
        relationship_type: 'direct',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }),
      updateLink: vi.fn(),
      deleteLink: vi.fn(),
      findChain: vi.fn().mockResolvedValue([]),
      getSuggestions: vi.fn().mockResolvedValue([])
    }
  }
}))

// Import cytoscape after mocking
import cytoscape from 'cytoscape'

const mockUseGlobalStore = useGlobalStore as unknown as MockStoreHook

/**
 * `cytoscape` is an overloaded entry point (factory, registry accessor, registry
 * registrar). `vi.mocked` can only preserve the *last* overload, which returns
 * `void`, so the factory overload is restated here to give `mockReturnValue` the
 * right signature.
 */
const mockedCytoscape = vi.mocked(cytoscape) as unknown as Mock<
  (options?: CytoscapeOptions) => Core
>
// Get reference to the mock state for tests that need to check/modify it
const getMockStoreState = () => mockUseGlobalStore._mockState

/**
 * The canvas saves a drawn link through a mutation hook (useCreateCausalLink),
 * so it renders under a query client: every render here goes through this
 * one, and `rerender` keeps the client.
 */
function render(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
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

/** Seeds the open graph's saved arrangement (no graph id is open in these tests). */
const seedPositions = (positions: Record<string, { x: number; y: number }>, userArranged = false) => {
  getMockStoreState().sessionData.viewportState.causalGraph.causalLayouts = {
    [NO_GRAPH_KEY]: { positions, userArranged, usedAt: 0 }
  }
}
type SessionUpdate = { viewportState?: { causalGraph?: { causalLayouts?: Record<string, CausalGraphSavedLayout> } } }
/** The open graph's record in a session update. */
const recordIn = (update: SessionUpdate) => update.viewportState?.causalGraph?.causalLayouts?.[NO_GRAPH_KEY]
/** The open graph's record in the last session update. */
const lastSavedRecord = () => {
  const calls = getMockStoreState().updateSessionData.mock.calls as Array<[SessionUpdate]>
  return recordIn(calls[calls.length - 1]![0])!
}

describe('CausalGraphComponent', () => {
  const mockEvents: Event[] = [
    {
      id: '1',
      description: 'Event 1',
      actor: 'Actor 1',
      target: 'Target 1',
      timestamp: '2023-01-01T00:00:00Z',
      created_at: '2023-01-01T00:00:00Z',
      updated_at: '2023-01-01T00:00:00Z'
    },
    {
      id: '2',
      description: 'Event 2',
      actor: 'Actor 2',
      target: 'Target 2',
      timestamp: '2023-01-02T00:00:00Z',
      created_at: '2023-01-02T00:00:00Z',
      updated_at: '2023-01-02T00:00:00Z'
    }
  ]

  const mockCausalRelationships: CausalRelationship[] = [
    {
      id: 'rel1',
      cause_event_id: '1',
      effect_event_id: '2',
      weight: 0.8,
      evidence: 'Strong evidence',
      confidence: 0.9,
      relationship_type: 'direct',
      created_at: '2023-01-01T00:00:00Z',
      updated_at: '2023-01-01T00:00:00Z'
    }
  ]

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
    const mockState = mockUseGlobalStore._mockState
    if (mockState) {
      mockState.selectedEvents = []
      mockState.updateSessionData = vi.fn()
      mockState.addError = vi.fn()
    }
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('Rendering', () => {
    it('renders the causal graph container', async () => {
      render(<Graph />)

      const container = document.querySelector('.causal-graph-container')
      expect(container).toBeInTheDocument()
    })

    it('initializes Cytoscape and sets up event handlers', async () => {
      render(<Graph />)

      // Verify Cytoscape was initialized by checking that event handlers were set up
      await waitFor(() => {
        expect(mockCy.on).toHaveBeenCalled()
      })
    })

    it('applies custom className', () => {
      render(<Graph className="custom-class" />)

      const container = document.querySelector('.causal-graph-container')
      expect(container).toHaveClass('custom-class')
    })
  })

  describe('Node labels', () => {
    it('maps each node label into the base node style', async () => {
      render(<Graph />)

      await waitFor(() => expect(mockedCytoscape).toHaveBeenCalled())
      const options = mockedCytoscape.mock.calls[0]?.[0]
      const styles = (options?.style ?? []) as Array<{ selector: string; style: Record<string, unknown> }>
      const nodeStyle = styles.find((entry) => entry.selector === 'node')?.style
      // Without this mapping Cytoscape draws every event as an anonymous circle.
      expect(nodeStyle?.label).toBe('data(label)')
      // The label sits outside the node, so it must not be white on the canvas.
      expect(nodeStyle?.color).not.toBe('#FFFFFF')
    })

    it('hides labels that would be too small to read rather than drawing them unreadably', async () => {
      render(<Graph />)

      await waitFor(() => expect(mockedCytoscape).toHaveBeenCalled())
      const styles = (mockedCytoscape.mock.calls[0]?.[0]?.style ?? []) as Array<{ selector: string; style: Record<string, unknown> }>
      const nodeStyle = styles.find((entry) => entry.selector === 'node')?.style
      expect(nodeStyle?.['min-zoomed-font-size']).toBeGreaterThanOrEqual(8)
      expect(nodeStyle?.['font-size']).toBe('12px')
      expect(nodeStyle?.['text-wrap']).toBe('wrap')
      expect(nodeStyle?.['text-max-width']).toBeDefined()
      // A divergence point keeps readable ink: white text vanished on the label pill.
      const divergence = styles.find((entry) => entry.selector === 'node.divergence-point')?.style
      expect(divergence?.color).toBeUndefined()
    })

    it('labels each node with its date over its event description, shortened to fit', async () => {
      graphData.events = [
        { ...mockEvents[0]!, description: 'Babbage completes the Analytical Engine in London' },
        { ...mockEvents[1]!, description: '' }
      ]
      graphData.causalRelationships = []

      render(<Graph />)

      await waitFor(() => {
        expect(mockCy.add).toHaveBeenCalledWith(
          expect.arrayContaining([
            expect.objectContaining({ data: expect.objectContaining({ id: '1', label: 'Jan 1, 2023\nBabbage completes the Analy…', labelFull: 'Jan 1, 2023\nBabbage completes the Analytical Engine in London' }) }),
            // No description: the actor pair is all there is to say.
            expect.objectContaining({ data: expect.objectContaining({ id: '2', label: 'Jan 2, 2023\nActor 2 → Target 2' }) })
          ])
        )
      })
    })

    it('shows the full description, actor → target and UTC date in the hover tooltip', async () => {
      render(<Graph />)

      await waitFor(() => {
        expect(getEventHandlers(mockCy, 'mouseover', 'node').length).toBeGreaterThan(0)
      })

      act(() => {
        getEventHandlers(mockCy, 'mouseover', 'node')[0]!({
          target: {
            data: () => ({ id: '1', event: mockEvents[0] }),
            addClass: vi.fn(),
            renderedPosition: vi.fn(() => ({ x: 100, y: 100 }))
          }
        })
      })

      const tooltip = screen.getByRole('tooltip')
      expect(tooltip).toHaveTextContent('Event 1')
      expect(tooltip).toHaveTextContent('Actor 1 → Target 1')
      expect(tooltip).toHaveTextContent('Jan 1, 2023')
      // The canvas points assistive technology at the tooltip while it is open.
      const canvas = screen.getByRole('application')
      expect(canvas.getAttribute('aria-describedby')!.split(' ')).toContain(tooltip.id)
      // And how to use it by keyboard, whatever is under the pointer.
      expect(canvas).toHaveAccessibleDescription(/Arrow keys step through the events\. .*Add cause and Add effect/)
    })

    // #181: Cytoscape says nothing when the pointer goes from a node straight
    // off the canvas, and the card stayed over the panels beside it.
    it('takes the hover tooltip down when the pointer leaves the canvas', async () => {
      const onNodeHover = vi.fn()
      render(<Graph onNodeHover={onNodeHover} />)
      await waitFor(() => expect(getEventHandlers(mockCy, 'mouseover', 'node').length).toBeGreaterThan(0))
      act(() => {
        getEventHandlers(mockCy, 'mouseover', 'node')[0]!({
          target: { data: () => ({ id: '1', event: mockEvents[0] }), addClass: vi.fn(), renderedPosition: vi.fn(() => ({ x: 100, y: 100 })) }
        })
      })
      expect(screen.getByRole('tooltip')).toBeInTheDocument()
      fireEvent.mouseLeave(screen.getByRole('application'))
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
      expect(onNodeHover).toHaveBeenLastCalledWith(null)
    })

    it('announces the event keyboard navigation moves to, in full', async () => {
      render(<Graph />)

      const canvas = screen.getByRole('application')
      fireEvent.keyDown(canvas, { key: 'ArrowRight' })

      await waitFor(() => {
        expect(screen.getByText('Event 1. Actor 1 → Target 1. Jan 1, 2023')).toBeInTheDocument()
      })
    })
  })

  describe('Framing the graph', () => {
    it('hides labels that would overprint another, keeping one per crowded spot', async () => {
      const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        cb(0)
        return 1
      })
      try {
        render(<Graph />)
        await waitFor(() => {
          expect(getEventHandlers(mockCy, 'layoutstop').length).toBeGreaterThan(0)
        })
        // Stack every node on one spot so their label boxes coincide
        mockCy._mockData.nodes.forEach((node) => {
          node.position = { x: 0, y: 0 }
        })
        getEventHandlers(mockCy, 'layoutstop')[0]!()

        // The last pass decides: read each node's most recent label-culled call
        type Spied = { id: () => string; addClass: ReturnType<typeof vi.fn>; removeClass: ReturnType<typeof vi.fn> }
        const lastCall = (fn: ReturnType<typeof vi.fn>) =>
          Math.max(-1, ...fn.mock.invocationCallOrder.filter((_, i) => fn.mock.calls[i]?.[0] === 'label-culled'))
        const state = new Map<string, 'shown' | 'culled'>()
        mockCy.nodes().forEach((node: Spied) => {
          state.set(node.id(), lastCall(node.addClass) > lastCall(node.removeClass) ? 'culled' : 'shown')
        })
        const values = [...state.values()]
        expect(values.filter((v) => v === 'shown')).toHaveLength(1)
        expect(values.filter((v) => v === 'culled').length).toBe(state.size - 1)

        // A culled label comes back for the node being looked at
        const styles = (mockedCytoscape.mock.calls[0]?.[0]?.style ?? []) as Array<{ selector: string; style: Record<string, unknown> }>
        expect(styles.find((e) => e.selector === 'node.label-culled')?.style['text-opacity']).toBe(0)
        expect(styles.find((e) => e.selector.includes('node.label-culled:selected'))?.style['text-opacity']).toBe(1)
        // but not for every traced event: a neighbourhood's all are, and piled up (#181)
        expect(styles.some((e) => /label-culled\S*\.ripple/.test(e.selector) && e.style['text-opacity'] === 1)).toBe(false)
      } finally {
        raf.mockRestore()
      }
    })

    it('refits the graph once a layout has settled', async () => {
      render(<Graph />)

      await waitFor(() => {
        expect(getEventHandlers(mockCy, 'layoutstop').length).toBeGreaterThan(0)
      })
      mockCy.fit.mockClear()

      getEventHandlers(mockCy, 'layoutstop')[0]!()

      expect(mockCy.fit).toHaveBeenCalledWith(undefined, FIT_PADDING)
    })

    // #181: a neighbourhood was framed half-way through its layout.
    it('waits for the last of the layouts running before it saves and frames the graph', async () => {
      render(<Graph />)
      await waitFor(() => {
        expect(getEventHandlers(mockCy, 'layoutstop').length).toBeGreaterThan(0)
      })
      const [start, stop] = [getEventHandlers(mockCy, 'layoutstart')[0]!, getEventHandlers(mockCy, 'layoutstop')[0]!]
      const [ofNothing, real] = [{ options: { name: 'dagre' } }, { options: { name: 'dagre' } }]
      start({ layout: ofNothing })
      start({ layout: real })
      mockCy.fit.mockClear()
      const state = getMockStoreState()
      state.updateSessionData.mockClear()

      stop({ layout: ofNothing })
      expect(mockCy.fit).not.toHaveBeenCalled()
      expect(state.updateSessionData).not.toHaveBeenCalled()

      stop({ layout: real })
      expect(mockCy.fit).toHaveBeenCalledWith(undefined, FIT_PADDING)
    })

    it('neither saves nor frames what a layout preview leaves (the preview is undone)', async () => {
      render(<Graph />)
      await waitFor(() => {
        expect(getEventHandlers(mockCy, 'layoutstop').length).toBeGreaterThan(0)
      })
      mockCy.fit.mockClear()
      const state = getMockStoreState()
      state.updateSessionData.mockClear()

      const preview = { options: { name: 'dagre' } }
      markPreviewLayout(preview)
      getEventHandlers(mockCy, 'layoutstop')[0]!({ layout: preview })

      expect(state.updateSessionData).not.toHaveBeenCalled()
      expect(mockCy.fit).not.toHaveBeenCalled()
    })

    it('resizes and refits the canvas when its container changes size', async () => {
      let notify: ResizeObserverCallback | null = null
      const observed: Element[] = []
      const disconnect = vi.fn()
      class CapturingResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          notify = callback
        }
        observe(target: Element) {
          observed.push(target)
        }
        unobserve() {}
        disconnect = disconnect
      }
      const original = globalThis.ResizeObserver
      globalThis.ResizeObserver = CapturingResizeObserver as unknown as typeof ResizeObserver
      const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        cb(0)
        return 1
      })

      try {
        const { unmount } = render(<Graph />)

        await waitFor(() => expect(notify).not.toBeNull())
        expect(observed).toContain(screen.getByRole('application'))
        mockCy.fit.mockClear()
        mockCy.resize.mockClear()

        const resizeTo = (width: number, height: number) =>
          notify!([{ contentRect: { width, height } } as unknown as ResizeObserverEntry], {} as ResizeObserver)

        resizeTo(800, 600)
        expect(mockCy.resize).toHaveBeenCalledTimes(1)
        expect(mockCy.fit).toHaveBeenCalledWith(undefined, FIT_PADDING)

        // The same size again, or a hidden (zero-size) container, is not a resize.
        resizeTo(800, 600)
        resizeTo(0, 0)
        expect(mockCy.resize).toHaveBeenCalledTimes(1)

        unmount()
        expect(disconnect).toHaveBeenCalled()
      } finally {
        globalThis.ResizeObserver = original
        raf.mockRestore()
      }
    })
  })

  describe('Event Handling', () => {
    it('sets up node click handlers', async () => {
      render(<Graph />)

      await waitFor(() => {
        expect(mockCy.on).toHaveBeenCalledWith('tap', 'node', expect.any(Function))
      })
    })

    it('sets up edge click handlers', async () => {
      render(<Graph />)

      await waitFor(() => {
        expect(mockCy.on).toHaveBeenCalledWith('tap', 'edge', expect.any(Function))
      })
    })

    it('sets up node hover handlers', async () => {
      render(<Graph />)

      await waitFor(() => {
        expect(mockCy.on).toHaveBeenCalledWith('mouseover', 'node', expect.any(Function))
        expect(mockCy.on).toHaveBeenCalledWith('mouseout', 'node', expect.any(Function))
      })
    })

    it('sets up edge hover handlers', async () => {
      render(<Graph />)

      await waitFor(() => {
        expect(mockCy.on).toHaveBeenCalledWith('mouseover', 'edge', expect.any(Function))
        expect(mockCy.on).toHaveBeenCalledWith('mouseout', 'edge', expect.any(Function))
      })
    })

    it('sets up layoutstop handler', async () => {
      render(<Graph />)

      await waitFor(() => {
        expect(mockCy.on).toHaveBeenCalledWith('layoutstop', expect.any(Function))
      })
    })

    it('calls onNodeClick when a node is clicked', async () => {
      const onNodeClick = vi.fn()
      render(<Graph onNodeClick={onNodeClick} />)

      await waitFor(() => {
        expect(mockCy.on).toHaveBeenCalledWith('tap', 'node', expect.any(Function))
      })

      // Get the handler that was registered
      const handlers = getEventHandlers(mockCy, 'tap', 'node')
      expect(handlers.length).toBeGreaterThan(0)

      // Simulate node click
      const mockEvent = {
        target: {
          data: () => ({
            id: '1',
            event: mockEvents[0]
          })
        }
      }
      handlers[0]!(mockEvent)

      expect(onNodeClick).toHaveBeenCalledWith(mockEvents[0])
    })

    it('calls onEdgeClick when an edge is clicked', async () => {
      const onEdgeClick = vi.fn()
      render(<Graph onEdgeClick={onEdgeClick} />)

      await waitFor(() => {
        expect(mockCy.on).toHaveBeenCalledWith('tap', 'edge', expect.any(Function))
      })

      const handlers = getEventHandlers(mockCy, 'tap', 'edge')
      expect(handlers.length).toBeGreaterThan(0)

      const mockEvent = {
        target: {
          data: () => ({
            id: 'rel1',
            relationship: mockCausalRelationships[0]
          })
        }
      }
      handlers[0]!(mockEvent)

      expect(onEdgeClick).toHaveBeenCalledWith(mockCausalRelationships[0])
    })

    it('calls onNodeHover when a node is hovered', async () => {
      const onNodeHover = vi.fn()
      render(<Graph onNodeHover={onNodeHover} />)

      await waitFor(() => {
        expect(mockCy.on).toHaveBeenCalledWith('mouseover', 'node', expect.any(Function))
      })

      const handlers = getEventHandlers(mockCy, 'mouseover', 'node')
      expect(handlers.length).toBeGreaterThan(0)

      const mockEvent = {
        target: {
          data: () => ({
            id: '1',
            event: mockEvents[0]
          }),
          addClass: vi.fn(),
          renderedPosition: vi.fn(() => ({ x: 100, y: 100 }))
        }
      }
      handlers[0]!(mockEvent)

      expect(onNodeHover).toHaveBeenCalledWith(mockEvents[0])
      expect(mockEvent.target.addClass).toHaveBeenCalledWith('highlighted')
    })

    it('calls onEdgeHover when an edge is hovered', async () => {
      const onEdgeHover = vi.fn()
      render(<Graph onEdgeHover={onEdgeHover} />)

      await waitFor(() => {
        expect(mockCy.on).toHaveBeenCalledWith('mouseover', 'edge', expect.any(Function))
      })

      const handlers = getEventHandlers(mockCy, 'mouseover', 'edge')
      expect(handlers.length).toBeGreaterThan(0)

      const mockEvent = {
        target: {
          data: () => ({
            id: 'rel1',
            relationship: mockCausalRelationships[0]
          }),
          addClass: vi.fn(),
          renderedMidpoint: () => ({ x: 100, y: 100 })
        }
      }
      handlers[0]!(mockEvent)

      expect(onEdgeHover).toHaveBeenCalledWith(mockCausalRelationships[0])
      expect(mockEvent.target.addClass).toHaveBeenCalledWith('highlighted show-label')
    })
  })

  describe('suggested links drawn on the canvas', () => {
    // Suggest Links draws its suggestions as edges with no relationship.
    const suggestionEdge = {
      target: {
        data: () => ({ id: 'suggestion-s1', source: '1', target: '2', isSuggestion: true }),
        addClass: vi.fn(),
        removeClass: vi.fn(),
        renderedMidpoint: () => ({ x: 100, y: 100 })
      },
      originalEvent: { clientX: 5, clientY: 5 }
    }

    it('right-clicking one opens no link menu (Delete on it threw while rendering)', async () => {
      const onRelationshipContextMenu = vi.fn()
      const onRelationshipEdit = vi.fn()
      render(<Graph onRelationshipContextMenu={onRelationshipContextMenu} />)
      await waitFor(() => expect(getEventHandlers(mockCy, 'cxttap', 'edge').length).toBeGreaterThan(0))

      getEventHandlers(mockCy, 'cxttap', 'edge').forEach(handler => handler(suggestionEdge))
      expect(onRelationshipContextMenu).not.toHaveBeenCalled()
      expect(onRelationshipEdit).not.toHaveBeenCalled()
    })

    it('clicking or hovering one reports no link', async () => {
      const onEdgeClick = vi.fn()
      const onEdgeHover = vi.fn()
      render(<Graph onEdgeClick={onEdgeClick} onEdgeHover={onEdgeHover} />)
      await waitFor(() => expect(getEventHandlers(mockCy, 'tap', 'edge').length).toBeGreaterThan(0))

      act(() => {
        getEventHandlers(mockCy, 'tap', 'edge').forEach(handler => handler(suggestionEdge))
        getEventHandlers(mockCy, 'mouseover', 'edge').forEach(handler => handler(suggestionEdge))
      })
      expect(onEdgeClick).not.toHaveBeenCalled()
      expect(onEdgeHover).not.toHaveBeenCalled()
      expect(screen.queryByText('Causal Relationship')).not.toBeInTheDocument()
    })
  })

  describe('Data Management', () => {
    it('adds nodes and edges to graph', async () => {
      render(<Graph />)

      await waitFor(() => {
        expect(mockCy.add).toHaveBeenCalled()
      })

      const addCalls = mockCy.add.mock.calls
      expect(addCalls.length).toBeGreaterThan(0)
    })

    describe('after the first draw', () => {
      const event3: Event = {
        id: '3',
        description: 'Event 3',
        actor: 'Actor 3',
        target: 'Target 3',
        timestamp: '2023-01-03T00:00:00Z',
        created_at: '2023-01-03T00:00:00Z',
        updated_at: '2023-01-03T00:00:00Z'
      }
      const link23: CausalRelationship = {
        ...mockCausalRelationships[0]!,
        id: 'rel23',
        cause_event_id: '2',
        effect_event_id: '3'
      }

      beforeEach(() => {
        // An empty canvas, as a real one starts, with the two events where
        // the user last left them.
        mockCy._mockData.nodes = []
        mockCy._mockData.edges = []
        seedPositions({
          '1': { x: 0, y: 0 },
          '2': { x: 400, y: 0 }
        })
      })

      afterEach(() => {
        getMockStoreState().sessionData.viewportState.causalGraph.causalLayouts = undefined
      })

      it('a selection neither redraws the graph nor refits it (the zoom is the user’s)', async () => {
        const { rerender } = render(<Graph />)
        await waitFor(() => expect(mockCy.add).toHaveBeenCalled())
        mockCy.add.mockClear()
        mockCy.fit.mockClear()
        mockCy.layout.mockClear()
        const removeAll = vi.spyOn(mockCy, 'remove')

        // Arrow keys select through the store
        getMockStoreState().selectedEvents = ['2']
        rerender(<Graph />)
        fireEvent.keyDown(screen.getByRole('application'), { key: 'ArrowRight' })

        expect(mockCy.add).not.toHaveBeenCalled()
        expect(removeAll).not.toHaveBeenCalled()
        expect(mockCy.fit).not.toHaveBeenCalled()
        expect(mockCy.layout).not.toHaveBeenCalled()
      })

      it('a refetch with a new event adds only that event, beside its cause, and keeps the view', async () => {
        const { rerender } = render(<Graph />)
        await waitFor(() => expect(mockCy.add).toHaveBeenCalled())
        mockCy.add.mockClear()
        mockCy.fit.mockClear()
        mockCy.layout.mockClear()
        const state = getMockStoreState()
        state.updateSessionData.mockClear()

        graphData.events = [...mockEvents, event3]
        graphData.causalRelationships = [...mockCausalRelationships, link23]
        rerender(<Graph />)

        await waitFor(() => expect(mockCy.add).toHaveBeenCalledTimes(1))
        const added = (mockCy.add.mock.calls[0]![0] as Array<{ data: { id: string } }>).map(def => def.data.id)
        expect(added.sort()).toEqual(['3', 'rel23'])
        expect(mockCy.fit).not.toHaveBeenCalled()
        expect(mockCy.layout).not.toHaveBeenCalled()

        // Not at the origin: beside event 2, the event that caused it, and
        // kept for the next visit.
        const saved = lastSavedRecord().positions
        expect(saved['3']!.x).toBeGreaterThan(400)
        expect(saved['3']!.y).toBe(0)
      })

      describe('another graph’s data, arriving in two updates', () => {
        const other: Event[] = ['b1', 'b2', 'b3'].map((id, i) => ({
          id,
          description: `Other ${id}`,
          actor: 'Other actor',
          target: 'Other target',
          timestamp: `2024-01-0${i + 1}T00:00:00Z`,
          created_at: '2024-01-01T00:00:00Z',
          updated_at: '2024-01-01T00:00:00Z'
        }))
        const otherLinks: CausalRelationship[] = [['b1', 'b2'], ['b2', 'b3']].map(([cause, effect]) => ({
          ...mockCausalRelationships[0]!,
          id: `rel-${cause}-${effect}`,
          cause_event_id: cause!,
          effect_event_id: effect!
        }))

        const switchGraph = async (first: 'events' | 'links') => {
          const { rerender } = render(<Graph />)
          await waitFor(() => expect(mockCy.add).toHaveBeenCalled())
          mockCy.layout.mockClear()
          const state = getMockStoreState()
          state.updateSessionData.mockClear()

          if (first === 'events') graphData.events = other
          else graphData.causalRelationships = otherLinks
          rerender(<Graph />)
          await act(async () => {})
          mockCy.layout.mockClear()

          graphData.events = other
          graphData.causalRelationships = otherLinks
          rerender(<Graph />)
          await act(async () => {})
          return state
        }

        const placementsSaved = (state: ReturnType<typeof getMockStoreState>) =>
          (state.updateSessionData.mock.calls as Array<[SessionUpdate]>)
            .flatMap(([update]) => Object.keys(recordIn(update)?.positions ?? {}))

        it('lays the new graph out when its events come first, its links after', async () => {
          const state = await switchGraph('events')
          // Laid out again as the old graph's placeholders went, not left in
          // the off-screen row a few new events get.
          expect(mockCy.layout).toHaveBeenCalled()
          expect(placementsSaved(state).filter(id => id.startsWith('b'))).toEqual([])
        })

        it('lays the new graph out when its links come first, its events after', async () => {
          const state = await switchGraph('links')
          expect(mockCy.layout).toHaveBeenCalled()
          // The placeholders drawn for the links' ends were not kept as the
          // events' positions.
          expect(placementsSaved(state).filter(id => id.startsWith('b'))).toEqual([])
        })
      })

      describe('events added to the same graph (an import)', () => {
        const handPlaced = ['h1', 'h2', 'h3', 'h4', 'h5']
        const imported = ['i1', 'i2', 'i3', 'i4', 'i5', 'i6']
        const event = (id: string, day: number): Event => ({
          id,
          description: `Event ${id}`,
          actor: 'Actor',
          target: 'Target',
          timestamp: `2023-02-${String(day).padStart(2, '0')}T00:00:00Z`,
          created_at: '2023-02-01T00:00:00Z',
          updated_at: '2023-02-01T00:00:00Z'
        })
        const hand = handPlaced.map((id, i) => event(id, i + 1))
        const added = imported.map((id, i) => event(id, i + 10))
        let original: ReturnType<typeof getMockStoreState>['sessionData']['viewportState']

        beforeEach(() => {
          // The session as the app keeps it: every save lands in the store.
          const state = getMockStoreState()
          original = state.sessionData.viewportState
          state.sessionData.viewportState = { ...original, causalGraph: { layout: original.causalGraph.layout } }
          graphData.causalRelationships = []
          graphData.events = hand
          state.updateSessionData = vi.fn((update: { viewportState?: typeof original }) => {
            if (update.viewportState) state.sessionData.viewportState = update.viewportState
          })
        })
        afterEach(() => {
          getMockStoreState().sessionData.viewportState = original
        })

        const saved = () =>
          getMockStoreState().sessionData.viewportState.causalGraph.causalLayouts?.[NO_GRAPH_KEY] ?? { positions: {}, userArranged: false, usedAt: 0 }

        /** The first visit: laid out, and the layout settles (saving its positions). */
        const firstVisit = async () => {
          const view = render(<Graph />)
          await waitFor(() => expect(mockCy.layout).toHaveBeenCalled())
          act(() => getEventHandlers(mockCy, 'layoutstop').forEach(handler => handler()))
          expect(Object.keys(saved().positions).sort()).toEqual([...handPlaced].sort())
          return view
        }

        /** The user drags event h1 to (1234, 567). */
        const dragH1 = async () => {
          // Cytoscape moves the node as it is dragged
          const drawn = mockCy._mockData.nodes.find(n => n.data.id === 'h1')
          if (drawn) drawn.position = { x: 1234, y: 567 }
          const node = { id: () => 'h1', data: () => undefined, position: () => ({ x: 1234, y: 567 }) }
          const target = { forEach: (each: (n: typeof node) => void) => each(node) }
          // Saved once the drag is done (a microtask later)
          await act(async () => getEventHandlers(mockCy, 'dragfree', 'node').forEach(handler => handler({ target })))
        }

        /** The imported events form a grid (rows and columns), not one row. */
        const expectGrid = () => {
          const positions = imported.map(id => saved().positions[id]!)
          expect(new Set(positions.map(p => p.y)).size).toBeGreaterThan(1)
          expect(new Set(positions.map(p => p.x)).size).toBeLessThan(imported.length)
        }

        it('keeps a dragged event where the user put it when more events arrive than were there', async () => {
          const { rerender } = await firstVisit()
          await dragH1()
          expect(saved().positions.h1).toEqual({ x: 1234, y: 567 })
          expect(saved().userArranged).toBe(true)
          mockCy.layout.mockClear()

          graphData.events = [...hand, ...added]
          rerender(<Graph />)
          await act(async () => {})

          expect(mockCy.layout).not.toHaveBeenCalled()
          expect(saved().positions.h1).toEqual({ x: 1234, y: 567 })
          expectGrid()
        })

        it('keeps it on coming back to the graph after the import, placing the new events', async () => {
          const { unmount } = await firstVisit()
          await dragH1()
          unmount()
          mockCy.layout.mockClear()
          mockCy._mockData.nodes = []
          mockCy._mockData.edges = []

          graphData.events = [...hand, ...added]
          render(<Graph />)
          await waitFor(() => expect(mockCy.add).toHaveBeenCalled())
          await act(async () => {})

          expect(mockCy.layout).not.toHaveBeenCalled()
          expect(saved().positions.h1).toEqual({ x: 1234, y: 567 })
          expectGrid()
        })

        it('lays the graph out afresh when nothing was placed by hand', async () => {
          const { rerender } = await firstVisit()
          mockCy.layout.mockClear()

          graphData.events = [...hand, ...added]
          rerender(<Graph />)
          await act(async () => {})

          expect(mockCy.layout).toHaveBeenCalledTimes(1)
        })

        it('places a few new events among an automatic layout, leaving the view', async () => {
          const { rerender } = await firstVisit()
          mockCy.layout.mockClear()
          mockCy.fit.mockClear()

          graphData.events = [...hand, ...added.slice(0, 3)]
          rerender(<Graph />)
          await act(async () => {})

          expect(mockCy.layout).not.toHaveBeenCalled()
          expect(mockCy.fit).not.toHaveBeenCalled()
          for (const id of imported.slice(0, 3)) expect(saved().positions[id]).toBeDefined()
        })

        it('keeps the positions of events a filter hides, through a layout', async () => {
          const { rerender } = await firstVisit()
          await dragH1()
          graphData.events = hand.slice(1)
          rerender(<Graph />)
          await act(async () => {})

          act(() => getEventHandlers(mockCy, 'layoutstop').forEach(handler => handler()))

          // h1 is off the canvas, and its position is kept for its return
          expect(saved().positions.h1).toEqual({ x: 1234, y: 567 })
          expect(saved().userArranged).toBe(false)
        })

        it('puts an event whose links came first where it belongs, and keeps it', async () => {
          const { rerender } = await firstVisit()
          await dragH1()
          mockCy.layout.mockClear()
          // A link to an event not loaded yet: drawn as a placeholder
          graphData.causalRelationships = [{ ...mockCausalRelationships[0]!, id: 'rel-h1-i1', cause_event_id: 'h1', effect_event_id: 'i1' }]
          rerender(<Graph />)
          await act(async () => {})
          expect(saved().positions.i1).toBeUndefined()

          // ... then the event itself
          graphData.events = [...hand, added[0]!]
          rerender(<Graph />)
          await act(async () => {})

          expect(mockCy.layout).not.toHaveBeenCalled()
          // Placed beside its cause, as an added event is, and kept
          expect(saved().positions.i1).toEqual({ x: 1234 + 140, y: 567 })
        })
      })

      it('keeps no positions for a canvas of another graph (the Compare dialog)', async () => {
        const state = getMockStoreState()
        state.updateSessionData.mockClear()
        render(<Graph readOnly persistPositions={false} />)
        await waitFor(() => expect(mockCy.add).toHaveBeenCalled())

        // Not read: laid out though the events have saved positions
        expect(mockCy.layout).toHaveBeenCalled()
        // Not written: neither a settled layout nor a drag
        act(() => getEventHandlers(mockCy, 'layoutstop').forEach(handler => handler()))
        const node = { id: () => '1', data: () => undefined, position: () => ({ x: 9, y: 9 }) }
        act(() => getEventHandlers(mockCy, 'dragfree', 'node').forEach(handler => handler({ target: [node] })))
        expect(state.updateSessionData).not.toHaveBeenCalled()
      })

      it('does not lay out again under a view the user has panned, when a placeholder goes', async () => {
        seedPositions({})
        const crossLink: CausalRelationship = {
          ...mockCausalRelationships[0]!,
          id: 'rel-cross',
          cause_event_id: '1',
          effect_event_id: 'elsewhere',
          isCrossGraph: true
        }
        graphData.causalRelationships = [...mockCausalRelationships, crossLink]
        const { rerender } = render(<Graph />)
        await waitFor(() => expect(mockCy.layout).toHaveBeenCalled())
        mockCy.layout.mockClear()

        // The user drags the view about (a Cytoscape gesture event)
        const gestures = [...mockCy._mockData.eventHandlers.entries()]
          .filter(([key]) => key.split(' ').includes('dragpan'))
          .flatMap(([, handlers]) => handlers)
        expect(gestures.length).toBeGreaterThan(0)
        gestures.forEach(handler => handler())

        // ... then deletes the cross-graph link: its placeholder goes.
        graphData.causalRelationships = [...mockCausalRelationships]
        rerender(<Graph />)
        await act(async () => {})

        expect(mockCy.layout).not.toHaveBeenCalled()
      })

      it('does not lay out again after focusing an event moved the view, when a placeholder goes', async () => {
        seedPositions({})
        const crossLink: CausalRelationship = {
          ...mockCausalRelationships[0]!,
          id: 'rel-cross',
          cause_event_id: '1',
          effect_event_id: 'elsewhere',
          isCrossGraph: true
        }
        graphData.causalRelationships = [...mockCausalRelationships, crossLink]
        const { rerender } = render(<Graph />)
        await waitFor(() => expect(mockCy.layout).toHaveBeenCalled())
        mockCy.layout.mockClear()

        // Event 1 is out of view: focusing it pans the view there
        mockCy.extent.mockReturnValue({ x1: 5000, y1: 5000, x2: 5100, y2: 5100, w: 100, h: 100 })
        rerender(<Graph focusEventId="1" />)
        await waitFor(() => expect(mockCy.animate).toHaveBeenCalled())

        graphData.causalRelationships = [...mockCausalRelationships]
        rerender(<Graph focusEventId="1" />)
        await act(async () => {})

        expect(mockCy.layout).not.toHaveBeenCalled()
      })

      it('saves no placeholder’s position when a layout settles', async () => {
        const state = getMockStoreState()
        graphData.causalRelationships = [
          ...mockCausalRelationships,
          { ...mockCausalRelationships[0]!, id: 'rel-ghost', cause_event_id: '1', effect_event_id: 'ghost' }
        ]
        render(<Graph />)
        await waitFor(() => expect(getEventHandlers(mockCy, 'layoutstop').length).toBeGreaterThan(0))
        await waitFor(() => expect(mockCy.getElementById('ghost').length).toBe(1))
        state.updateSessionData.mockClear()

        getEventHandlers(mockCy, 'layoutstop')[0]!()

        const saved = lastSavedRecord().positions
        expect(Object.keys(saved).sort()).toEqual(['1', '2'])
      })

      it('does not refit when only a link goes, though nothing is in view', async () => {
        // Panned off into empty space: both events lie outside the extent (0..100)
        seedPositions({ '1': { x: 400, y: 0 }, '2': { x: 800, y: 0 } })
        const { rerender } = render(<Graph />)
        await waitFor(() => expect(mockCy.add).toHaveBeenCalled())
        mockCy.fit.mockClear()

        graphData.causalRelationships = []
        rerender(<Graph />)
        await act(async () => {})

        expect(mockCy.fit).not.toHaveBeenCalled()
      })

      it('frames what is left when a change takes away everything in view', async () => {
        const { rerender } = render(<Graph />)
        await waitFor(() => expect(mockCy.add).toHaveBeenCalled())
        mockCy.fit.mockClear()
        mockCy.layout.mockClear()

        // Event 1 (at the origin, in view) goes; event 2 (at x 400) is
        // outside the visible extent (0..100).
        graphData.events = [mockEvents[1]!]
        graphData.causalRelationships = []
        rerender(<Graph />)

        await waitFor(() => expect(mockCy.fit).toHaveBeenCalledTimes(1))
        expect(mockCy.layout).not.toHaveBeenCalled()
      })

      it('keeps the view when what is left is still in it', async () => {
        const { rerender } = render(<Graph />)
        await waitFor(() => expect(mockCy.add).toHaveBeenCalled())
        mockCy.fit.mockClear()

        graphData.events = [mockEvents[0]!]
        graphData.causalRelationships = []
        rerender(<Graph />)
        await act(async () => {})

        expect(mockCy.fit).not.toHaveBeenCalled()
      })
    })

    it('transforms data correctly for Cytoscape', async () => {
      render(<Graph />)

      await waitFor(() => {
        expect(mockCy.add).toHaveBeenCalledWith(
          expect.arrayContaining([
            expect.objectContaining({
              data: expect.objectContaining({
                id: '1',
                event: mockEvents[0],
                // Labelled with what happened, not with the actor pair.
                label: 'Jan 1, 2023\nEvent 1'
              })
            }),
            expect.objectContaining({
              data: expect.objectContaining({
                id: '2',
                event: mockEvents[1],
                label: 'Jan 2, 2023\nEvent 2'
              })
            }),
            expect.objectContaining({
              data: expect.objectContaining({
                id: 'rel1',
                source: '1',
                target: '2',
                relationship: mockCausalRelationships[0]
              })
            })
          ])
        )
      })
    })

    it('handles empty data gracefully', async () => {
      graphData.events = []
      graphData.causalRelationships = []

      render(<Graph />)

      await waitFor(() => {
        expect(mockCy.add).toHaveBeenCalledWith([])
      })
    })
  })

  describe('Layout Management', () => {
    it('applies initial layout', async () => {
      render(<Graph />)

      await waitFor(() => {
        expect(mockCy.layout).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'cose' })
        )
      })
    })

    it('runs layout when applied', async () => {
      render(<Graph />)

      // Verify layout() was called with correct options
      await waitFor(() => {
        expect(mockCy.layout).toHaveBeenCalled()
      })
    })

    it('saves layout positions when layout stops', async () => {
      render(<Graph />)

      await waitFor(() => {
        expect(mockCy.on).toHaveBeenCalledWith('layoutstop', expect.any(Function))
      })

      const handlers = getEventHandlers(mockCy, 'layoutstop')
      expect(handlers.length).toBeGreaterThan(0)

      // Mock nodes with positions
      mockCy.nodes.mockReturnValue({
        forEach: (callback: (node: { id: () => string; data: (key: string) => unknown; position: () => { x: number; y: number } }) => void) => {
          // Events, not placeholders (whose positions are not saved)
          callback({
            id: () => '1',
            data: () => undefined,
            position: () => ({ x: 100, y: 200 })
          })
          callback({
            id: () => '2',
            data: () => undefined,
            position: () => ({ x: 300, y: 400 })
          })
        },
        // layoutstop also re-applies zoom-scaled label sizing to the nodes
        style: vi.fn()
      })

      handlers[0]!()

      // Kept for the open graph; a full layout is no arrangement made by hand
      expect(lastSavedRecord()).toMatchObject({
        positions: {
          '1': { x: 100, y: 200 },
          '2': { x: 300, y: 400 }
        },
        userArranged: false
      })
    })
  })

  describe('Analysis tools', () => {
    const tapNode = async (event: Event) => {
      const handlers = getEventHandlers(mockCy, 'tap', 'node')
      await act(async () => {
        handlers[handlers.length - 1]!({
          target: { data: () => ({ id: event.id, event }), hasClass: () => false }
        })
      })
    }

    it('only selects a tapped node: it does not open path exploration or suggestions', async () => {
      const onNodeClick = vi.fn()
      render(<Graph onNodeClick={onNodeClick} />)
      await waitFor(() => expect(mockCy.on).toHaveBeenCalledWith('tap', 'node', expect.any(Function)))

      await tapNode(mockEvents[0]!)

      expect(onNodeClick).toHaveBeenCalledWith(mockEvents[0])
      expect(hookSpies.startExploration).not.toHaveBeenCalled()
      expect(hookSpies.loadSuggestions).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'Explore Paths' })).toHaveAttribute('aria-pressed', 'false')
      expect(screen.getByRole('button', { name: 'Suggest Links' })).toHaveAttribute('aria-pressed', 'false')
    })

    it('does not open the tools when the focused event changes', async () => {
      const { rerender } = render(<Graph />)
      await waitFor(() => expect(mockCy.add).toHaveBeenCalled())
      rerender(<Graph focusEventId="1" />)
      await waitFor(() => expect(mockCy.getElementById).toHaveBeenCalledWith('1'))

      expect(hookSpies.startExploration).not.toHaveBeenCalled()
      expect(hookSpies.loadSuggestions).not.toHaveBeenCalled()
    })

    it('marks the tools unavailable, with a reason, until an event is selected', () => {
      render(<Graph />)
      const explore = screen.getByRole('button', { name: 'Explore Paths' })
      expect(explore).toHaveAttribute('aria-disabled', 'true')
      expect(explore).toHaveAttribute('title', expect.stringMatching(/Select an event/))

      fireEvent.click(explore)
      expect(hookSpies.startExploration).not.toHaveBeenCalled()
      expect(explore).toHaveAttribute('aria-pressed', 'false')
    })

    it('opens one tool at a time for the tapped event', async () => {
      render(<Graph />)
      await waitFor(() => expect(mockCy.on).toHaveBeenCalledWith('tap', 'node', expect.any(Function)))
      await tapNode(mockEvents[1]!)

      const explore = screen.getByRole('button', { name: 'Explore Paths' })
      const suggest = screen.getByRole('button', { name: 'Suggest Links' })
      expect(explore).not.toHaveAttribute('aria-disabled')

      fireEvent.click(explore)
      expect(explore).toHaveAttribute('aria-pressed', 'true')
      await waitFor(() => expect(hookSpies.startExploration).toHaveBeenCalledWith('2'))

      fireEvent.click(suggest)
      expect(suggest).toHaveAttribute('aria-pressed', 'true')
      expect(explore).toHaveAttribute('aria-pressed', 'false')
      expect(hookSpies.stopExploration).toHaveBeenCalled()
      await waitFor(() => expect(hookSpies.loadSuggestions).toHaveBeenCalledWith('2'))

      fireEvent.click(suggest)
      expect(suggest).toHaveAttribute('aria-pressed', 'false')
    })

    it('ends the exploration when its event is no longer selected', async () => {
      const { rerender } = render(<Graph focusEventId="1" />)
      fireEvent.click(await screen.findByRole('button', { name: 'Explore Paths' }))
      await waitFor(() => expect(hookSpies.startExploration).toHaveBeenCalledWith('1'))
      hookSpies.stopExploration.mockClear()

      rerender(<Graph />)
      await waitFor(() => expect(hookSpies.stopExploration).toHaveBeenCalled())
      expect(screen.getByRole('button', { name: 'Explore Paths' })).toHaveAttribute('aria-pressed', 'false')
    })

    it('lets the reader choose how far Explore Paths follows a chain, and explores again (Req 10.2)', async () => {
      render(<Graph />)
      await waitFor(() => expect(mockCy.on).toHaveBeenCalledWith('tap', 'node', expect.any(Function)))
      await tapNode(mockEvents[1]!)
      fireEvent.click(screen.getByRole('button', { name: 'Explore Paths' }))
      await waitFor(() => expect(hookSpies.startExploration).toHaveBeenCalledTimes(1))

      const depth = screen.getByLabelText('Follow chains up to') as HTMLSelectElement
      expect(depth.value).toBe('3')
      expect([...depth.options].map(o => o.value)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'])

      fireEvent.change(depth, { target: { value: '6' } })
      expect(hookSpies.updateExplorationOptions).toHaveBeenCalledWith({ maxDepth: 6 })
      expect((screen.getByLabelText('Follow chains up to') as HTMLSelectElement).value).toBe('6')
      await waitFor(() => expect(hookSpies.startExploration).toHaveBeenCalledTimes(2))
      expect(hookSpies.startExploration).toHaveBeenLastCalledWith('2')
    })

    it('gives the suggestions the graph it draws, and accepts through the hook alone', async () => {
      const onSuggestionAccept = vi.fn()
      const suggestion = {
        id: '1->2', cause_event_id: '1', effect_event_id: '2', suggested_weight: 0.6, confidence: 0.7,
        relationship_type: 'direct', reasoning: 'Close in time', isVisible: true, isProcessing: false
      }
      hookSpies.suggestions.list = [suggestion]
      hookSpies.acceptSuggestion.mockResolvedValue({ id: 'link' })
      try {
        render(<CausalGraphComponent events={mockEvents} causalRelationships={[]} onSuggestionAccept={onSuggestionAccept} />)
        expect(hookSpies.suggestionGraph).toHaveBeenLastCalledWith({ events: mockEvents, causalRelationships: [] })

        await waitFor(() => expect(mockCy.on).toHaveBeenCalledWith('tap', 'node', expect.any(Function)))
        await tapNode(mockEvents[0]!)
        fireEvent.click(screen.getByRole('button', { name: 'Suggest Links' }))
        await waitFor(() => expect(managerProps.last).toBeDefined())
        expect(managerProps.last!.events).toBe(mockEvents)
        expect(managerProps.last!.suggestions).toEqual([suggestion])

        await act(async () => {
          await managerProps.last!.onSuggestionAccept(suggestion)
        })
        expect(hookSpies.acceptSuggestion).toHaveBeenCalledTimes(1)
        expect(onSuggestionAccept).toHaveBeenCalledWith(suggestion)
      } finally {
        hookSpies.suggestions.list = []
        managerProps.last = undefined
      }
    })

    it('says the suggestions could not be loaded, with a retry, not that there are none (#161)', async () => {
      hookSpies.suggestions.error = 'The server reported an error (500).'
      try {
        render(<Graph />)
        await waitFor(() => expect(mockCy.on).toHaveBeenCalledWith('tap', 'node', expect.any(Function)))
        await tapNode(mockEvents[1]!)
        fireEvent.click(screen.getByRole('button', { name: 'Suggest Links' }))
        expect(await screen.findByText(/Couldn’t load the suggested links/)).toBeInTheDocument()
        expect(screen.queryByText(/No suggested links/)).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
        expect(hookSpies.loadSuggestions).toHaveBeenLastCalledWith('2', true)
      } finally {
        hookSpies.suggestions.error = null
      }
    })

    // #181: the panel lay over the events Draw Link asks to be clicked.
    it('closes the open tool when Draw Link starts, and stops drawing when a tool opens', async () => {
      render(<Graph />)
      await waitFor(() => expect(mockCy.on).toHaveBeenCalledWith('tap', 'node', expect.any(Function)))
      await tapNode(mockEvents[1]!)
      const tool = (name: string) => screen.getByRole('button', { name })
      for (const name of ['Suggest Links', 'Explore Paths']) {
        fireEvent.click(tool(name))
        expect(tool(name)).toHaveAttribute('aria-pressed', 'true')
        fireEvent.click(tool('Draw Link'))
        expect(tool(name)).toHaveAttribute('aria-pressed', 'false')
        expect(tool('Cancel Link')).toBeInTheDocument()
        fireEvent.click(tool(name))
        expect(tool('Draw Link')).toBeInTheDocument()
        fireEvent.click(tool(name))
      }
    })

    it('loads the suggestions again when another graph opens with the same event (a branch)', async () => {
      render(<Graph />)
      await waitFor(() => expect(mockCy.on).toHaveBeenCalledWith('tap', 'node', expect.any(Function)))
      await tapNode(mockEvents[1]!)
      fireEvent.click(screen.getByRole('button', { name: 'Suggest Links' }))
      await waitFor(() => expect(hookSpies.loadSuggestions).toHaveBeenCalledTimes(1))

      act(() => setTabGraphId('the-branch'))
      await waitFor(() => expect(hookSpies.loadSuggestions).toHaveBeenCalledTimes(2))
      expect(hookSpies.loadSuggestions).toHaveBeenLastCalledWith('2')
    })

    it('offers the last rejection back, even when no suggestion is left to list', async () => {
      const rejected = {
        id: '1->2', cause_event_id: '1', effect_event_id: '2', suggested_weight: 0.6, confidence: 0.7,
        relationship_type: 'direct', reasoning: 'Close in time', isVisible: false, isProcessing: false, isRejected: true
      }
      hookSpies.suggestions.recentlyRejected = rejected
      try {
        render(<CausalGraphComponent events={mockEvents} causalRelationships={[]} />)
        await waitFor(() => expect(mockCy.on).toHaveBeenCalledWith('tap', 'node', expect.any(Function)))
        await tapNode(mockEvents[0]!)
        fireEvent.click(screen.getByRole('button', { name: 'Suggest Links' }))
        await waitFor(() => expect(managerProps.last).toBeDefined())
        expect(screen.queryByText('No suggested links for this event.')).not.toBeInTheDocument()
        expect(managerProps.last!.recentlyRejected).toBe(rejected)
        managerProps.last!.onUndoReject(rejected)
        expect(hookSpies.undoRejection).toHaveBeenCalledWith(rejected)
      } finally {
        hookSpies.suggestions.recentlyRejected = null
        managerProps.last = undefined
      }
    })

    it('shows a suggested link\'s reasoning on hover, hidden from assistive technology, and takes it down with the suggestion', async () => {
      const suggestion = {
        id: '1->2', cause_event_id: '1', effect_event_id: '2', suggested_weight: 0.6, confidence: 0.7,
        relationship_type: 'contributory', reasoning: 'Close in time', isVisible: true, isProcessing: false
      }
      hookSpies.suggestions.list = [suggestion]
      try {
        const { rerender } = render(<CausalGraphComponent events={mockEvents} causalRelationships={[]} />)
        await waitFor(() => expect(mockCy.on).toHaveBeenCalledWith('tap', 'node', expect.any(Function)))
        await tapNode(mockEvents[0]!)
        fireEvent.click(screen.getByRole('button', { name: 'Suggest Links' }))
        await waitFor(() => expect(overlayProps.last?.suggestions).toEqual([suggestion]))

        act(() => overlayProps.last!.onSuggestionHover(suggestion, { x: 40, y: 40 }))
        const readout = screen.getByTestId('suggestion-hover')
        expect(readout).toHaveAttribute('aria-hidden', 'true')
        expect(readout).toHaveTextContent('Close in time')
        expect(readout).toHaveTextContent('contributory')

        // Accepted, rejected or hidden: it leaves the list, and the readout goes with it.
        hookSpies.suggestions.list = []
        rerender(<CausalGraphComponent events={mockEvents} causalRelationships={[]} />)
        await waitFor(() => expect(screen.queryByTestId('suggestion-hover')).not.toBeInTheDocument())
      } finally {
        hookSpies.suggestions.list = []
      }
    })

    it('respects enablePathExploration and enableSuggestions', () => {
      render(<Graph enablePathExploration={false} enableSuggestions={false} />)
      expect(screen.queryByRole('button', { name: 'Explore Paths' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Suggest Links' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Draw Link' })).toBeInTheDocument()
    })
  })

  describe('each graph keeps its own arrangement', () => {
    const event = (id: string, day: number): Event => ({
      id,
      description: `Event ${id}`,
      actor: 'Actor',
      target: 'Target',
      timestamp: `2023-04-${String((day % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      created_at: '2023-04-01T00:00:00Z',
      updated_at: '2023-04-01T00:00:00Z'
    })
    const graphA = Array.from({ length: 5 }, (_, i) => event(`a${i}`, i))
    const graphB = Array.from({ length: 5 }, (_, i) => event(`b${i}`, i))
    let original: ReturnType<typeof getMockStoreState>['sessionData']['viewportState']

    beforeEach(() => {
      const state = getMockStoreState()
      original = state.sessionData.viewportState
      state.sessionData.viewportState = { ...original, causalGraph: { layout: original.causalGraph.layout } }
      graphData.causalRelationships = []
      state.updateSessionData = vi.fn((update: { viewportState?: typeof original }) => {
        if (update.viewportState) state.sessionData.viewportState = update.viewportState
      })
    })
    afterEach(() => {
      getMockStoreState().sessionData.viewportState = original
      act(() => setTabGraphId(null))
      resetTabGraphForTests()
    })

    const recordOf = (graphId: string) => getMockStoreState().sessionData.viewportState.causalGraph.causalLayouts?.[graphId]

    /**
     * Opens a graph's canvas as the app does: the tab switches graph, and the
     * view remounts (MainLayout keys it on the graph) with that graph's data.
     */
    const open = async (graphId: string, events: Event[], { settle = true } = {}) => {
      act(() => setTabGraphId(graphId || null))
      // A fresh canvas: the last one was destroyed with its listeners
      mockCy._mockData.nodes = []
      mockCy._mockData.edges = []
      mockCy._mockData.eventHandlers.clear()
      mockCy.layout.mockClear()
      graphData.events = events
      const view = render(<Graph />)
      await waitFor(() => expect(mockCy.add).toHaveBeenCalled())
      await act(async () => {})
      if (settle && mockCy.layout.mock.calls.length > 0) {
        act(() => getEventHandlers(mockCy, 'layoutstop').forEach(handler => handler()))
      }
      return view
    }

    /** Drags these nodes together (a multi-selection), as Cytoscape reports it: one dragfree each. */
    const drag = async (moves: Array<{ id: string; x: number; y: number; placeholder?: boolean }>) => {
      await act(async () => {
        for (const { id, x, y, placeholder } of moves) {
          const drawn = mockCy._mockData.nodes.find(n => n.data.id === id)
          if (drawn) drawn.position = { x, y }
          const node = { id: () => id, data: (key: string) => (key === 'isForeign' ? placeholder : undefined), position: () => ({ x, y }) }
          getEventHandlers(mockCy, 'dragfree', 'node').forEach(handler => handler({ target: [node] }))
        }
      })
    }

    const imported = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => event(`${prefix}${i}`, 10 + i))

    it('keeps a hand arrangement of one graph through a visit to another', async () => {
      let view = await open('graph-a', graphA)
      await drag([{ id: 'a0', x: 5000, y: 5000 }])
      expect(recordOf('graph-a')).toMatchObject({ userArranged: true, positions: { a0: { x: 5000, y: 5000 } } })
      view.unmount()

      // Graph B is laid out automatically: its own record, not A's
      view = await open('graph-b', graphB)
      expect(recordOf('graph-b')?.userArranged).toBe(false)
      expect(recordOf('graph-a')?.userArranged).toBe(true)
      view.unmount()

      // Back to A, and an import into it: placed among the arrangement
      view = await open('graph-a', graphA)
      expect(mockCy.layout).not.toHaveBeenCalled()
      graphData.events = [...graphA, ...imported('ai', 6)]
      view.rerender(<Graph />)
      await act(async () => {})

      expect(mockCy.layout).not.toHaveBeenCalled()
      expect(recordOf('graph-a')?.positions.a0).toEqual({ x: 5000, y: 5000 })
    })

    it('keeps graph A’s hand arrangement through A, B and A again, each drawn from its own (graph-scoped) data', async () => {
      // As the view passes them: each graph's events and links, by graph
      const data: Record<string, { events: Event[]; causalRelationships: CausalRelationship[] }> = {
        'graph-a': { events: graphA, causalRelationships: [] },
        'graph-b': { events: graphB, causalRelationships: [] }
      }
      const show = async (graphId: string) => {
        act(() => setTabGraphId(graphId))
        mockCy._mockData.nodes = []
        mockCy._mockData.edges = []
        mockCy._mockData.eventHandlers.clear()
        mockCy.layout.mockClear()
        const view = render(<Graph key={graphId} {...data[graphId]!} />)
        await waitFor(() => expect(mockCy.add).toHaveBeenCalled())
        await act(async () => {})
        if (mockCy.layout.mock.calls.length > 0) {
          act(() => getEventHandlers(mockCy, 'layoutstop').forEach(handler => handler()))
        }
        return view
      }

      let view = await show('graph-a')
      await drag([{ id: 'a0', x: 5000, y: 5000 }])
      view.unmount()
      view = await show('graph-b')
      view.unmount()
      view = await show('graph-a')

      expect(mockCy.layout).not.toHaveBeenCalled()
      expect(recordOf('graph-a')).toMatchObject({ userArranged: true, positions: { a0: { x: 5000, y: 5000 } } })
      expect(recordOf('graph-b')?.userArranged).toBe(false)

      // An import into A is placed among the arrangement
      data['graph-a']!.events = [...graphA, ...imported('ai', 6)]
      view.rerender(<Graph key="graph-a" {...data['graph-a']!} />)
      await act(async () => {})
      expect(mockCy.layout).not.toHaveBeenCalled()
      expect(recordOf('graph-a')?.positions.a0).toEqual({ x: 5000, y: 5000 })
    })

    it('lays out an import into an automatic graph though another graph was arranged by hand', async () => {
      let view = await open('graph-b', graphB)
      view.unmount()
      view = await open('graph-a', graphA)
      await drag([{ id: 'a0', x: 5000, y: 5000 }])
      view.unmount()

      view = await open('graph-b', graphB)
      graphData.events = [...graphB, ...imported('bi', 50)]
      view.rerender(<Graph />)
      await act(async () => {})

      expect(mockCy.layout).toHaveBeenCalledTimes(1)
    })

    it('keeps the arrangement of a canvas with no graph open under one key of its own', async () => {
      await open('', graphA)
      await drag([{ id: 'a1', x: 10, y: 20 }])
      expect(recordOf(NO_GRAPH_KEY)?.positions.a1).toEqual({ x: 10, y: 20 })
    })

    it('saves a drag of several nodes once', async () => {
      await open('graph-a', graphA)
      const state = getMockStoreState()
      state.updateSessionData.mockClear()

      await drag([{ id: 'a0', x: 1, y: 1 }, { id: 'a1', x: 2, y: 2 }, { id: 'a2', x: 3, y: 3 }])

      expect(state.updateSessionData).toHaveBeenCalledTimes(1)
      expect(recordOf('graph-a')?.positions).toMatchObject({ a0: { x: 1, y: 1 }, a1: { x: 2, y: 2 }, a2: { x: 3, y: 3 } })
    })

    it('does not count a moved placeholder as a hand arrangement', async () => {
      await open('graph-a', graphA)
      const state = getMockStoreState()
      state.updateSessionData.mockClear()

      await drag([{ id: 'elsewhere', x: 1, y: 1, placeholder: true }])

      expect(state.updateSessionData).not.toHaveBeenCalled()
      expect(recordOf('graph-a')?.userArranged).toBe(false)
    })

    it('lets no node be taken hold of while a layout moves the graph, overlapping layouts included', async () => {
      await open('graph-a', graphA, { settle: false })
      const start = (layout: unknown) => act(() => getEventHandlers(mockCy, 'layoutstart').forEach(handler => handler({ layout })))
      const stop = (layout: unknown) => act(() => getEventHandlers(mockCy, 'layoutstop').forEach(handler => handler({ layout })))
      // The first visit's layout is still running
      const first = { options: { name: 'cose' } }
      start(first)
      expect(mockCy.autoungrabify()).toBe(true)

      // Another starts before it ends (a layout chosen in the panel)
      const second = { options: { name: 'grid' } }
      start(second)
      stop(first)
      expect(mockCy.autoungrabify()).toBe(true)
      stop(second)
      expect(mockCy.autoungrabify()).toBe(false)
      // A second end of a layout already ended (a force layout stopped, then
      // settling) changes nothing
      start(first)
      stop(first)
      stop(first)
      expect(mockCy.autoungrabify()).toBe(false)
    })

    it('leaves nodes grabbable during a layout preview, which is undone, not saved', async () => {
      await open('graph-a', graphA, { settle: false })
      const preview = { options: { name: 'grid' } }
      markPreviewLayout(preview as never)
      act(() => getEventHandlers(mockCy, 'layoutstart').forEach(handler => handler({ layout: preview })))
      expect(mockCy.autoungrabify()).toBe(false)
    })

    it('keeps the layout a graph was first laid out with, whatever the session default becomes', async () => {
      const state = getMockStoreState()
      state.sessionData.viewportState.causalGraph.layout = 'grid'
      let view = await open('graph-a', graphA)
      expect(recordOf('graph-a')?.layout).toBe('grid')
      view.unmount()

      // Another graph's layout is chosen, and becomes the default
      state.sessionData.viewportState = {
        ...state.sessionData.viewportState,
        causalGraph: { ...state.sessionData.viewportState.causalGraph, layout: 'dagre' }
      }
      view = await open('graph-b', graphB)
      expect(recordOf('graph-b')?.layout).toBe('dagre')
      expect(recordOf('graph-a')?.layout).toBe('grid')
      view.unmount()
    })

    it('keeps the hand arrangement when the graph is opened with a filter that shows nothing', async () => {
      let view = await open('graph-a', graphA)
      await drag([{ id: 'a0', x: 5000, y: 5000 }])
      view.unmount()

      act(() => setTabGraphId('graph-a'))
      mockCy._mockData.nodes = []
      mockCy._mockData.eventHandlers.clear()
      mockCy.layout.mockClear()
      graphData.events = []
      view = render(<Graph />)
      await act(async () => {})
      // No layout of nothing, whose end would have ended the hand arrangement
      expect(mockCy.layout).not.toHaveBeenCalled()
      expect(recordOf('graph-a')?.userArranged).toBe(true)

      // The filter cleared: drawn where it was left, and framed
      graphData.events = graphA
      mockCy.fit.mockClear()
      view.rerender(<Graph />)
      await act(async () => {})
      expect(mockCy.layout).not.toHaveBeenCalled()
      expect(mockCy.fit).toHaveBeenCalled()
      expect(recordOf('graph-a')?.positions.a0).toEqual({ x: 5000, y: 5000 })
    })

    it('draws a canvas keeping nothing (the Compare dialog) with the open graph’s layout, as its panel shows', async () => {
      const state = getMockStoreState()
      state.sessionData.viewportState = {
        ...state.sessionData.viewportState,
        causalGraph: { layout: 'time', causalLayouts: { 'graph-a': { positions: { a0: { x: 1, y: 1 } }, userArranged: true, layout: 'grid', usedAt: 1 } } }
      }
      act(() => setTabGraphId('graph-a'))
      mockCy._mockData.nodes = []
      mockCy.layout.mockClear()
      graphData.events = graphA
      render(<Graph readOnly persistPositions={false} />)
      await waitFor(() => expect(mockCy.layout).toHaveBeenCalled())

      expect(mockCy.layout).toHaveBeenCalledWith(expect.objectContaining({ name: 'grid' }))
    })
  })

  describe('keys while a causal chain is explored', () => {
    beforeEach(() => {
      hookSpies.chain.isNavigating = true
    })
    afterEach(() => {
      hookSpies.chain.isNavigating = false
    })

    it('steps along the chain once on the canvas, without also moving the selection', async () => {
      const onNodeClick = vi.fn()
      render(<Graph onNodeClick={onNodeClick} />)
      await waitFor(() => expect(mockCy.add).toHaveBeenCalled())
      const canvas = screen.getByRole('application')
      canvas.focus()

      fireEvent.keyDown(canvas, { key: 'ArrowRight' })
      fireEvent.keyDown(canvas, { key: 'ArrowDown' })

      expect(hookSpies.nextStep).toHaveBeenCalledTimes(1)
      expect(hookSpies.nextPath).toHaveBeenCalledTimes(1)
      expect(onNodeClick).not.toHaveBeenCalled()
      expect(getMockStoreState().selectedEvents).toEqual([])
    })

    it('leaves the arrow keys and Space to another control on the page that has the focus', async () => {
      const user = userEvent.setup()
      render(
        <>
          <label>Search <input type="text" /></label>
          <button type="button">Elsewhere</button>
          <Graph />
        </>
      )
      await waitFor(() => expect(mockCy.add).toHaveBeenCalled())

      await user.click(screen.getByRole('textbox', { name: 'Search' }))
      await user.keyboard('{ArrowLeft}{ArrowRight}{ArrowUp}{ArrowDown}')
      await user.click(screen.getByRole('button', { name: 'Elsewhere' }))
      await user.keyboard('{ArrowRight}{ArrowDown}')
      expect(screen.getByRole('button', { name: 'Elsewhere' })).toHaveFocus()

      expect(hookSpies.nextStep).not.toHaveBeenCalled()
      expect(hookSpies.previousStep).not.toHaveBeenCalled()
      expect(hookSpies.nextPath).not.toHaveBeenCalled()
      expect(hookSpies.toggleAutoAdvance).not.toHaveBeenCalled()
    })

    it('leaves the arrow keys to an open menu (the context menu does not take the focus)', async () => {
      const user = userEvent.setup()
      render(
        <>
          <div role="menu" aria-label="Event actions" />
          <Graph />
        </>
      )
      await waitFor(() => expect(mockCy.add).toHaveBeenCalled())
      expect(document.activeElement).toBe(document.body)

      await user.keyboard('{ArrowDown}{ArrowUp}{ArrowRight}')

      expect(hookSpies.nextPath).not.toHaveBeenCalled()
      expect(hookSpies.previousPath).not.toHaveBeenCalled()
      expect(hookSpies.nextStep).not.toHaveBeenCalled()
    })

    it('steps the chain after a click on the canvas, which leaves the focus on the page', async () => {
      const user = userEvent.setup()
      render(<Graph />)
      await waitFor(() => expect(mockCy.add).toHaveBeenCalled())
      const canvas = screen.getByRole('application')
      // As Cytoscape does: a press on its canvas is prevented, so the browser
      // moves no focus to it, and whatever had the focus is blurred.
      canvas.addEventListener('mousedown', event => {
        event.preventDefault()
        ;(document.activeElement as HTMLElement | null)?.blur()
      }, true)

      await user.click(canvas)
      expect(document.activeElement).toBe(document.body)
      await user.keyboard('{ArrowRight}{ArrowDown}{ArrowLeft}')

      expect(hookSpies.nextStep).toHaveBeenCalledTimes(1)
      expect(hookSpies.nextPath).toHaveBeenCalledTimes(1)
      expect(hookSpies.previousStep).toHaveBeenCalledTimes(1)
    })

    it('lets Space press a focused button, and toggles auto-advance from the canvas', async () => {
      render(<Graph />)
      await waitFor(() => expect(mockCy.add).toHaveBeenCalled())

      const button = screen.getByRole('button', { name: 'Draw Link' })
      button.focus()
      expect(fireEvent.keyDown(button, { key: ' ' })).toBe(true) // not prevented
      expect(hookSpies.toggleAutoAdvance).not.toHaveBeenCalled()

      const canvas = screen.getByRole('application')
      expect(fireEvent.keyDown(canvas, { key: ' ' })).toBe(false) // handled
      expect(hookSpies.toggleAutoAdvance).toHaveBeenCalledTimes(1)
    })
  })

  describe('Focus Event', () => {
    it('focuses on event when focusEventId prop changes, keeping the user’s zoom', async () => {
      const { rerender } = render(<Graph />)

      await waitFor(() => {
        expect(mockCy.add).toHaveBeenCalled()
      })

      rerender(<Graph focusEventId="1" />)

      await waitFor(() => {
        expect(mockCy.getElementById).toHaveBeenCalledWith('1')
      })
      // At most a pan to bring it into view: never a jump to a fixed zoom.
      for (const [options] of mockCy.animate.mock.calls) {
        expect(options).not.toHaveProperty('zoom')
      }
    })
  })

  describe('Cleanup', () => {
    it('cleans up Cytoscape instance on unmount', async () => {
      const { unmount } = render(<Graph />)

      await waitFor(() => {
        expect(mockCy.add).toHaveBeenCalled()
      })

      unmount()

      expect(mockCy.destroy).toHaveBeenCalled()
    })
  })

  describe('Props', () => {
    it('respects maxDepth prop', async () => {
      render(<Graph maxDepth={5} />)

      const container = document.querySelector('.causal-graph-container')
      expect(container).toBeInTheDocument()

      await waitFor(() => {
        expect(mockCy.add).toHaveBeenCalled()
      })
    })

    it('draws exactly the events and links it is given', async () => {
      const propEvents: Event[] = [
        {
          id: 'prop-event-1',
          description: 'Prop Event 1',
          actor: 'Actor A',
          target: 'Target B',
          timestamp: '2023-01-01T00:00:00Z',
          created_at: '2023-01-01T00:00:00Z',
          updated_at: '2023-01-01T00:00:00Z'
        }
      ]
      const propRelationships: CausalRelationship[] = []

      render(
        <CausalGraphComponent
          events={propEvents}
          causalRelationships={propRelationships}
        />
      )

      await waitFor(() => {
        expect(mockCy.add).toHaveBeenCalled()
      })

      const addedElements = (mockCy.add.mock.calls[0] as unknown[][])[0] as Array<{ data: { id: string } }>
      const addedIds = addedElements.map((el) => el.data.id)
      expect(addedIds).toContain('prop-event-1')
      expect(addedIds).not.toContain('1')
      expect(addedIds).not.toContain('2')
    })
  })

  describe('Cross-Graph References', () => {
    it('synthesizes foreign placeholder nodes and styles cross-graph edges with distinct classes', async () => {
      const localEvents: Event[] = [
        {
          id: 'local-event-1',
          description: 'Local Event',
          actor: 'Local Actor',
          target: 'Local Target',
          timestamp: '2023-01-01T00:00:00Z',
          created_at: '2023-01-01T00:00:00Z',
          updated_at: '2023-01-01T00:00:00Z'
        }
      ]

      const crossGraphRelationships: CausalRelationship[] = [
        {
          id: 'cross-rel-1',
          cause_event_id: 'local-event-1',
          effect_event_id: 'foreign-event-99',
          weight: 0.85,
          evidence: 'Cross-graph causal influence',
          confidence: 0.9,
          relationship_type: 'direct',
          isCrossGraph: true,
          effectGraphId: 'graph-beta',
          created_at: '2023-01-01T00:00:00Z',
          updated_at: '2023-01-01T00:00:00Z'
        }
      ]

      render(
        <CausalGraphComponent
          events={localEvents}
          causalRelationships={crossGraphRelationships}
        />
      )

      await waitFor(() => {
        expect(mockCy.add).toHaveBeenCalled()
      })

      const addedElements = (mockCy.add.mock.calls[0] as unknown[][])[0] as Array<{
        data: { id: string; crossGraphLabel?: string }
        classes?: string
      }>

      // Verify foreign placeholder node was synthesized
      const foreignNode = addedElements.find(el => el.data.id === 'foreign-event-99')
      expect(foreignNode).toBeDefined()
      expect(foreignNode?.classes).toBe('foreign-node')

      // Verify cross-graph edge was created with distinct styling class
      const crossEdge = addedElements.find(el => el.data.id === 'cross-rel-1')
      expect(crossEdge).toBeDefined()
      expect(crossEdge?.classes).toBe('cross-graph')
      expect(crossEdge?.data.crossGraphLabel).toContain('graph-be')
    })

    it('applies divergence-point class to nodes matching divergenceEventIds', async () => {
      const events: Event[] = [
        {
          id: 'event-pod',
          actor: 'Actor A',
          target: 'Target B',
          description: 'Pivotal Divergence Event',
          timestamp: '2023-01-01T00:00:00Z',
          created_at: '2023-01-01T00:00:00Z',
          updated_at: '2023-01-01T00:00:00Z',
        },
        {
          id: 'event-standard',
          actor: 'Actor C',
          target: 'Target D',
          description: 'Standard Event',
          timestamp: '2023-01-02T00:00:00Z',
          created_at: '2023-01-02T00:00:00Z',
          updated_at: '2023-01-02T00:00:00Z',
        },
      ]

      render(
        <Graph
          events={events}
          divergenceEventIds={['event-pod']}
        />
      )

      await waitFor(() => {
        expect(mockCy.add).toHaveBeenCalled()
      })

      const addedElements = (mockCy.add.mock.calls[0] as unknown[][])[0] as Array<{
        data: { id: string }
        classes?: string
      }>

      const podNode = addedElements.find(el => el.data.id === 'event-pod')
      expect(podNode).toBeDefined()
      expect(podNode?.classes).toContain('divergence-point')

      const standardNode = addedElements.find(el => el.data.id === 'event-standard')
      expect(standardNode).toBeDefined()
      expect(standardNode?.classes).toBeUndefined()
    })
  })
  describe('an item another writer just added (the live change feed)', () => {
    type Rule = { selector: string; style: Record<string, unknown> }
    type Added = { data: { id: string }; classes?: string }
    const added = (): Added[] => (mockCy.add.mock.calls[0] as unknown[][])[0] as Added[]
    const element = (id: string) =>
      [...mockCy.nodes().map((n: { id: () => string }) => n), ...mockCy.edges().map((e: { id: () => string }) => e)].find(
        (el: { id: () => string }) => el.id() === id
      ) as { hasClass: (name: string) => boolean } | undefined

    beforeEach(() => resetLiveChangesStore())
    afterEach(() => {
      resetLiveChangesStore()
      document.documentElement.classList.remove('dark')
    })

    it('is drawn with the live-new class, ringed in the fresh colour, and the ring is gone once the highlight ends', async () => {
      useLiveChangesStore.getState().markFresh([
        { type: 'event', id: '1' },
        { type: 'relationship', id: 'rel1' },
      ])
      render(<Graph />)
      await waitFor(() => expect(mockCy.add).toHaveBeenCalled())

      // Drawn ringed: what was fresh when the graph was drawn carries the class.
      expect(added().find((el) => el.data.id === '1')?.classes).toContain('live-new')
      expect(added().find((el) => el.data.id === 'rel1')?.classes).toContain('live-new')
      expect(added().find((el) => el.data.id === '2')?.classes ?? '').not.toContain('live-new')

      // The class is what the stylesheet rings, in the palette's fresh colour.
      const sheet = (mockedCytoscape.mock.calls[0]?.[0]?.style ?? []) as Rule[]
      const light = GRAPH_PALETTES.light
      expect(sheet.find((r) => r.selector === 'node.live-new')?.style).toMatchObject({ 'border-color': light.freshRing })
      expect(sheet.find((r) => r.selector === 'edge.live-new')?.style).toMatchObject({
        'line-color': light.freshRing,
        'target-arrow-color': light.freshRing,
      })
      // Green, which neither the baseline nor the divergence accent is.
      expect(light.freshRing).not.toBe(light.selectedBorder)

      // Something arriving after the draw is ringed without a redraw...
      mockCy.add.mockClear()
      act(() => useLiveChangesStore.getState().markFresh([{ type: 'event', id: '2' }]))
      expect(element('2')?.hasClass('live-new')).toBe(true)
      expect(mockCy.add).not.toHaveBeenCalled()

      // ...and un-ringed when the highlight ends.
      act(() => useLiveChangesStore.setState({ fresh: { event: {}, arc: {}, relationship: {} } }))
      expect(element('1')?.hasClass('live-new')).toBe(false)
      expect(element('2')?.hasClass('live-new')).toBe(false)
      expect(element('rel1')?.hasClass('live-new')).toBe(false)
    })

    it('rings in the dark palette\'s fresh colour in dark mode', async () => {
      document.documentElement.classList.add('dark')
      render(<Graph />)
      await waitFor(() => expect(mockedCytoscape).toHaveBeenCalled())
      const sheet = (mockedCytoscape.mock.calls[0]?.[0]?.style ?? []) as Rule[]
      expect(sheet.find((r) => r.selector === 'node.live-new')?.style['border-color']).toBe(GRAPH_PALETTES.dark.freshRing)
      expect(GRAPH_PALETTES.dark.freshRing).not.toBe(GRAPH_PALETTES.light.freshRing)
    })
  })

  describe('Theme and relationship types', () => {
    type Rule = { selector: string; style: Record<string, unknown> }
    const initialSheet = () => (mockedCytoscape.mock.calls[0]?.[0]?.style ?? []) as Rule[]
    const rule = (sheet: Rule[], selector: string) => sheet.find((r) => r.selector === selector)?.style

    afterEach(() => {
      document.documentElement.classList.remove('dark', 'high-contrast')
    })

    it('draws each relationship type in its own colour and line style', async () => {
      render(<Graph />)
      await waitFor(() => expect(mockedCytoscape).toHaveBeenCalled())
      const sheet = initialSheet()
      const light = GRAPH_PALETTES.light

      // Direct is the base edge: solid
      expect(rule(sheet, 'edge')).toMatchObject({ 'line-style': 'solid', 'line-color': light.edgeDirect, opacity: 1 })
      expect(rule(sheet, 'edge[relationshipType = "indirect"]')).toMatchObject({
        'line-style': 'dashed', 'line-color': light.edgeIndirect, 'target-arrow-color': light.edgeIndirect
      })
      expect(rule(sheet, 'edge[relationshipType = "contributory"]')).toMatchObject({
        'line-style': 'dashed', 'line-cap': 'round', 'line-color': light.edgeContributory
      })
      // The old weight-coloured rules are gone: width carries the weight
      expect(sheet.some((r) => r.selector.includes('weight'))).toBe(false)
      expect(rule(sheet, 'node')).toMatchObject({ 'background-color': light.nodeFill, 'border-color': light.nodeBorder })
      // No raw hex outside the palette and the label ink/surface
      const allowed = new Set<unknown>([...Object.values(light), '#18181b', '#475569', '#ffffff', '#e2dfd7'])
      for (const r of sheet) {
        for (const [key, value] of Object.entries(r.style)) {
          if (typeof value === 'string' && value.startsWith('#')) expect(allowed.has(value), `${r.selector} ${key}`).toBe(true)
        }
      }
    })

    it('gives each edge its relationship type to style by', async () => {
      render(<Graph />)
      await waitFor(() => {
        expect(mockCy.add).toHaveBeenCalledWith(
          expect.arrayContaining([
            expect.objectContaining({ data: expect.objectContaining({ id: 'rel1', relationshipType: 'direct' }) })
          ])
        )
      })
    })

    it('starts in the dark palette when the page is dark', async () => {
      document.documentElement.classList.add('dark')
      render(<Graph />)
      await waitFor(() => expect(mockedCytoscape).toHaveBeenCalled())
      expect(rule(initialSheet(), 'edge')?.['line-color']).toBe(GRAPH_PALETTES.dark.edgeDirect)
    })

    it('replaces the whole stylesheet when dark mode or high contrast is switched on', async () => {
      render(<Graph />)
      await waitFor(() => expect(screen.queryByText('Initializing causal graph...')).not.toBeInTheDocument())
      mockCy.style.mockClear()

      const lastSheet = () => {
        const calls = mockCy.style.mock.calls.filter((call) => Array.isArray(call[0]))
        return calls[calls.length - 1]?.[0] as Rule[] | undefined
      }

      act(() => {
        document.documentElement.classList.add('dark')
      })
      await waitFor(() => expect(lastSheet()).toBeDefined())
      expect(rule(lastSheet()!, 'edge')?.['line-color']).toBe(GRAPH_PALETTES.dark.edgeDirect)
      expect(rule(lastSheet()!, 'node:selected')?.['background-color']).toBe(GRAPH_PALETTES.dark.selectedFill)

      mockCy.style.mockClear()
      act(() => {
        document.documentElement.classList.add('high-contrast')
      })
      await waitFor(() => expect(lastSheet()).toBeDefined())
      const hc = lastSheet()!
      expect(rule(hc, 'edge')?.['line-color']).toBe(GRAPH_PALETTES['high-contrast-dark'].edgeDirect)
      // High contrast also thickens the lines
      expect(rule(hc, 'edge')?.width).toBe('mapData(weight, 0, 1, 3, 9)')

      // The legend follows too
      const legend = screen.getByRole('note', { name: 'Legend' })
      expect(legend.querySelector('line')?.getAttribute('stroke')).toBe(GRAPH_PALETTES['high-contrast-dark'].edgeDirect)
    })

    it('keeps a legend that names each type by its line style', () => {
      render(<Graph />)
      const legend = screen.getByRole('note', { name: 'Legend' })
      expect(legend).toHaveTextContent('direct (solid)')
      expect(legend).toHaveTextContent('indirect (dashed)')
      expect(legend).toHaveTextContent('contributory (dotted)')
      expect(legend).toHaveTextContent('thicker = stronger')
      expect(legend).not.toHaveTextContent('Point of divergence')
    })

    it('adds divergence points to the legend when there are any', () => {
      render(<Graph divergenceEventIds={['1']} />)
      expect(screen.getByRole('note', { name: 'Legend' })).toHaveTextContent('Point of divergence')
    })
  })

  describe('Using the canvas', () => {
    it('lays the graph out with the shared, tuned force options', async () => {
      render(<Graph />)
      await waitFor(() => {
        expect(mockCy.layout).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'cose',
            idealEdgeLength: getDefaultLayoutOptions('cose').idealEdgeLength,
            nodeRepulsion: getDefaultLayoutOptions('cose').nodeRepulsion,
            componentSpacing: getDefaultLayoutOptions('cose').componentSpacing,
            gravity: getDefaultLayoutOptions('cose').gravity,
            padding: FIT_PADDING
          })
        )
      })
    })

    it('stretches a force layout to the canvas aspect before fitting it', async () => {
      render(<Graph />)
      await waitFor(() => {
        expect(getEventHandlers(mockCy, 'layoutstop').length).toBeGreaterThan(0)
      })
      // A square 200x200 cloud on an 800x400 canvas (740x340 inside the padding)
      mockCy._mockData.nodes.forEach((node, i) => {
        node.position = i % 2 ? { x: 200, y: 200 } : { x: 0, y: 0 }
      })
      mockCy.fit.mockClear()

      getEventHandlers(mockCy, 'layoutstop')[0]!({ layout: { options: { name: 'cose' } } })

      const xs = mockCy._mockData.nodes.map((n) => n.position!.x)
      const ys = mockCy._mockData.nodes.map((n) => n.position!.y)
      const width = Math.max(...xs) - Math.min(...xs)
      const height = Math.max(...ys) - Math.min(...ys)
      expect(height).toBe(200)
      expect(width / height).toBeCloseTo(740 / 340, 5)
      // Then framed
      expect(mockCy.fit).toHaveBeenCalledWith(undefined, FIT_PADDING)
    })

    it('leaves a layered layout its own shape', async () => {
      render(<Graph />)
      await waitFor(() => {
        expect(getEventHandlers(mockCy, 'layoutstop').length).toBeGreaterThan(0)
      })
      mockCy._mockData.nodes.forEach((node, i) => {
        node.position = i % 2 ? { x: 200, y: 200 } : { x: 0, y: 0 }
      })

      getEventHandlers(mockCy, 'layoutstop')[0]!({ layout: { options: { name: 'dagre' } } })

      mockCy._mockData.nodes.forEach((node, i) => {
        expect(node.position).toEqual(i % 2 ? { x: 200, y: 200 } : { x: 0, y: 0 })
      })
    })
  })

  describe('the Layout popover', () => {
    it('takes focus when it opens, and closes on Escape or a press outside it', async () => {
      render(<Graph />)
      const trigger = screen.getByRole('button', { name: /^Layout/ })
      const panel = document.getElementById('graph-sidebar')!

      fireEvent.click(trigger)
      expect(panel.className).toMatch(/\bflex\b/)
      await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true))

      fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(panel.className).toMatch(/\bhidden\b/)
      expect(trigger).toHaveFocus()

      fireEvent.click(trigger)
      fireEvent.pointerDown(document.body)
      expect(panel.className).toMatch(/\bhidden\b/)
    })
  })
})
