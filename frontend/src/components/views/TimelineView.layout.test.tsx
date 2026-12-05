/**
 * The Timeline view's hierarchy: the timeline is the subject, so its canvas
 * takes most of the window and the pressure analysis below it starts closed.
 *
 * The canvas used to be capped at 360px while the pressure panel -- four stat
 * tiles, a chip row and a list, each in a card -- stood taller than it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter } from 'react-router'
import { TimelineView } from './TimelineView'
import { useEvents } from '@/hooks/useEvents'
import { useArcs } from '@/hooks/useArcs'
import { useGlobalStore } from '@/stores/globalStore'
import type { Arc, Event, FilterState } from '@/types'
import type { TimelineProps } from '@/components/timeline/Timeline'
import { timelineContentHeight } from '@/components/timeline/timelineLayout'
import { answerGraphReads, answerEmptyGraphContent } from '@/test/apiStubs'

const probe = vi.hoisted(() => ({ props: null as TimelineProps | null, history: [] as TimelineProps[] }))

vi.mock('@/components/timeline/Timeline', () => ({
  Timeline: (props: TimelineProps) => {
    probe.props = props
    probe.history.push(props)
    return <div data-testid="timeline" />
  },
}))
vi.mock('@/hooks/useEvents')
vi.mock('@/hooks/useArcs')
// No server: the pressures come back empty rather than as refused requests.
vi.mock('@/hooks/useAPI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useAPI')>()
  return {
    ...actual,
    useInferredPressures: () => ({ data: [], isLoading: false, error: null, refetch: vi.fn() }),
    useCausalRelationships: () => ({ data: [], isLoading: false, error: null }),
  }
})

type EventsQuery = ReturnType<typeof useEvents>
type ArcsQuery = ReturnType<typeof useArcs>

const events: Event[] = [
  {
    id: 'e1',
    description: 'Babbage completes the Engine',
    actor: 'Babbage',
    target: 'Treasury',
    timestamp: '1843-11-20T00:00:00.000Z',
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
  },
]

function arcAtLevel(id: string, level: number): Arc {
  return {
    id,
    name: `Arc ${id}`,
    description: '',
    start_time: '1840-01-01T00:00:00.000Z',
    end_time: '1850-01-01T00:00:00.000Z',
    level,
    parent_arc_id: null,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
  }
}

const filters: FilterState = {
  dateRange: null,
  actors: [],
  targets: [],
  eventTypes: [],
  arcLevels: [],
  causalWeightRange: [0, 1],
  confidenceThreshold: 0,
  searchQuery: '',
}

const originalInnerHeight = window.innerHeight

function setWindowHeight(height: number) {
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height })
}

function setLoaded(arcs: Arc[], isLoading = false) {
  vi.mocked(useEvents).mockReturnValue({ data: isLoading ? undefined : events, isLoading, error: null } as EventsQuery)
  vi.mocked(useArcs).mockReturnValue({ data: isLoading ? undefined : arcs, isLoading, error: null } as ArcsQuery)
}

function renderView(arcs: Arc[] = [arcAtLevel('a1', 0)]) {
  setLoaded(arcs)
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const tree = () => (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <TimelineView />
      </BrowserRouter>
    </QueryClientProvider>
  )
  const result = render(tree())
  return { ...result, rerenderView: () => result.rerender(tree()) }
}

function canvasHeight(): number | undefined {
  return probe.props?.height
}

// The requests the app makes in the background are answered here, not by
// whatever server happens to be running (see src/test/apiStubs.ts).
beforeEach(() => {
  answerGraphReads()
  answerEmptyGraphContent()
})

describe('TimelineView layout', () => {
  beforeEach(() => {
    probe.props = null
    probe.history = []
    useGlobalStore.setState({ errors: [], activeFilters: { ...filters }, selectedEvents: [], selectedArcs: [] })
  })

  afterEach(() => {
    setWindowHeight(originalInnerHeight)
  })

  it('sizes the canvas to the timeline content, whatever the window height', () => {
    setWindowHeight(1400)
    renderView()
    // A tall window adds nothing: extra height was an empty band between the
    // arc rows and the event track.
    expect(canvasHeight()).toBe(timelineContentHeight([arcAtLevel('a1', 0)]))
  })

  it('grows when arcs need more rows', () => {
    setWindowHeight(600)
    // Overlapping top-level arcs stack into rows (children stay collapsed)
    const first = arcAtLevel('a1', 0)
    const overlapping = { ...arcAtLevel('a2', 0), start_time: '1845-01-01T00:00:00.000Z', end_time: '1855-01-01T00:00:00.000Z' }
    renderView([first, overlapping])
    expect(canvasHeight()).toBe(timelineContentHeight([first, overlapping]))
    expect(canvasHeight()).toBeGreaterThan(timelineContentHeight([first]))
  })

  it('names the view for the outline, leaving the top of the card to the canvas', () => {
    renderView()
    // The breadcrumb and the navigation already show which view this is.
    const title = screen.getByRole('heading', { level: 2, name: 'Timeline' })
    expect(title).toHaveClass('sr-only')
  })

  it('opens with the pressure analysis collapsed below the timeline', () => {
    renderView()

    const heading = screen.getByRole('heading', { level: 3, name: 'Pressure Analysis' })
    const toggle = screen.getByRole('button', { name: 'Pressure Analysis' })
    expect(heading).toContainElement(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    // The timeline comes first in reading order.
    const timeline = screen.getByTestId('timeline')
    expect(timeline.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // The stat tiles are gone.
    for (const label of ['Total', 'Visible', 'Avg Confidence', 'Hidden']) {
      expect(screen.queryByText(label, { exact: true })).not.toBeInTheDocument()
    }
  })

  // #142: on a phone the timeline's opening zoom waits for the measured card;
  // spent on the 800 px placeholder, it was never tried at the real width.
  it('says the canvas width is a placeholder until it has measured the card', async () => {
    renderView()
    expect(probe.props?.width).toBe(800)
    expect(probe.props?.widthMeasured).toBe(false)
    await waitFor(() => expect(probe.props?.widthMeasured).toBe(true))
  })

  it('waits for a new measurement after the skeleton replaced the card (a graph switch)', async () => {
    const arcs = [arcAtLevel('a1', 0)]
    const { rerenderView } = renderView(arcs)
    await waitFor(() => expect(probe.props?.widthMeasured).toBe(true))

    setLoaded(arcs, true)
    rerenderView()
    probe.history = []
    setLoaded(arcs)
    rerenderView()
    // The card is new: its first render does not claim the last card's width as measured.
    expect(probe.history[0]?.widthMeasured).toBe(false)
    await waitFor(() => expect(probe.props?.widthMeasured).toBe(true))
  })

  it('renders and measures the card where the browser has no ResizeObserver', async () => {
    const original = globalThis.ResizeObserver
    // @ts-expect-error -- a browser without it
    delete globalThis.ResizeObserver
    try {
      renderView()
      expect(screen.getByTestId('timeline')).toBeInTheDocument()
      await waitFor(() => expect(probe.props?.widthMeasured).toBe(true))
      const before = probe.history.length
      window.dispatchEvent(new Event('resize'))
      await waitFor(() => expect(probe.history.length).toBeGreaterThan(before))
    } finally {
      globalThis.ResizeObserver = original
    }
  })
})
