import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter } from 'react-router'
import { currentAnnouncements, resetAnnouncements } from '@/components/a11y/announcer'
import { TimelineView } from './TimelineView'
import { useEvents } from '@/hooks/useEvents'
import { useArcs } from '@/hooks/useArcs'
import { useGlobalStore } from '@/stores/globalStore'
import { READS, setBrowserKey } from '@/test/browserKey'
import { NotificationCenter } from '@/components/notifications/NotificationCenter'
import { setTabGraphId } from '@/services/activeGraph'
import type { Event, Arc, FilterState } from '@/types'
import type { TimelineProps } from '@/components/timeline/Timeline'
import { WorldCalendarBoundary } from '@/components/layout/WorldCalendarBoundary'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { VAEL } from '@/test/fixtures/worldCalendars'
import { formatHistoricalEnd, formatHistoricalTimestamp } from '@/utils/historicalTime'
import { clearMutationQueue, enqueueMutation } from '@/offline/mutationQueue'
import { toMetadataPatch } from '@/offline/metadataPatch'
import { apiClient } from '@/services/api'
import { toInstant } from '@althistory/calendar'
import { resetEditsOnTheWayForTests } from '@/offline/onTheWay'
import { styleWith } from '@/test/helpers/styleWith'
import { answerGraphReads, answerEmptyGraphContent } from '@/test/apiStubs'

/**
 * Behavioural coverage for the direct-manipulation handlers TimelineView hands
 * to the timeline. Timeline itself is replaced by a probe so these tests
 * exercise TimelineView's validate/persist/surface-error decisions rather than
 * D3 pointer plumbing (owned elsewhere).
 */
const mocks = vi.hoisted(() => ({
  timelineProps: { current: null as TimelineProps | null },
  updateEvent: vi.fn(),
  updateArc: vi.fn(),
  createEvent: vi.fn(),
  createArc: vi.fn(),
  deleteEvent: vi.fn(),
  deleteArc: vi.fn(),
}))

vi.mock('@/components/timeline/Timeline', () => ({
  Timeline: (props: TimelineProps) => {
    mocks.timelineProps.current = props
    return <div data-testid="timeline" data-timeline-canvas="" tabIndex={-1} />
  },
}))

vi.mock('@/hooks/useEvents')
vi.mock('@/hooks/useArcs')

vi.mock('@/hooks/useAPI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useAPI')>()
  return {
    ...actual,
    useUpdateEvent: () => ({ mutateAsync: mocks.updateEvent, isPending: false }),
    useUpdateArc: () => ({ mutateAsync: mocks.updateArc, isPending: false }),
    useCreateEvent: () => ({ mutateAsync: mocks.createEvent, isPending: false }),
    useCreateArc: () => ({ mutateAsync: mocks.createArc, isPending: false }),
    useDeleteEvent: () => ({ mutateAsync: mocks.deleteEvent, isPending: false }),
    useDeleteArc: () => ({ mutateAsync: mocks.deleteArc, isPending: false }),
    // No server: the inspector's causal links come back empty, not refused.
    useCausalRelationships: () => ({ data: [], isLoading: false, error: null }),
  }
})

type EventsQuery = ReturnType<typeof useEvents>
type ArcsQuery = ReturnType<typeof useArcs>

const eventsResult = (fields: Pick<EventsQuery, 'data' | 'isLoading' | 'error'>): EventsQuery =>
  fields as EventsQuery
const arcsResult = (fields: Pick<ArcsQuery, 'data' | 'isLoading' | 'error'>): ArcsQuery =>
  fields as ArcsQuery

const normanArc: Arc = {
  id: 'a1',
  name: 'Norman Conquest',
  description: 'William takes England',
  start_time: '1066-09-01T00:00:00.000Z',
  end_time: '1067-01-01T00:00:00.000Z',
  level: 0,
  parent_arc_id: null,
  created_at: '2024-01-01T00:00:00.000Z',
  updated_at: '2024-01-01T00:00:00.000Z',
}

const successionArc: Arc = {
  id: 'a2',
  name: 'Succession Crisis',
  description: 'Contest for the throne',
  start_time: '1064-01-01T00:00:00.000Z',
  end_time: '1065-01-01T00:00:00.000Z',
  level: 1,
  parent_arc_id: 'a1',
  created_at: '2024-01-01T00:00:00.000Z',
  updated_at: '2024-01-01T00:00:00.000Z',
}

const events: Event[] = [
  {
    id: 'e1',
    description: 'Battle of Hastings',
    actor: 'William',
    target: 'Harold',
    timestamp: '1066-10-14T09:00:00.000Z',
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
  },
  {
    id: 'e2',
    description: 'Coronation ceremony',
    actor: 'William',
    target: 'Church',
    timestamp: '1066-12-25T12:00:00.000Z',
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
  },
  {
    id: 'e3',
    description: 'Harold sworn oath',
    actor: 'Harold',
    target: 'William',
    timestamp: '1064-01-10T08:00:00.000Z',
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
  },
]

const arcs: Arc[] = [normanArc, successionArc]

const defaultFilters: FilterState = {
  dateRange: null,
  actors: [],
  targets: [],
  eventTypes: [],
  arcLevels: [],
  causalWeightRange: [0, 1],
  confidenceThreshold: 0,
  searchQuery: '',
}

function renderView() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const tree = () => (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <TimelineView />
        <NotificationCenter />
      </BrowserRouter>
    </QueryClientProvider>
  )
  const result = render(tree())
  /** Renders again, as a refetch or a live update would, with what the hooks now return. */
  const rerenderView = () => result.rerender(tree())
  return { ...result, rerenderView }
}

function currentTimelineProps(): TimelineProps {
  const props = mocks.timelineProps.current
  if (!props) throw new Error('Timeline has not rendered')
  return props
}

// The requests the app makes in the background are answered here, not by
// whatever server happens to be running (see src/test/apiStubs.ts).
beforeEach(() => {
  resetEditsOnTheWayForTests()
  answerGraphReads()
  answerEmptyGraphContent()
  // What an undo reads before it writes: what was given, as last written.
  saved.clear()
  const asSaved = <T extends { id: string }>(all: T[] | undefined, id: string): T => {
    const found = all?.find((each) => each.id === id)
    if (!found) throw Object.assign(new Error('not found'), { status: 404 })
    return { ...found, ...saved.get(id) }
  }
  vi.spyOn(apiClient.events, 'getById').mockImplementation(async (id) => asSaved(vi.mocked(useEvents)().data, id))
  vi.spyOn(apiClient.arcs, 'getById').mockImplementation(async (id) => asSaved(vi.mocked(useArcs)().data, id))
})

/** The fields written to each entity, as the server would hold them. */
const saved = new Map<string, object>()
const keep = async ({ id, data }: { id: string; data: object }) => {
  saved.set(id, { ...saved.get(id), ...data })
}

describe('TimelineView direct-manipulation handlers', () => {
  afterEach(() => setTabGraphId(null))

  beforeEach(() => {
    resetAnnouncements()
    vi.clearAllMocks()
    mocks.timelineProps.current = null
    mocks.updateEvent.mockImplementation(keep)
    mocks.updateArc.mockImplementation(keep)
    // useCreateEvent resolves to an offline-aware outcome, not the bare event.
    mocks.createEvent.mockResolvedValue({ delivery: 'sent', value: { id: 'created', description: 'A new battle', actor: 'Someone', target: 'Somewhere', timestamp: '2020-06-01T10:00:00.000Z', created_at: '', updated_at: '' } })
    useGlobalStore.setState({ errors: [], activeFilters: { ...defaultFilters }, selectedEvents: [], selectedArcs: [] })
    vi.mocked(useEvents).mockReturnValue(
      eventsResult({ data: events, isLoading: false, error: null })
    )
    vi.mocked(useArcs).mockReturnValue(
      arcsResult({ data: arcs, isLoading: false, error: null })
    )
  })

  it('persists the new timestamp when an event is dragged within its arc', async () => {
    renderView()

    await act(async () => {
      await currentTimelineProps().onEventDrag?.(
        events[0]!,
        new Date('1066-11-01T00:00:00.000Z')
      )
    })

    expect(mocks.updateEvent).toHaveBeenCalledTimes(1)
    expect(mocks.updateEvent).toHaveBeenCalledWith({
      id: 'e1',
      data: { timestamp: '1066-11-01T00:00:00.000Z' },
    })
    expect(useGlobalStore.getState().errors).toHaveLength(0)
  })

  it('opens the create form on the date picked, no more exact than the zoom could show (#179)', async () => {
    renderView()
    act(() => currentTimelineProps().onEventCreate?.(new Date('1066-01-01T00:00:00.000Z'), 'year'))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByLabelText(/^(Timestamp|Date)/)).toHaveValue('1066')
  })

  it('sends a drag, a resize and an undo to the graph they were made in (#156)', async () => {
    setTabGraphId('g1')
    renderView()
    await act(async () => {
      await currentTimelineProps().onEventDrag?.(events[0]!, new Date('1066-11-01T00:00:00.000Z'))
    })
    expect(mocks.updateEvent).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'e1', graphId: 'g1' }))
    await act(async () => {
      await currentTimelineProps().onArcResize?.(normanArc, { start: new Date(normanArc.start_time), end: new Date('1067-02-01T00:00:00.000Z') })
    })
    expect(mocks.updateArc).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a1', graphId: 'g1' }))
    await userEvent.setup().keyboard('{Control>}z{/Control}')
    await waitFor(() => expect(mocks.updateArc).toHaveBeenCalledTimes(2))
    expect(mocks.updateArc).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a1', graphId: 'g1' }))
  })

  it('drops a month or year precision when an event is dragged to an exact instant, keeping its other metadata', async () => {
    renderView()
    const monthEvent = { ...events[0]!, metadata: { datePrecision: 'month', arcId: 'a1', evidence: 'chronicle' } }
    await act(async () => {
      await currentTimelineProps().onEventDrag?.(monthEvent, new Date('1066-11-01T06:12:00.000Z'))
    })
    expect(mocks.updateEvent).toHaveBeenCalledWith({
      id: 'e1',
      data: { timestamp: '1066-11-01T06:12:00.000Z', metadata: { arcId: 'a1', evidence: 'chronicle' } },
      metadataPatch: { datePrecision: undefined, dateCalendar: undefined },
    })
  })

  it('rejects an out-of-bounds drag with a visible validation error instead of writing', async () => {
    renderView()

    await act(async () => {
      await currentTimelineProps().onEventDrag?.(
        events[0]!,
        new Date('1068-06-01T00:00:00.000Z')
      )
    })

    expect(mocks.updateEvent).not.toHaveBeenCalled()
    expect(
      await screen.findByText(/outside its containing arc "Norman Conquest"/)
    ).toBeInTheDocument()
    expect(useGlobalStore.getState().errors[0]?.type).toBe('validation')
  })

  it('surfaces a failed retime request to the user', async () => {
    mocks.updateEvent.mockRejectedValueOnce(new Error('server exploded'))
    renderView()

    await act(async () => {
      await currentTimelineProps().onEventDrag?.(
        events[0]!,
        new Date('1066-11-01T00:00:00.000Z')
      )
    })

    expect(await screen.findByText(/Failed to move "Battle of Hastings": server exploded/)).toBeInTheDocument()
    expect(useGlobalStore.getState().errors[0]?.type).toBe('network')
  })

  it('persists new bounds when an arc is resized around its contained events', async () => {
    renderView()

    await act(async () => {
      await currentTimelineProps().onArcResize?.(normanArc, {
        start: new Date('1066-09-01T00:00:00.000Z'),
        end: new Date('1067-06-01T00:00:00.000Z'),
      })
    })

    expect(mocks.updateArc).toHaveBeenCalledTimes(1)
    expect(mocks.updateArc).toHaveBeenCalledWith({
      id: 'a1',
      data: {
        start_time: '1066-09-01T00:00:00.000Z',
        end_time: '1067-06-01T00:00:00.000Z',
      },
    })
  })

  it('rejects an arc resize that would drop a contained event', async () => {
    renderView()

    await act(async () => {
      await currentTimelineProps().onArcResize?.(normanArc, {
        start: new Date('1066-12-26T00:00:00.000Z'),
        end: new Date('1067-01-01T00:00:00.000Z'),
      })
    })

    expect(mocks.updateArc).not.toHaveBeenCalled()
    expect(
      await screen.findByText(/Cannot shrink "Norman Conquest": 2 contained events/)
    ).toBeInTheDocument()
    expect(useGlobalStore.getState().errors[0]?.type).toBe('validation')
  })

  // #67: the inspector and its Edit button used the arc as it was when clicked,
  // and the panel sent the whole form, so saving wrote the old name and bounds
  // back over a rename or resize made since.
  it('shows and edits the selected arc as it is now, and saves only what was changed', async () => {
    const user = userEvent.setup()
    const view = renderView()
    act(() => currentTimelineProps().onArcSelect?.(normanArc))

    // A rename and a resize made meanwhile (a drag, another writer) arrive.
    const renamed: Arc = { ...normanArc, name: 'The Conquest', end_time: '1067-06-01T00:00:00.000Z' }
    vi.mocked(useArcs).mockReturnValue(arcsResult({ data: [renamed, successionArc], isLoading: false, error: null }))
    view.rerenderView()

    const inspector = screen.getByRole('region', { name: 'Selection inspector' })
    expect(within(inspector).getByText('The Conquest')).toBeInTheDocument()
    expect(within(inspector).getByText(formatHistoricalEnd(renamed.end_time))).toBeInTheDocument()

    await user.click(within(inspector).getByRole('button', { name: 'Edit' }))
    const panel = screen.getByRole('dialog', { name: 'Arc Details' })
    expect(within(panel).getByLabelText(/^Name/)).toHaveValue('The Conquest')
    const description = within(panel).getByLabelText(/^Description/)
    await user.clear(description)
    await user.type(description, 'William takes the crown')
    await user.click(within(panel).getByRole('button', { name: 'Save Changes' }))

    await waitFor(() => expect(mocks.updateArc).toHaveBeenCalledTimes(1))
    expect(mocks.updateArc).toHaveBeenCalledWith({ id: 'a1', data: { description: 'William takes the crown' } })
  })

  it('says in the open panel that the only arc was deleted elsewhere', async () => {
    const read = (data: Arc[]) => ({ ...arcsResult({ data, isLoading: false, error: null }), isSuccess: true }) as ArcsQuery
    vi.mocked(useArcs).mockReturnValue(read([normanArc]))
    const view = renderView()
    act(() => currentTimelineProps().onArcSelect?.(normanArc))
    await userEvent.setup().click(within(screen.getByRole('region', { name: 'Selection inspector' })).getByRole('button', { name: 'Edit' }))
    vi.mocked(useArcs).mockReturnValue(read([]))
    view.rerenderView()
    expect(within(screen.getByRole('dialog', { name: 'Arc Details' })).getByTestId('changed-elsewhere-notice')).toHaveTextContent(/deleted/)
  })

  it('puts focus on the timeline after an arc is deleted, not on the page body (review)', async () => {
    const user = userEvent.setup()
    mocks.deleteArc.mockResolvedValue(undefined)
    renderView()
    act(() => currentTimelineProps().onArcSelect?.(normanArc))
    const inspector = screen.getByRole('region', { name: 'Selection inspector' })
    await user.click(within(inspector).getByRole('button', { name: 'Edit' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Arc Details' })).getByRole('button', { name: 'Delete Arc' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Delete arc' })).getByRole('button', { name: 'Delete arc' }))

    await waitFor(() => expect(mocks.deleteArc).toHaveBeenCalledWith({ id: 'a1' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Arc Details' })).not.toBeInTheDocument())
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('timeline')))
  })

  // #96: the panel judged containment by `metadata.arcId` and skipped the
  // hierarchy, so it accepted resizes a drag refuses.
  describe('the arc panel judges a new range as a drag does', () => {
    async function editEnd(arc: Arc, end: string) {
      const user = userEvent.setup()
      act(() => currentTimelineProps().onArcSelect?.(arc))
      const inspector = screen.getByRole('region', { name: 'Selection inspector' })
      await user.click(within(inspector).getByRole('button', { name: 'Edit' }))
      const panel = screen.getByRole('dialog', { name: 'Arc Details' })
      const endField = within(panel).getByLabelText(/^End/)
      await user.clear(endField)
      await user.type(endField, end)
      await user.click(within(panel).getByRole('button', { name: 'Save Changes' }))
      return panel
    }

    it('lists the events inside the arc by date, and refuses a range that drops one', async () => {
      renderView()
      // e1 and e2 carry no arcId: they are inside the Norman Conquest by date.
      const panel = await editEnd(normanArc, '1066-11-01T00:00')

      expect(within(panel).getByText('Contained Events (2)')).toBeInTheDocument()
      expect(
        await within(panel).findByText(/This range cannot be saved: 1 contained event would fall outside the new range: "[^"]+"/)
      ).toBeInTheDocument()
      expect(mocks.updateArc).not.toHaveBeenCalled()
    })

    it("refuses a range that would leave a child arc outside it", async () => {
      const child: Arc = {
        ...successionArc,
        id: 'a3',
        name: 'Contained Child',
        start_time: '1066-10-01T00:00:00.000Z',
        end_time: '1066-11-01T00:00:00.000Z',
      }
      vi.mocked(useEvents).mockReturnValue(eventsResult({ data: [], isLoading: false, error: null }))
      vi.mocked(useArcs).mockReturnValue(arcsResult({ data: [normanArc, child], isLoading: false, error: null }))
      renderView()
      const panel = await editEnd(normanArc, '1066-10-15T00:00')

      expect(
        await within(panel).findByText(/it would no longer contain child arc "Contained Child"/)
      ).toBeInTheDocument()
      expect(mocks.updateArc).not.toHaveBeenCalled()
    })

    it('judges a new end against the start edited offline, which the panel shows', async () => {
      const lone: Arc = { ...normanArc, id: 'a9', start_time: '1200-01-01T00:00:00.000Z', end_time: '1201-01-01T00:00:00.000Z' }
      vi.mocked(useArcs).mockReturnValue(arcsResult({ data: [lone], isLoading: false, error: null }))
      setTabGraphId('g1')
      enqueueMutation({
        method: 'PUT', url: '/arcs/a9', entityKey: 'arc:a9', graphId: 'g1',
        body: { start_time: '1180-01-01T00:00:00.000Z', end_time: '1190-01-01T00:00:00.000Z' },
      })
      try {
        renderView()
        // Before the start the server still has, 1200.
        await editEnd(lone, '1185-01-01T00:00')
        await waitFor(() =>
          expect(mocks.updateArc).toHaveBeenCalledWith({ id: 'a9', graphId: 'g1', data: { end_time: '1185-01-01T00:00:00.000Z' } })
        )
      } finally {
        clearMutationQueue()
      }
    })

    // Review of #67: the panel judged against the arc as it was when opened.
    describe('when the arc grew while the panel was open', () => {
      const grown: Arc = { ...normanArc, end_time: '1068-01-01T00:00:00.000Z' }
      const late: Event = { ...events[1]!, id: 'e9', timestamp: '1067-06-01T00:00:00.000Z' }

      async function openThenGrow() {
        const user = userEvent.setup()
        const view = renderView()
        act(() => currentTimelineProps().onArcSelect?.(normanArc))
        await user.click(within(screen.getByRole('region', { name: 'Selection inspector' })).getByRole('button', { name: 'Edit' }))
        // Another writer extends the arc and adds an event in the new part.
        vi.mocked(useArcs).mockReturnValue(arcsResult({ data: [grown, successionArc], isLoading: false, error: null }))
        vi.mocked(useEvents).mockReturnValue(eventsResult({ data: [...events, late], isLoading: false, error: null }))
        view.rerenderView()
        return { user, panel: screen.getByRole('dialog', { name: 'Arc Details' }) }
      }

      it('saves a rename', async () => {
        const { user, panel } = await openThenGrow()
        const name = within(panel).getByLabelText(/^Name/)
        await user.clear(name)
        await user.type(name, 'Renamed')
        await user.click(within(panel).getByRole('button', { name: 'Save Changes' }))

        await waitFor(() => expect(mocks.updateArc).toHaveBeenCalledWith({ id: 'a1', data: { name: 'Renamed' } }))
      })

      it('judges a changed start against the end the arc has now', async () => {
        const { user, panel } = await openThenGrow()
        const start = within(panel).getByLabelText(/^Start/)
        await user.clear(start)
        await user.type(start, '1066-08-01T00:00')
        await user.click(within(panel).getByRole('button', { name: 'Save Changes' }))

        await waitFor(() =>
          expect(mocks.updateArc).toHaveBeenCalledWith({ id: 'a1', data: { start_time: '1066-08-01T00:00:00.000Z' } })
        )
      })
    })

    it('saves a range that keeps everything inside', async () => {
      renderView()
      await editEnd(normanArc, '1067-03-01T00:00')

      await waitFor(() => expect(mocks.updateArc).toHaveBeenCalledTimes(1))
      const sent = mocks.updateArc.mock.calls[0]?.[0] as { id: string; data: Record<string, string> }
      expect(sent.id).toBe('a1')
      expect(Object.keys(sent.data)).toEqual(['end_time'])
    })
  })

  // Expansion state lives in Timeline (it decides which descendants enter the
  // rendered hierarchy), not in this view. The rendered behaviour -- toggling
  // an arc's disclosure adds/removes its descendants in the DOM -- is covered
  // against the real component in TimelineInteractionA.test.tsx. What this view
  // owns is the resize constraint: the hierarchy must survive the new bounds.
  const containedChild: Arc = {
    id: 'a3',
    name: 'Contained Child',
    description: 'Sits inside the Norman Conquest window',
    start_time: '1066-10-01T00:00:00.000Z',
    end_time: '1066-11-01T00:00:00.000Z',
    level: 1,
    parent_arc_id: 'a1',
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
  }

  it('rejects a shrink that would leave a child arc outside its parent, naming the child', async () => {
    vi.mocked(useArcs).mockReturnValue(
      arcsResult({ data: [normanArc, containedChild], isLoading: false, error: null })
    )
    renderView()

    await act(async () => {
      await currentTimelineProps().onArcResize?.(normanArc, {
        start: new Date('1066-10-05T00:00:00.000Z'),
        end: new Date('1067-01-01T00:00:00.000Z'),
      })
    })

    expect(mocks.updateArc).not.toHaveBeenCalled()
    expect(
      await screen.findByText(
        /Cannot resize "Norman Conquest": it would no longer contain child arc "Contained Child"/
      )
    ).toBeInTheDocument()
    expect(useGlobalStore.getState().errors[0]?.type).toBe('validation')
  })

  it('rejects a child resize that would extend outside its parent, naming the parent', async () => {
    vi.mocked(useArcs).mockReturnValue(
      arcsResult({ data: [normanArc, containedChild], isLoading: false, error: null })
    )
    renderView()

    await act(async () => {
      await currentTimelineProps().onArcResize?.(containedChild, {
        start: new Date('1066-08-01T00:00:00.000Z'),
        end: new Date('1066-11-01T00:00:00.000Z'),
      })
    })

    expect(mocks.updateArc).not.toHaveBeenCalled()
    expect(
      await screen.findByText(
        /Cannot resize "Contained Child": it would extend outside its parent arc "Norman Conquest"/
      )
    ).toBeInTheDocument()
    expect(useGlobalStore.getState().errors[0]?.type).toBe('validation')
  })

  it('opens the create flow prefilled with the double-clicked timestamp and creates on save', async () => {
    const user = userEvent.setup()
    renderView()

    await act(async () => {
      currentTimelineProps().onEventCreate?.(new Date('2020-06-01T10:00:00.000Z'))
    })

    expect(screen.getByRole('heading', { name: /create event/i })).toBeInTheDocument()
    const timestampInput = screen.getByLabelText(/^date/i) as HTMLInputElement
    expect(timestampInput.value).not.toBe('')

    await user.type(screen.getByLabelText(/description/i), 'A new battle')
    await user.type(screen.getByLabelText(/^actor/i), 'Someone')
    await user.type(screen.getByLabelText(/^target/i), 'Somewhere')
    await user.click(screen.getByRole('button', { name: 'Create Event' }))

    await waitFor(() => {
      expect(mocks.createEvent).toHaveBeenCalledWith(
        expect.objectContaining({ timestamp: '2020-06-01T10:00:00.000Z' })
      )
    })
  })

  it('opens the arc form on a span dragged out with Shift, and creates the arc under the parent chosen', async () => {
    const user = userEvent.setup()
    const created = {
      id: 'a-new', name: 'Hastings campaign', description: 'The march south',
      start_time: '1066-10-01T00:00:00.000Z', end_time: '1066-11-01T00:00:00.000Z',
      level: 1, parent_arc_id: 'a1', created_at: '', updated_at: '',
    }
    mocks.createArc.mockResolvedValue({ delivery: 'sent', value: created })
    renderView()

    await act(async () => {
      currentTimelineProps().onArcCreate?.({
        start: new Date('1066-10-01T00:00:00.000Z'),
        end: new Date('1066-11-01T00:00:00.000Z'),
      })
    })

    expect(screen.getByRole('heading', { name: /create arc/i })).toBeInTheDocument()
    expect(screen.getByLabelText(/^Start/i)).toHaveValue('1066-10-01T00:00')
    expect(screen.getByLabelText(/^End/i)).toHaveValue('1066-11-01T00:00')
    // Only the arc whose span holds the dragged span is offered.
    const picker = screen.getByLabelText('Parent arc') as HTMLSelectElement
    expect(Array.from(picker.options).map((o) => o.value)).toEqual(['', 'a1'])

    await user.type(screen.getByLabelText(/^name/i), 'Hastings campaign')
    await user.type(screen.getByLabelText(/^description/i), 'The march south')
    await user.selectOptions(picker, 'a1')
    await user.click(screen.getByRole('button', { name: 'Create Arc' }))

    await waitFor(() =>
      expect(mocks.createArc).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Hastings campaign',
          start_time: '1066-10-01T00:00:00.000Z',
          end_time: '1066-11-01T00:00:00.000Z',
          parent_arc_id: 'a1',
          level: 1,
        })
      )
    )
    await waitFor(() => expect(screen.queryByRole('heading', { name: /create arc/i })).not.toBeInTheDocument())
    // The new arc is selected, so the canvas opens its parent to show it.
    expect(useGlobalStore.getState().selectedArcs).toEqual(['a-new'])
    expect(currentTimelineProps().selectedArcId).toBe('a-new')
    expect(screen.getByRole('heading', { name: 'Selected arc' })).toBeInTheDocument()
  })

  it('keeps an open form when a refetch fails, and shows the failure once it closes (#156)', async () => {
    const user = userEvent.setup()
    const { rerenderView } = renderView()
    await act(async () => {
      currentTimelineProps().onEventCreate?.(new Date('2020-06-01T10:00:00.000Z'))
    })
    await user.type(screen.getByLabelText(/description/i), 'A new battle')
    vi.mocked(useEvents).mockReturnValue({
      ...eventsResult({ data: events, isLoading: false, error: Object.assign(new Error('Graph not found'), { status: 404 }) }),
      isError: true,
      refetch: vi.fn(),
    } as unknown as EventsQuery)
    vi.mocked(useArcs).mockReturnValue({ ...arcsResult({ data: arcs, isLoading: false, error: null }), refetch: vi.fn() } as unknown as ArcsQuery)
    rerenderView()
    expect(screen.getByLabelText(/description/i)).toHaveValue('A new battle')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Discard' }))
    expect(await screen.findByText(/this graph’s events/)).toBeInTheDocument()
  })

  it('surfaces a failed create request to the user', async () => {
    const user = userEvent.setup()
    mocks.createEvent.mockRejectedValueOnce(new Error('create failed'))
    renderView()

    await act(async () => {
      currentTimelineProps().onEventCreate?.(new Date('2020-06-01T10:00:00.000Z'))
    })

    await user.type(screen.getByLabelText(/description/i), 'A new battle')
    await user.type(screen.getByLabelText(/^actor/i), 'Someone')
    await user.type(screen.getByLabelText(/^target/i), 'Somewhere')
    await user.click(screen.getByRole('button', { name: 'Create Event' }))

    // Once, in the form: no notice beside it, nor in the stack behind it.
    expect(await screen.findByText('The event could not be saved: create failed. Your changes are still here.')).toBeInTheDocument()
    expect(screen.queryByTestId('dialog-notices')).not.toBeInTheDocument()
    expect(useGlobalStore.getState().errors).toEqual([])
  })

  it('holds back linking and undoing from a key that may only read, with the reason', async () => {
    const user = userEvent.setup()
    renderView()
    await act(async () => {
      await currentTimelineProps().onEventDrag?.(events[0]!, new Date('1066-11-01T00:00:00.000Z'))
    })
    mocks.updateEvent.mockClear()
    act(() => setBrowserKey(READS))
    try {
      act(() => currentTimelineProps().onEventSelect?.(events[0]!))
      for (const name of ['Add cause', 'Add effect']) {
        const button = screen.getByRole('button', { name })
        expect(button).toHaveAttribute('aria-disabled', 'true')
        await user.click(button)
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      }
      expect(useGlobalStore.getState().errors.map((e) => e.message)).toEqual([expect.stringContaining('write:relationships')])
      const undo = screen.getByRole('button', { name: /^Undo/ })
      expect(undo).toHaveAttribute('aria-disabled', 'true')
      await user.click(undo)
      await user.keyboard('{Control>}z{/Control}')
      expect(mocks.updateEvent).not.toHaveBeenCalled()
      act(() => currentTimelineProps().onEventContextMenu?.(events[0]!, { x: 1, y: 1 }))
      for (const name of [/^Add cause/, /^Add effect/]) expect(screen.getByRole('menuitem', { name })).toBeDisabled()
    } finally {
      act(() => setBrowserKey(null))
    }
    await user.keyboard('{Escape}{Control>}z{/Control}')
    await waitFor(() => expect(mocks.updateEvent).toHaveBeenCalledTimes(1))
  })

  // On a phone the inspector is a sheet over the page, which covered the line and its Undo.
  it.each([true, false])('keeps the status line and Undo in sight while something is selected (phone: %s)', async (phone) => {
    const user = userEvent.setup()
    const real = window.matchMedia
    window.matchMedia = ((query: string) => ({ matches: phone && query.includes('max-width: 1023'), media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
    try {
      renderView()
      act(() => currentTimelineProps().onEventSelect?.(events[0]!))
      await act(async () => {
        await currentTimelineProps().onEventDrag?.(events[0]!, new Date('1066-11-01T00:00:00.000Z'))
      })
      const sheet = screen.getByRole('complementary', { name: 'Selection' })
      const line = screen.getByText(/^Moved "Battle of Hastings" to/)
      expect(sheet.contains(line)).toBe(phone)
      await user.click(screen.getByRole('button', { name: /^Undo/ }))
      expect(await screen.findByText(/^Undone: moved/)).toBeInTheDocument()
    } finally {
      window.matchMedia = real
    }
  })

  describe('undo and redo', () => {
    const ctrlZ = () =>
      act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))
      })

    // #179: Ctrl+Z reverted whatever was recorded last, over a change made since.
    it('stands aside when the event was moved elsewhere since, and says so', async () => {
      renderView()
      await act(async () => {
        await currentTimelineProps().onEventDrag?.(events[0]!, new Date('1066-11-01T00:00:00.000Z'))
      })
      vi.mocked(apiClient.events.getById).mockResolvedValue({ ...events[0]!, timestamp: '1066-11-05T00:00:00.000Z' })
      mocks.updateEvent.mockClear()
      await ctrlZ()
      expect(await screen.findByText('Nothing was undone: "Battle of Hastings" has been changed elsewhere since.')).toBeInTheDocument()
      expect(currentAnnouncements().slice(-1)[0]?.text).toBe('Nothing was undone: "Battle of Hastings" has been changed elsewhere since.')
      expect(mocks.updateEvent).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: /^Undo/ })).toBeDisabled()
    })

    // The copy held here was taken for the server's when that could not be read,
    // and the undo wrote over whatever someone else had put there.
    it.each([
      ['an event', 500],
      ['an event', 408],
      ['an event', 429],
      ['an arc', 500],
      ['an arc', 429],
    ])('leaves %s as it is, and keeps the change, when it cannot be read (%i)', async (kind, status) => {
      renderView()
      await act(async () => {
        if (kind === 'an event') await currentTimelineProps().onEventDrag?.(events[0]!, new Date('1066-11-01T00:00:00.000Z'))
        else await currentTimelineProps().onArcResize?.(normanArc, { start: new Date(normanArc.start_time), end: new Date('1067-02-01T00:00:00.000Z') })
      })
      const [get, write] = kind === 'an event' ? [apiClient.events.getById, mocks.updateEvent] : [apiClient.arcs.getById, mocks.updateArc]
      vi.mocked(get as typeof apiClient.events.getById).mockRejectedValueOnce(Object.assign(new Error('no'), { status }))
      write.mockClear()
      await ctrlZ()
      expect(await screen.findByText(new RegExp(`could not be undone: the ${kind.split(' ')[1]} could not be read`))).toBeInTheDocument()
      expect(write).not.toHaveBeenCalled()
      await ctrlZ()
      expect(await screen.findByText(/^Undone: (moved|resized)/)).toBeInTheDocument()
      expect(write).toHaveBeenCalledTimes(1)
      // What was said of the attempt before goes with the one that worked.
      expect(useGlobalStore.getState().errors).toEqual([])
    })

    // #179: an edit in the form was not recorded, so Ctrl+Z reverted the move before it.
    it('takes back an edit made in the form, not the move before it', async () => {
      const user = userEvent.setup()
      const update = vi.spyOn(apiClient.events, 'update').mockResolvedValue(events[0]!)
      renderView()
      await act(async () => {
        await currentTimelineProps().onEventDrag?.(events[1]!, new Date('1066-12-20T00:00:00.000Z'))
      })
      act(() => currentTimelineProps().onEventContextMenu?.(events[0]!, { x: 1, y: 1 }))
      await user.click(screen.getByRole('menuitem', { name: 'Edit' }))
      const actor = await screen.findByLabelText(/^Actor/)
      await user.clear(actor)
      await user.type(actor, 'Duke William')
      await user.click(screen.getByRole('button', { name: /^Save/ }))
      expect(await screen.findByText('Edited "Battle of Hastings"')).toBeInTheDocument()

      vi.mocked(apiClient.events.getById).mockResolvedValue({ ...events[0]!, actor: 'Duke William' })
      mocks.updateEvent.mockClear()
      await ctrlZ()
      await waitFor(() => expect(update).toHaveBeenCalledWith('e1', { actor: 'William' }))
      expect(mocks.updateEvent).not.toHaveBeenCalled()
      expect(await screen.findByText('Undone: edited "Battle of Hastings"')).toBeInTheDocument()
    })

    it('says a move made offline is queued', async () => {
      const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      const queue = async () => ({ delivery: 'queued', mutation: enqueueMutation({ method: 'PUT', url: '/events/e1', entityKey: 'event:e1', graphId: null }) })
      mocks.updateEvent.mockImplementationOnce(queue).mockImplementationOnce(queue)
      renderView()
      await act(async () => {
        await currentTimelineProps().onEventDrag?.(events[0]!, new Date('1066-11-01T00:00:00.000Z'))
      })
      expect(screen.getByText(/^Queued: moved "Battle of Hastings" to .* It is sent when you are back online$/)).toBeInTheDocument()
      // Back online, and none of it sent: the server is not asked, which has the old date.
      online.mockRestore()
      vi.mocked(apiClient.events.getById).mockClear()
      await ctrlZ()
      expect(await screen.findByText(/^Undone: moved "Battle of Hastings".*Queued: it is not sent yet$/)).toBeInTheDocument()
      expect(apiClient.events.getById).not.toHaveBeenCalled()
      clearMutationQueue()
    })

    describe('what waits in the queue is drawn, and edited from there', () => {
      const drawn = (id: string) => currentTimelineProps().events.find((e) => e.id === id)!
      const drawnArc = (id: string) => currentTimelineProps().arcs.find((a) => a.id === id)!
      const move = (id: string, to: string) => act(async () => void (await currentTimelineProps().onEventDrag?.(drawn(id), new Date(to))))
      const [first, second, third] = ['1066-10-14T09:00:00.000Z', '1066-11-01T00:00:00.000Z', '1066-11-05T00:00:00.000Z']
      const queued = (kind: 'event' | 'arc') => async ({ id, data, metadataPatch }: { id: string; data: Record<string, unknown>; metadataPatch?: Record<string, unknown> }) => {
        // With a patch, the metadata itself is not sent (useUpdateEvent).
        const body = { ...data }
        delete body.metadata
        return {
          delivery: 'queued',
          mutation: enqueueMutation({
            method: 'PUT', url: `/${kind}s/${id}`, entityKey: `${kind}:${id}`, graphId: null, body,
            ...(metadataPatch ? { metadataPatch: toMetadataPatch(metadataPatch) } : {}),
          }),
        }
      }
      beforeEach(() => {
        clearMutationQueue()
        mocks.updateEvent.mockImplementation(queued('event'))
        mocks.updateArc.mockImplementation(queued('arc'))
      })
      afterEach(() => clearMutationQueue())

      it('takes two queued moves back one at a time, each to where it began', async () => {
        renderView()
        await move('e1', second)
        expect(drawn('e1').timestamp).toBe(second)
        await move('e1', third)
        expect(drawn('e1').timestamp).toBe(third)
        await ctrlZ()
        await waitFor(() => expect(drawn('e1').timestamp).toBe(second))
        await ctrlZ()
        await waitFor(() => expect(drawn('e1').timestamp).toBe(first))
        // And a move after an undo that waits starts where the undo put it.
        await move('e1', third)
        await ctrlZ()
        await waitFor(() => expect(drawn('e1').timestamp).toBe(first))
      })

      it('resizes an arc from where a queued move put it, not over that move', async () => {
        renderView()
        const moved = { start: new Date('1066-08-01T00:00:00.000Z'), end: new Date('1067-02-01T00:00:00.000Z') }
        await act(async () => void (await currentTimelineProps().onArcResize?.(drawnArc('a1'), moved)))
        expect(drawnArc('a1')).toMatchObject({ start_time: moved.start.toISOString(), end_time: moved.end.toISOString() })
        // The canvas gives both ends, the one not dragged as it is drawn.
        const end = new Date('1067-03-01T00:00:00.000Z')
        await act(async () => void (await currentTimelineProps().onArcResize?.(drawnArc('a1'), { start: new Date(drawnArc('a1').start_time), end })))
        expect(mocks.updateArc).toHaveBeenLastCalledWith({ id: 'a1', data: { start_time: moved.start.toISOString(), end_time: end.toISOString() } })
        await ctrlZ()
        await waitFor(() => expect(drawnArc('a1').end_time).toBe(moved.end.toISOString()))
        expect(drawnArc('a1').start_time).toBe(moved.start.toISOString())
      })

      it('puts the mark back when the queued move is refused or discarded, and keeps the order by date', async () => {
        renderView()
        expect(currentTimelineProps().events.map(({ id }) => id)).toEqual(['e1', 'e2', 'e3'])
        await move('e1', '1066-12-28T00:00:00.000Z')
        expect(currentTimelineProps().events.map(({ id }) => id)).toEqual(['e3', 'e2', 'e1'])
        act(() => clearMutationQueue())
        expect(drawn('e1').timestamp).toBe(first)
      })

      it('opens the form on the queued move, and says there when it was not saved', async () => {
        renderView()
        await move('e1', second)
        act(() => currentTimelineProps().onEventSelect?.(drawn('e1')))
        await userEvent.setup().click(within(screen.getByRole('region', { name: 'Selection inspector' })).getByRole('button', { name: 'Edit' }))
        const form = within(screen.getByRole('dialog'))
        expect(form.getByTestId('queued-edit-notice')).toHaveTextContent(/not sent yet/)
        act(() => clearMutationQueue())
        expect(form.getByTestId('queued-edit-notice')).toHaveTextContent(/were not saved/)
      })
    })

    describe('moves made faster than they are saved', () => {
      const drawn = (id: string) => currentTimelineProps().events.find((e) => e.id === id)!
      const drawnArc = (id: string) => currentTimelineProps().arcs.find((a) => a.id === id)!
      const day = (n: number) => `1066-11-${String(n).padStart(2, '0')}T00:00:00.000Z`
      /** A press as the canvas makes it: from where the mark is drawn, without waiting for the last. */
      const press = (days: number) =>
        act(async () => {
          const event = drawn('e1')
          void currentTimelineProps().onEventDrag?.(event, new Date(toInstant(event.timestamp).getTime() + days * 86_400_000))
        })
      // The writes are answered when the test says so, however long the presses take on a busy machine.
      let answer: () => void = () => {}
      let answers: Promise<void> = Promise.resolve()
      const answered = () => act(async () => answer())
      const held = async (update: { id: string; data: object }) => {
        await answers
        return keep(update)
      }
      const refused = (message: string) => async () => {
        await answers
        throw new Error(message)
      }
      const written = () => mocks.updateEvent.mock.calls.map(([{ data }]) => (data as { timestamp: string }).timestamp)
      const start = { ...events[0]!, timestamp: day(1) }
      beforeEach(() => {
        vi.mocked(useEvents).mockReturnValue(eventsResult({ data: [start, ...events.slice(1)], isLoading: false, error: null }))
        // The answer is not in what was read until it is read again.
        answers = new Promise((resolve) => (answer = resolve))
        mocks.updateEvent.mockImplementation(held)
      })

      it('starts each where the last put the mark, and undoes them as one', async () => {
        renderView()
        for (let i = 0; i < 3; i++) await press(1)
        expect(drawn('e1').timestamp).toBe(day(4))
        expect(written()).toEqual([day(2)])
        await answered()
        expect(await screen.findByText(/^Moved "Battle of Hastings" to .*4/)).toBeInTheDocument()
        expect(written()).toEqual([day(2), day(4)])
        mocks.updateEvent.mockClear()
        await ctrlZ()
        await waitFor(() => expect(written()).toEqual([day(1)]))
        await waitFor(() => expect(screen.getByRole('button', { name: /^Undo/ })).toBeDisabled())
        expect(useGlobalStore.getState().errors).toEqual([])
      })

      it('takes an undo pressed before the save for one of these moves', async () => {
        renderView()
        mocks.updateEvent.mockImplementationOnce(keep)
        await act(async () => void (await currentTimelineProps().onEventDrag?.(events[1]!, new Date('1066-12-20T00:00:00.000Z'))))
        mocks.updateEvent.mockClear()
        await press(1)
        await press(1)
        await ctrlZ()
        await answered()
        await waitFor(() => expect(written()).toEqual([day(2), day(3), day(1)]))
        expect(await screen.findByText(/^Undone: moved "Battle of Hastings"/)).toBeInTheDocument()
        // The move before it is still there to undo.
        expect(screen.getByRole('button', { name: /^Undo/ })).toBeEnabled()
      })

      it('does not take back the change before when the moves were not saved', async () => {
        renderView()
        mocks.updateEvent.mockImplementationOnce(keep)
        await act(async () => void (await currentTimelineProps().onEventDrag?.(events[1]!, new Date('1066-12-20T00:00:00.000Z'))))
        mocks.updateEvent.mockClear()
        mocks.updateEvent.mockImplementation(refused('server exploded'))
        await press(1)
        await ctrlZ()
        await answered()
        expect(await screen.findByText(/Failed to move "Battle of Hastings": server exploded/)).toBeInTheDocument()
        await waitFor(() => expect(drawn('e1').timestamp).toBe(day(1)))
        expect(mocks.updateEvent).toHaveBeenCalledTimes(1)
      })

      it('leaves nothing to undo when the mark is back where it was', async () => {
        renderView()
        await press(1)
        await press(-1)
        expect(drawn('e1').timestamp).toBe(day(1))
        await answered()
        await waitFor(() => expect(written()).toEqual([day(2), day(1)]))
        await waitFor(() => expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument())
      })

      it('drops a year precision with the first move and brings it back with the undo', async () => {
        const dated = { ...start, metadata: { datePrecision: 'year', arcId: 'a1' } }
        vi.mocked(useEvents).mockReturnValue(eventsResult({ data: [dated, ...events.slice(1)], isLoading: false, error: null }))
        // The first write fails: the one after it must still say that only a year is no longer known.
        mocks.updateEvent.mockImplementationOnce(refused('no'))
        renderView()
        await press(1)
        await press(1)
        expect(drawn('e1').metadata).toEqual({ arcId: 'a1' })
        await answered()
        await waitFor(() => expect(mocks.updateEvent).toHaveBeenCalledTimes(2))
        expect(mocks.updateEvent.mock.calls[1]![0]).toMatchObject({ data: { timestamp: day(3) }, metadataPatch: { datePrecision: undefined } })
        await screen.findByText(/^Moved/)
        await ctrlZ()
        await waitFor(() => expect(mocks.updateEvent).toHaveBeenCalledTimes(3))
        expect(mocks.updateEvent.mock.calls[2]![0]).toMatchObject({ data: { timestamp: day(1) }, metadataPatch: { datePrecision: 'year' } })
        expect(useGlobalStore.getState().errors).toEqual([])
      })

      it('says once that a key held against the edge of the arc moves it no further, and saves where it stopped', async () => {
        vi.mocked(useEvents).mockReturnValue(eventsResult({ data: [{ ...start, timestamp: '1066-12-30T00:00:00.000Z' }], isLoading: false, error: null }))
        renderView()
        for (let i = 0; i < 8; i++) await press(1)
        expect(drawn('e1').timestamp).toBe('1067-01-01T00:00:00.000Z')
        await answered()
        await waitFor(() => expect(written()).toEqual(['1066-12-31T00:00:00.000Z', '1067-01-01T00:00:00.000Z']))
        expect(useGlobalStore.getState().errors).toHaveLength(1)
      })

      it('does the same for an arc', async () => {
        mocks.updateArc.mockImplementation(held)
        renderView()
        const grow = (days: number) =>
          act(async () => {
            const arc = drawnArc('a1')
            void currentTimelineProps().onArcResize?.(arc, { start: toInstant(arc.start_time), end: new Date(toInstant(arc.end_time).getTime() + days * 86_400_000) })
          })
        for (let i = 0; i < 3; i++) await grow(1)
        expect(drawnArc('a1').end_time).toBe('1067-01-04T00:00:00.000Z')
        await answered()
        await waitFor(() => expect(mocks.updateArc).toHaveBeenCalledTimes(2))
        await screen.findByText(/^Resized/)
        await ctrlZ()
        await waitFor(() => expect(mocks.updateArc).toHaveBeenCalledTimes(3))
        expect(mocks.updateArc.mock.calls.map(([{ data }]) => data.end_time.slice(0, 10))).toEqual(['1067-01-02', '1067-01-04', '1067-01-01'])
      })

      it('saves what is left at once when another graph is opened, to the graph it was made in', async () => {
        setTabGraphId('g1')
        renderView()
        await press(1)
        await press(1)
        act(() => setTabGraphId('g2'))
        await answered()
        await waitFor(() => expect(written()).toEqual([day(2), day(3)]))
        expect(mocks.updateEvent.mock.calls.map(([{ graphId }]) => graphId)).toEqual(['g1', 'g1'])
      })
    })

    it('keeps what a drag could tell of the date: a year picked over a century', async () => {
      renderView()
      await act(async () => {
        await currentTimelineProps().onEventDrag?.(events[2]!, new Date('1064-06-01T00:00:00.000Z'), 'month')
      })
      expect(mocks.updateEvent).toHaveBeenCalledWith({
        id: 'e3',
        data: { timestamp: '1064-06-01T00:00:00.000Z', metadata: { datePrecision: 'month' } },
        metadataPatch: { datePrecision: 'month', dateCalendar: undefined },
      })
      expect(screen.getByText('Moved "Harold sworn oath" to Jun 1064')).toBeInTheDocument()
    })

    it('refuses an arc moved from the keyboard as a move, not a shrink', async () => {
      renderView()
      await act(async () => {
        await currentTimelineProps().onArcResize?.(normanArc, { start: new Date('1067-02-01T00:00:00.000Z'), end: new Date('1067-06-01T00:00:00.000Z') })
      })
      expect(await screen.findByText(/^Cannot move "Norman Conquest"/)).toBeInTheDocument()
    })
  })

  // #179: a second click landed before the first had disabled the button.
  describe('deleting', () => {
    it.each(['event', 'arc'] as const)('sends one request for a double click on "Delete %s"', async (kind) => {
      const user = userEvent.setup()
      let finish: (value: unknown) => void = () => {}
      const pending = new Promise((resolve) => (finish = resolve))
      mocks.deleteEvent.mockReturnValue(pending)
      mocks.deleteArc.mockReturnValue(pending)
      renderView()
      act(() => {
        if (kind === 'event') currentTimelineProps().onEventContextMenu?.(events[0]!, { x: 1, y: 1 })
        else currentTimelineProps().onArcContextMenu?.(normanArc, { x: 1, y: 1 })
      })
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
      const button = screen.getByRole('button', { name: `Delete ${kind}` })
      act(() => {
        button.click()
        button.click()
      })
      await act(async () => finish({ delivery: 'sent', value: undefined }))
      expect(kind === 'event' ? mocks.deleteEvent : mocks.deleteArc).toHaveBeenCalledTimes(1)
      expect(await screen.findByText(/^Deleted/)).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })
  })

  describe('undo and redo of a drag', () => {
    it("undoes a drag of a month-dated event by restoring the month as well as the time", async () => {
      const monthEvent = { ...events[0]!, timestamp: '1066-10-01T00:00:00.000Z', metadata: { datePrecision: 'month', arcId: 'a1' } }
      vi.mocked(useEvents).mockReturnValue(eventsResult({ data: [monthEvent, ...events.slice(1)], isLoading: false, error: null }))
      const view = renderView()
      await act(async () => {
        await currentTimelineProps().onEventDrag?.(monthEvent, new Date('1066-11-01T06:00:00.000Z'))
      })
      // As the server now holds it: an exact time, no month.
      const moved = { ...monthEvent, timestamp: '1066-11-01T06:00:00.000Z', metadata: { arcId: 'a1' } }
      vi.mocked(useEvents).mockReturnValue(eventsResult({ data: [moved, ...events.slice(1)], isLoading: false, error: null }))
      view.rerender(
        <QueryClientProvider client={new QueryClient()}>
          <BrowserRouter>
            <TimelineView />
            <NotificationCenter />
          </BrowserRouter>
        </QueryClientProvider>
      )

      mocks.updateEvent.mockClear()
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))
      })
      await waitFor(() =>
        expect(mocks.updateEvent).toHaveBeenCalledWith({
          id: 'e1',
          data: { timestamp: '1066-10-01T00:00:00.000Z', metadata: { arcId: 'a1', datePrecision: 'month' } },
          metadataPatch: { datePrecision: 'month', dateCalendar: undefined },
        })
      )
    })

    it('undoes a drag with Ctrl+Z by writing the original time back, then redoes it', async () => {
      renderView()

      await act(async () => {
        await currentTimelineProps().onEventDrag?.(events[0]!, new Date('1066-11-01T00:00:00.000Z'))
      })
      // Drawn by the status line, and said once by the app's announcer (#170).
      expect(screen.getByText(/^Moved "Battle of Hastings" to/)).toBeInTheDocument()
      expect(currentAnnouncements().map((line) => line.text)).toEqual([expect.stringMatching(/^Moved "Battle of Hastings" to/)])

      mocks.updateEvent.mockClear()
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))
      })
      await waitFor(() =>
        expect(mocks.updateEvent).toHaveBeenCalledWith({
          id: 'e1',
          data: { timestamp: '1066-10-14T09:00:00.000Z' },
        })
      )
      expect(screen.getByText(/^Undone: moved "Battle of Hastings"/)).toBeInTheDocument()

      mocks.updateEvent.mockClear()
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }))
      })
      await waitFor(() =>
        expect(mocks.updateEvent).toHaveBeenCalledWith({
          id: 'e1',
          data: { timestamp: '1066-11-01T00:00:00.000Z' },
        })
      )
    })

    it('puts back an event dragged into an arc, or an arc moved over an event, which a drag could not do', async () => {
      const late = { ...events[1]!, id: 'late', description: 'Late event', timestamp: '1067-02-01T00:00:00.000Z' }
      const show = (event: Event, arc: Arc) => {
        vi.mocked(useEvents).mockReturnValue(eventsResult({ data: [event], isLoading: false, error: null }))
        vi.mocked(useArcs).mockReturnValue(arcsResult({ data: [arc], isLoading: false, error: null }))
      }
      show(late, normanArc)
      const { rerenderView } = renderView()
      await act(async () => {
        await currentTimelineProps().onEventDrag?.(late, new Date('1066-12-01T00:00:00.000Z'))
      })
      show({ ...late, timestamp: '1066-12-01T00:00:00.000Z' }, normanArc)
      rerenderView()
      const ctrlZ = () => act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))
      })
      mocks.updateEvent.mockClear()
      await ctrlZ()
      await waitFor(() => expect(mocks.updateEvent).toHaveBeenCalledWith({ id: 'late', data: { timestamp: late.timestamp } }))

      show(late, normanArc)
      rerenderView()
      const over = { start: new Date('1066-10-01T00:00:00.000Z'), end: new Date('1067-03-01T00:00:00.000Z') }
      await act(async () => {
        await currentTimelineProps().onArcResize?.(normanArc, over)
      })
      show(late, { ...normanArc, start_time: over.start.toISOString(), end_time: over.end.toISOString() })
      rerenderView()
      mocks.updateArc.mockClear()
      await ctrlZ()
      await waitFor(() =>
        expect(mocks.updateArc).toHaveBeenCalledWith({ id: 'a1', data: { start_time: normanArc.start_time, end_time: normanArc.end_time } })
      )
      expect(useGlobalStore.getState().errors).toEqual([])
    })

    it('undoes an arc resize from the Undo button', async () => {
      const user = userEvent.setup()
      renderView()

      await act(async () => {
        await currentTimelineProps().onArcResize?.(normanArc, {
          start: new Date('1066-08-01T00:00:00.000Z'),
          end: new Date('1067-01-01T00:00:00.000Z'),
        })
      })
      mocks.updateArc.mockClear()

      await user.click(screen.getByRole('button', { name: /^undo/i }))

      await waitFor(() =>
        expect(mocks.updateArc).toHaveBeenCalledWith({
          id: 'a1',
          data: { start_time: normanArc.start_time, end_time: normanArc.end_time },
        })
      )
      expect(screen.getByRole('button', { name: /^undo/i })).toBeDisabled()
      expect(screen.getByRole('button', { name: /^redo/i })).toBeEnabled()
    })

    it('records nothing for a refused drag, so there is nothing to undo', async () => {
      renderView()

      await act(async () => {
        await currentTimelineProps().onEventDrag?.(events[0]!, new Date('1068-06-01T00:00:00.000Z'))
      })

      expect(screen.queryByRole('button', { name: /^undo/i })).not.toBeInTheDocument()
    })

    it('hands the timeline the same guardrails, phrased for the live preview', () => {
      renderView()
      const props = currentTimelineProps()

      expect(props.getEventDragViolation?.(events[0]!, new Date('1066-11-01T00:00:00.000Z'))).toBeNull()
      expect(props.getEventDragViolation?.(events[0]!, new Date('1068-06-01T00:00:00.000Z'))).toMatch(
        /^Will be refused: outside its containing arc "Norman Conquest"/
      )
      expect(
        props.getArcResizeViolation?.(normanArc, {
          start: new Date('1066-11-01T00:00:00.000Z'),
          end: new Date('1067-01-01T00:00:00.000Z'),
        })
      ).toMatch(/contained events? would fall outside/)
    })
  })

  it('sizes the canvas to the card even when data was still loading at mount', async () => {
    // The card (and its ref) only renders after loading; the measurement has
    // to attach then, or the canvas keeps its 800px default and overflows.
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ width: 700, height: 400, top: 0, left: 0, right: 700, bottom: 400, x: 0, y: 0, toJSON: () => ({}) })
    vi.mocked(useEvents).mockReturnValue(eventsResult({ data: undefined, isLoading: true, error: null }))
    // The card's padding (24px a side) is read from its computed style
    const realStyle = window.getComputedStyle
    const style = vi.spyOn(window, 'getComputedStyle').mockImplementation(
      (el, pseudo) => styleWith(realStyle(el, pseudo), { paddingLeft: '24px', paddingRight: '24px' })
    )

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tree = (
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <TimelineView />
        </BrowserRouter>
      </QueryClientProvider>
    )
    const { rerender } = render(tree)
    expect(mocks.timelineProps.current).toBeNull()

    vi.mocked(useEvents).mockReturnValue(eventsResult({ data: events, isLoading: false, error: null }))
    rerender(tree)

    // 700px card minus its 24px padding on each side
    await waitFor(() => expect(currentTimelineProps().width).toBe(652))
    rect.mockRestore()
    style.mockRestore()
  })

  it('opens "Branch from this event" from the inspector with the point of divergence filled in', async () => {
    const user = userEvent.setup()
    renderView()

    act(() => {
      currentTimelineProps().onEventSelect?.(events[0]!)
    })
    await user.click(screen.getByRole('button', { name: 'Branch from this event' }))

    const dialog = await screen.findByRole('dialog', { name: /branch from this event/i })
    expect(dialog).toBeInTheDocument()
    expect(within(dialog).getByRole('region', { name: /point of divergence/i })).toHaveTextContent('Battle of Hastings')
    expect((within(dialog).getByLabelText(/branch name/i) as HTMLInputElement).value).toMatch(/what if: Battle of Hastings/)
  })
})

describe('undoing a move while offline, from the copy held here', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.timelineProps.current = null
    mocks.updateEvent.mockImplementation(keep)
    useGlobalStore.setState({ errors: [], activeFilters: { ...defaultFilters }, selectedEvents: [], selectedArcs: [] })
    vi.mocked(useArcs).mockReturnValue(arcsResult({ data: arcs, isLoading: false, error: null }))
  })

  it('restores the month, and its calendar, though the copy held still has them', async () => {
    const monthEvent = { ...events[0]!, timestamp: '1066-10-01T00:00:00.000Z', metadata: { datePrecision: 'month', dateCalendar: 'tide', arcId: 'a1' } }
    vi.mocked(useEvents).mockReturnValue(eventsResult({ data: [monthEvent, ...events.slice(1)], isLoading: false, error: null }))
    renderView()
    await act(async () => {
      await currentTimelineProps().onEventDrag?.(monthEvent, new Date('1066-11-01T06:00:00.000Z'))
    })
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    mocks.updateEvent.mockClear()
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))
    })
    await waitFor(() => expect(mocks.updateEvent).toHaveBeenCalled())
    expect(mocks.updateEvent.mock.calls[0]![0].data.metadata).toMatchObject({ datePrecision: 'month', dateCalendar: 'tide' })
    online.mockRestore()
  })
})

describe('undo messages in a world with several calendars', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.timelineProps.current = null
    mocks.updateEvent.mockImplementation(keep)
    mocks.updateArc.mockImplementation(keep)
    useGlobalStore.setState({ errors: [], activeFilters: { ...defaultFilters }, selectedEvents: [], selectedArcs: [] })
    vi.mocked(useEvents).mockReturnValue(eventsResult({ data: events, isLoading: false, error: null }))
    vi.mocked(useArcs).mockReturnValue(arcsResult({ data: arcs, isLoading: false, error: null }))
    useWorldCalendarStore.getState().setCalendar(VAEL)
  })
  afterEach(() => useWorldCalendarStore.getState().setCalendar(null))

  /** The view as the layout holds it: remounted when the calendar shown changes. */
  function renderInWorld() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    return render(
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <WorldCalendarBoundary>
            <TimelineView />
          </WorldCalendarBoundary>
          <NotificationCenter />
        </BrowserRouter>
      </QueryClientProvider>
    )
  }

  it('writes the dates in the calendar shown now, not the one shown when the edit was made', async () => {
    renderInWorld()
    const to = '1066-11-01T00:00:00.000Z'
    await act(async () => {
      await currentTimelineProps().onEventDrag?.(events[0]!, new Date(to))
    })
    const inReckoning = formatHistoricalTimestamp(to)
    expect(inReckoning).toMatch(/AR/)
    expect(screen.getByText(/^Moved "Battle of Hastings" to/)).toHaveTextContent(`Moved "Battle of Hastings" to ${inReckoning}`)

    act(() => useWorldCalendarStore.getState().showCalendar('tide'))
    const inTide = formatHistoricalTimestamp(to)
    expect(inTide).toMatch(/TC/)
    expect(screen.getByText(/^Moved "Battle of Hastings" to/)).toHaveTextContent(`Moved "Battle of Hastings" to ${inTide}`)

    // Undone after the switch, and shown again in the first calendar.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))
    })
    await waitFor(() => expect(screen.getByText(/^Undone: moved "Battle of Hastings"/)).toHaveTextContent(`to ${inTide}`))
    act(() => useWorldCalendarStore.getState().showCalendar(null))
    expect(screen.getByText(/^Undone: moved "Battle of Hastings"/)).toHaveTextContent(`to ${inReckoning}`)
  })

  it('writes an arc resize in the calendar shown now', async () => {
    renderInWorld()
    const bounds = { start: new Date('1066-08-01T00:00:00.000Z'), end: new Date('1067-02-01T00:00:00.000Z') }
    await act(async () => {
      await currentTimelineProps().onArcResize?.(normanArc, bounds)
    })
    act(() => useWorldCalendarStore.getState().showCalendar('tide'))
    expect(screen.getByText(/^Resized "Norman Conquest" to/)).toHaveTextContent(
      `Resized "Norman Conquest" to ${formatHistoricalTimestamp(bounds.start.toISOString())} – ${formatHistoricalEnd(bounds.end.toISOString())}`
    )
  })
})
