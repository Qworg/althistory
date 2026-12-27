import { reportApiError } from '@/services/rateLimitNotice'
import { type DatePrecision, compareInstants, datePrecisionOf, toInstant } from '@althistory/calendar'
import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import { onlineManager } from '@tanstack/react-query'
import { useSearchParams } from 'react-router'
import { Timeline, type TimelineDrawnAs } from '@/components/timeline/Timeline'
import { PressureExploration } from '@/components/timeline/PressureExploration'
import { usePressures } from '@/hooks/usePressures'
import { isKept } from '@/utils/pressureVisualization'
import { usePressureStore } from '@/stores/pressureStore'
import { PressureWithContext } from '@/types/pressure'
import { useShownLoadFailure } from '@/hooks/useShownLoadFailure'
import { ViewLoadError, SlowLoadNotice } from './ViewLoadState'
import { useSlowLoading } from '@/hooks/useSlowLoading'
import { EmptyGraphState } from './EmptyGraphState'
import { byTime, useTimelineEvents } from '@/hooks/useTimelineEvents'
import { useDebounce } from '@/hooks/useDebounce'
import { eventFilterKey, eventFilterOfKey, serverEventFilter } from '@/services/eventFilter'
import { instantExtent } from '@/utils/timeScale'
import { useArcs } from '@/hooks/useArcs'
import { useWithQueuedEdits } from '@/hooks/useWithQueuedEdits'
import { queuedEditsOf, withQueuedEdits } from '@/offline/queuedEdits'
import { toMetadataPatch } from '@/offline/metadataPatch'
import { endMoveRuns, moveInRun, RUN_GAP_MS } from '@/hooks/moveRuns'
import type { EditHistoryEntry } from '@/hooks/useEditHistory'
import {
  useUpdateEvent,
  useDeleteArc,
  useUpdateArc,
  useCreateArc,
  useCausalRelationships,
} from '@/hooks/useAPI'
import { useGlobalStore } from '@/stores/globalStore'
import { calendarKey, useWorldCalendar } from '@/stores/worldCalendarStore'
import { useShallow } from 'zustand/react/shallow'
import { filterArcs, filterEvents, hasActiveFilters } from '@/components/filters/filterUtils'
import { Event, Arc, type CausalRelationship, type CreateArcRequest, type TimeRange } from '@/types'
import { ContextMenu, ConfirmDialog } from '@/components/ui'
import { EventDetailModal, ArcDetailPanel } from '@/components/modals'
import type { EventSaveExtras } from '@/components/modals/EventDetailModal'
import { ArcEditRefused } from '@/components/modals/arcEditRefused'
import { gated, useKeyAccess, useNewGraphAccess, withheld } from '@/hooks/useKeyAccess'
import { useCreateEventWithCause } from '@/hooks/useCreateEventWithCause'
import { EventArcAssignmentDialog } from '@/components/timeline/EventArcAssignmentDialog'
import {
  findContainedEvents,
  findExcludedContainedEvents,
  findCauseOrderViolations,
  findExcludedContainingArcs,
  findExcludedChildArcs,
  findEscapedParentArc,
  parentArcRefusal,
} from './timelineInteractionUtils'
import type { UpdateArcRequest } from '@/types'
import { formatHistoricalDateAt, formatHistoricalTimestamp, formatEventDate, formatHistoricalEnd } from '@/utils/historicalTime'
import { formatDivergenceDate } from '@/utils/divergenceAnalysis'
import { useGraphEditHistory } from '@/hooks/useGraphEditHistory'
import { arcMoved, eventMoved, type MovedBy, type ArcBounds, type EventMoment } from '@/hooks/graphEdits'
import { useAnnounceFilterResult } from '@/components/filters/useAnnounceFilterResult'
import { focusWasLost, useFocusAfterSelection } from '@/components/a11y/lostFocus'
import { announce } from '@/components/a11y/announcer'
import { useLiveChangesStore } from '@/stores/liveChangesStore'
import { EventLiveValues } from '@/components/modals/EventLiveValues'
import { EditStatusBar } from './EditStatusBar'
import { AddLinkDialog, type LinkDirection } from '@/components/causal-graph/AddLinkDialog'
import { getActiveCalendar } from '@/stores/worldCalendarStore'
import { useKeptRef } from '@/hooks/useKeptState'
import { useInspectorIsSheet } from '@/hooks/useMediaQuery'
import { ActorLink } from './ActorLink'
import { useUndoableEventDelete } from '@/hooks/useUndoableEventDelete'
import { confidenceTier } from '@/components/timeline/confidenceTier'
import { editShortcutLabels } from '@/utils/platform'
import { shouldIgnoreAppShortcut } from '@/utils/keyboardShortcuts'
import { useRevealSelectionAboveSheet } from './revealAboveSheet'
import { useActiveGraphId, useSwitchGraph } from '@/hooks/useGraphs'
import { useBranchDivergences } from '@/hooks/useBranchDivergences'
import { BranchFromEventDialog } from '@/components/graphs/BranchFromEventDialog'
import { COARSE_POINTER, timelineContentHeight } from '@/components/timeline/timelineLayout'
import { BranchComparisonModal } from '@/components/branch/LazyBranchComparisonModal'
import { deletedParentText } from '@/components/graphs/graphTree'
import { useBaselineGhost } from '@/hooks/useBaselineGhost'
import { unreadableStartNote } from '@/hooks/branchStart'
import { EventCausesEffects } from '@/components/timeline/EventCausesEffects'
import { LoadFailed } from '@/components/ui/LoadFailed'
import { NotSearched } from '../ui/NotSearched'
import { TimelineLegend } from '@/components/timeline/TimelineLegend'
import { computeRipple, RIPPLE_DEPTH, type TimelineLink } from '@/components/timeline/timelineLinks'
import {
  causesAndEffects,
  containingArcs,
  eventConfidence,
  eventSource,
} from '@/components/timeline/eventInspectorUtils'

/** What an event records of how much of its date is known: a month's or year's precision, and the calendar it was given in. */
type DatePeriod = { datePrecision?: unknown; dateCalendar?: unknown }


/**
 * A context menu that was opened, and what it was opened on.
 *
 * `type` and `item` are tied together: `type: 'event'` means `item` is an
 * `Event`. They used to be independent unions, which is why every consumer
 * had to cast and a mistake could not be caught.
 */
type ContextMenuState = (
  | { type: 'event'; item: Event; position: { x: number; y: number } }
  | { type: 'arc'; item: Arc; position: { x: number; y: number } }
) | null

type DeleteConfirmState = {
  type: 'event' | 'arc'
  item: Event | Arc
} | null

type EditModalState = {
  type: 'event' | 'arc'
  item: Event | Arc
} | null

/** Whether both edges of an arc go the same way: it is moved, not resized. */
function movesWhole(arc: Arc, bounds: { start: Date; end: Date }): boolean {
  const start = compareInstants(bounds.start, toInstant(arc.start_time))
  return start !== 0 && start === compareInstants(bounds.end, toInstant(arc.end_time))
}

/** No links yet: one array, so the memos that read it stay put. */
const NO_LINKS: CausalRelationship[] = []

/** No events yet: one array, so the memos that read it stay put. */
const NO_EVENTS: Event[] = []
const NO_ARCS: Arc[] = []
/** How many of the events a resize would leave behind its refusal names, as the server's does. */
const MAX_NAMED_EVENTS = 5

/** How long typing in the search (or changing a filter) must pause before the server is asked. */
const SERVER_FILTER_SETTLE_MS = 300

export function TimelineView() {
  // A link can name the event to open on (`?event=<id>`); see the effect below.
  const [searchParams, setSearchParams] = useSearchParams()
  const linkedEventId = searchParams.get('event')
  const drawnIn = calendarKey(useWorldCalendar())
  const selectedEventId = useGlobalStore((state) => state.selectedEvents[0] ?? null)
  // The events the timeline draws: the first thousand every view shares, and,
  // in a larger graph, a sample over the rest and the events of the window in
  // view (useTimelineEvents). The pressures' evidence is joined against these;
  // with the API's default fifty, the evidence of a larger graph was dropped.
  // A linked or shared selection outside them is fetched by its id. In a
  // larger graph the filters are the server's (#106): the search, actors,
  // targets and dates then cover the whole graph, once typing pauses.
  const storeFilters = useGlobalStore((state) => state.activeFilters)
  const liveFilterKey = eventFilterKey(serverEventFilter(storeFilters))
  const serverFilterKey = useDebounce(liveFilterKey, SERVER_FILTER_SETTLE_MS)
  const serverFilter = useMemo(() => eventFilterOfKey(serverFilterKey), [serverFilterKey])
  const activeGraphId = useActiveGraphId()
  const timelineEvents = useTimelineEvents(linkedEventId ?? selectedEventId, serverFilter)
  // The server has yet to answer for the filters as they stand: typing has not
  // paused, or the request is out. Nothing matching then is not an answer.
  const searchingServer =
    timelineEvents.largerThanPage && (liveFilterKey !== serverFilterKey || timelineEvents.filtering)
  const eventsQuery = timelineEvents.query
  const arcsQuery = useArcs()
  // What the server gave, and the same with the edits that wait on this device
  // laid over it. The view draws and edits the latter: a mark is where it was
  // put, and the next move starts there. The edit forms take the former, as
  // they lay the edits over it themselves, and say so.
  const servedEvents = timelineEvents.events ?? NO_EVENTS
  const editedEvents = useWithQueuedEdits('event', activeGraphId, servedEvents, eventsQuery.dataUpdatedAt)
  // A queued move changes the order, which is by date.
  const fetchedEvents = useMemo(() => (editedEvents === servedEvents ? servedEvents : byTime(editedEvents)), [editedEvents, servedEvents])
  const eventsLoading = eventsQuery.isLoading
  const { data: servedArcs = NO_ARCS, isLoading: arcsLoading } = arcsQuery
  const fetchedArcs = useWithQueuedEdits('arc', activeGraphId, servedArcs, arcsQuery.dataUpdatedAt)
  // A failed request must not render as an empty history (see ViewLoadError).
  const loadFailure = eventsQuery.isError
    ? { what: 'this graph’s events', error: eventsQuery.error }
    : arcsQuery.isError
    ? { what: 'this graph’s arcs', error: arcsQuery.error }
    : null
  const shownFailure = useShownLoadFailure(loadFailure, eventsQuery.data !== undefined && arcsQuery.data !== undefined)
  const retryLoad = () => {
    void eventsQuery.refetch()
    void arcsQuery.refetch()
  }
  const loadIsSlow = useSlowLoading(eventsLoading || arcsLoading)
  const { sessionData, activeFilters, addError, clearFilters } = useGlobalStore(useShallow((state) => ({ sessionData: state.sessionData, activeFilters: state.activeFilters, addError: state.addError, clearFilters: state.clearFilters })))

  // The filters are applied to what is drawn: everything, up to a thousand
  // events; past it, the server's matches with the shared first page (see
  // useTimelineEvents), of which this keeps the matches.
  const events = useMemo(
    () => filterEvents(fetchedEvents, activeFilters),
    [fetchedEvents, activeFilters]
  )
  const arcs = useMemo(
    () => filterArcs(fetchedArcs, activeFilters),
    [fetchedArcs, activeFilters]
  )
  const filtersActive = hasActiveFilters(activeFilters)
  // The server's counts of what is not loaded are of the filters it knows, once
  // it has answered for them; the confidence filter is only the view's.
  const countsApply = !searchingServer && activeFilters.confidenceThreshold === 0
  const [drawnAs, setDrawnAs] = useState<TimelineDrawnAs>('marks')
  // By the queries' own account of it: offline they wait, and nothing loads.
  const online = useSyncExternalStore((changed) => onlineManager.subscribe(changed), () => onlineManager.isOnline())
  // The filters the events drawn answer for: the canvas moves to the matches
  // when it changes, so it waits for the server's where they are its to find.
  // (The date bounds are in the server's part: a deep one is no plain Date.)
  const filterKeyNow = filtersActive ? `${liveFilterKey ?? ''}${JSON.stringify({ ...activeFilters, dateRange: undefined })}` : ''
  const shownFilterKeyRef = useRef(filterKeyNow)
  if (!searchingServer) shownFilterKeyRef.current = filterKeyNow
  const shownFilterKey = shownFilterKeyRef.current
  useAnnounceFilterResult(activeFilters, {
    shown: events.length,
    total: timelineEvents.largerThanPage ? null : fetchedEvents.length,
    pending: searchingServer || eventsLoading,
    saidByView: timelineEvents.largerThanPage,
  })

  // The span the timeline draws (its axis, before padding): the events and
  // arcs shown. The window of a larger graph is fetched only inside it, since
  // an event found past it would widen the axis and reset the zoom.
  const drawnSpanRef = useRef<TimeRange | null>(null)
  const drawnSpan = useMemo(() => {
    const extent = instantExtent([
      ...events.map((e) => toInstant(e.timestamp)),
      ...arcs.flatMap((a) => [toInstant(a.start_time), toInstant(a.end_time)]),
    ])
    return extent ? { start: extent[0], end: extent[1] } : null
  }, [events, arcs])
  // Before the canvas says what is in view (an effect of its own, which runs
  // first): it would be asked for as a window with no span to keep to.
  useLayoutEffect(() => {
    drawnSpanRef.current = drawnSpan
  }, [drawnSpan])
  const { onVisibleRangeChange } = timelineEvents
  const handleVisibleRangeChange = useCallback(
    (range: TimeRange, view?: { atMaxZoom: boolean }) => onVisibleRangeChange(range, drawnSpanRef.current, view),
    [onVisibleRangeChange]
  )
  // The selection is the app's, not this view's (the store's selectedEvents
  // and selectedArcs): an event selected here is still selected in the causal
  // graph and the actor view, the toolbar's Clear Selection clears it, and it
  // outlives a remount for another of the world's calendars. Opening another
  // graph clears it (openGraphInTab).
  const selectedArcId = useGlobalStore((state) => state.selectedArcs[0] ?? null)
  const setStoreSelectedEvents = useGlobalStore((state) => state.setSelectedEvents)
  const setStoreSelectedArcs = useGlobalStore((state) => state.setSelectedArcs)
  // What was picked, as it was picked: shown until the graph's data holds it
  // (an event just created, while the refetch is on its way).
  const [picked, setPicked] = useState<{ event: Event | null; arc: Arc | null }>({ event: null, arc: null })
  const setSelectedEvent = useCallback((event: Event | null) => {
    setPicked((current) => ({ ...current, event }))
    setStoreSelectedEvents(event ? [event.id] : [])
  }, [setStoreSelectedEvents])
  const setSelectedArc = useCallback((arc: Arc | null) => {
    setPicked((current) => ({ ...current, arc }))
    setStoreSelectedArcs(arc ? [arc.id] : [])
  }, [setStoreSelectedArcs])
  const selectedEvent = useMemo(
    () =>
      selectedEventId
        ? fetchedEvents.find((e) => e.id === selectedEventId) ?? (picked.event?.id === selectedEventId ? picked.event : null)
        : null,
    [selectedEventId, fetchedEvents, picked.event]
  )
  const selectedArc = useMemo(
    () =>
      selectedArcId
        ? fetchedArcs.find((a) => a.id === selectedArcId) ?? (picked.arc?.id === selectedArcId ? picked.arc : null)
        : null,
    [selectedArcId, fetchedArcs, picked.arc]
  )

  // A selection the filter has just hidden leaves the inspector: it would
  // otherwise describe a mark that is no longer on the canvas. (Only once it
  // is known to the graph, so a just-created event is not dropped mid-fetch.)
  useEffect(() => {
    if (
      selectedEvent &&
      fetchedEvents.some((e) => e.id === selectedEvent.id) &&
      !events.some((e) => e.id === selectedEvent.id)
    ) {
      setSelectedEvent(null)
    }
    if (
      selectedArc &&
      fetchedArcs.some((a) => a.id === selectedArc.id) &&
      !arcs.some((a) => a.id === selectedArc.id)
    ) {
      setSelectedArc(null)
    }
  }, [events, arcs, fetchedEvents, fetchedArcs, selectedEvent, selectedArc, setSelectedEvent, setSelectedArc])

  // Context menu and modal state
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null)
  // What this browser's key may change here.
  const editEvents = useKeyAccess('write:events')
  const editArcs = useKeyAccess('write:arcs')
  const editLinks = useKeyAccess('write:relationships')
  const makeGraphs = useNewGraphAccess()
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState>(null)
  const [editModal, setEditModal] = useState<EditModalState>(null)
  /**
   * The event whose arc assignment was asked for from the context menu.
   *
   * `Timeline` has a fallback assignment popup, but it only opens when no
   * context-menu handler is passed -- and this view always passes one, so in
   * the app that popup was unreachable. The action is offered here instead.
   */
  const [assignmentTarget, setAssignmentTarget] = useState<Event | null>(null)
  // The event a counterfactual branch would diverge from (Branch from this event)
  const [branchFromEvent, setBranchFromEvent] = useState<Event | null>(null)

  // The timeline double-click opens the create flow prefilled with the clicked
  // time. Arc expansion is owned entirely by Timeline (it drives which
  // descendants enter the rendered hierarchy), so this view keeps no mirror of
  // it -- a second copy here would be state nothing reads.
  const [createAt, setCreateAt] = useState<{ timestamp: Date; precision?: DatePrecision } | null>(null)
  // A span dragged out with Shift on the canvas: the arc form opens on it.
  const [createArcRange, setCreateArcRange] = useState<TimeRange | null>(null)

  // On a branch, the baseline it was forked from is drawn behind it (the
  // Timeline's `ghost`), and the point of divergence is named under the title.
  // The divergence is measured over the unfiltered events (see the hook); the
  // ghost's marks follow the same filters as the branch's own.
  const baselineGhost = useBaselineGhost(fetchedEvents, {
    largerThanPage: timelineEvents.largerThanPage,
    filter: timelineEvents.filteredByServer ? serverFilter : null,
  })
  const ghost = useMemo(
    () =>
      baselineGhost.ghost
        ? {
            ...baselineGhost.ghost,
            events: filterEvents(baselineGhost.ghost.events, activeFilters),
            counts: countsApply ? baselineGhost.ghost.counts : null,
          }
        : undefined,
    [baselineGhost.ghost, activeFilters, countsApply]
  )
  const [showBranchComparison, setShowBranchComparison] = useState(false)
  // Whether the filter panel is open: with it open, the empty selection rail
  // gives way (see reserveRail below).
  const filterPanelOpen = useGlobalStore((state) => state.uiState?.filterPanelOpen ?? false)


  // Where this history's own branches split off it: marked on the canvas and
  // listed (with a way in) under it. Measured over the unfiltered events, like
  // the ghost's divergence, so a filter cannot move a split.
  const branchDivergences = useBranchDivergences(fetchedEvents, timelineEvents.largerThanPage)
  const branchMarks = useMemo(
    () =>
      branchDivergences.flatMap(({ branch, label, date }) => (date ? [{ id: branch.id, label, date }] : [])),
    [branchDivergences]
  )
  const { mutate: openGraph, isPending: isOpeningGraph } = useSwitchGraph()

  // The causal links, for the inspector's causes and effects.
  // Without them no curve is drawn and nothing has a cause, so a failure to
  // load them is said above the canvas and in the inspector (#161).
  const relationshipsQuery = useCausalRelationships()
  const { data: relationships = NO_LINKS, isLoading: relationshipsLoading } = relationshipsQuery
  const linksFailure = relationshipsQuery.isError && !relationshipsQuery.data
    ? {
        error: relationshipsQuery.error,
        onRetry: () => void relationshipsQuery.refetch(),
        isRetrying: relationshipsQuery.isFetching,
      }
    : null

  // The pressures inferred over the graph. The timeline draws them as
  // indicators, and the exploration panel below is where they can be opened.
  //
  // The two halves share the exploration state (see `stores/pressureStore.ts`),
  // so clicking an indicator opens the panel on that pressure, and the panel's
  // evidence buttons reach the timeline.
  //
  // The arcs and events are passed in: the context that places a pressure in
  // time and links it to its evidence is built from them, and they are not in
  // the store (which only holds what this session wrote).
  const {
    visiblePressures,
    visualConfig,
    selectPressure,
    showEvidenceModalAction,
  } = usePressures(arcs, events, { scopeToEvents: filtersActive })

  // Clicking an indicator on the timeline opens the exploration panel on that
  // pressure. The indicator's tooltip promises it ("Click to explore evidence
  // and relationships"), and without this the click did nothing.
  const handlePressureSelect = useCallback(
    (pressure: PressureWithContext) => {
      selectPressure(pressure)
      showEvidenceModalAction(pressure)
    },
    [selectPressure, showEvidenceModalAction]
  )

  // The evidence of the selected pressure is highlighted on the timeline, so
  // the panel's "highlight evidence" button reaches the graph.
  const highlightedEventIds = usePressureStore(
    (state) => state.explorationState.highlightedEvidence
  )

  // The pressure kinds drawn on the arc bars, for the legend's key.
  const legendPressureTypes = useMemo(
    () =>
      visualConfig.showIndicators
        ? (['economic', 'social', 'political', 'environmental'] as const).filter((type) =>
            visiblePressures.some((pressure) => pressure.pressure_type === type)
          )
        : [],
    [visiblePressures, visualConfig.showIndicators]
  )
  const pressuresShareAnArc = useMemo(() => {
    if (!COARSE_POINTER || !visualConfig.showIndicators) return false
    const onArcs = visiblePressures.flatMap((pressure) => pressure.affectedArcs.map((arc) => arc.id))
    return new Set(onArcs).size < onArcs.length
  }, [visiblePressures, visualConfig.showIndicators])

  const handlePressureEvidenceHighlight = useCallback((eventIds: Set<string>) => {
    usePressureStore.getState().setHighlightedEvidence(eventIds)
  }, [])

  // The graph this view shows, and so the one every write made in it names,
  // whatever the tab opens meanwhile (the view is mounted anew per graph).
  const inGraph = useMemo(() => (activeGraphId ? { graphId: activeGraphId } : {}), [activeGraphId])

  // Mutation hooks
  const updateEventMutation = useUpdateEvent()
  const createEventWithCause = useCreateEventWithCause()
  const deleteArcMutation = useDeleteArc()
  const updateArcMutation = useUpdateArc()
  const createArcMutation = useCreateArc()

  // The graph's history of changes: undo/redo, shared by every view of it. A
  // different graph has different entities, so switching graphs discards it.
  const editHistory = useGraphEditHistory()
  const { record: recordEdit, amend: amendEdit, recorded } = editHistory

  // Container ref for measuring available space
  const containerRef = useRef<HTMLDivElement>(null)
  const [dimensions, setDimensions] = useState({ width: 800, height: 240 })
  // Whether `dimensions.width` is the card's, or still the placeholder above:
  // the timeline's opening zoom on a phone waits for the card's (#142).
  const [widthMeasured, setWidthMeasured] = useState(false)

  // Sized to its content: the timeline's own layout (arc rows from the top,
  // then three label rows and the event track, plus the divergence band and
  // the baseline lane when this graph is a branch). Height beyond that was an
  // empty band; the canvas grows itself when arcs are expanded.
  // The causal links as the canvas draws them: between events of this graph
  // that the filters left on screen.
  const graphLinks = useMemo(() => relationships.filter((r) => !r.isCrossGraph), [relationships])
  const timelineLinks = useMemo<TimelineLink[]>(() => {
    const visible = new Set(events.map((e) => e.id))
    return graphLinks
      .filter((r) => visible.has(r.cause_event_id) && visible.has(r.effect_event_id))
      .map((r) => ({
        id: r.id,
        causeId: r.cause_event_id,
        effectId: r.effect_event_id,
        type: r.relationship_type,
        weight: r.weight,
      }))
  }, [graphLinks, events])

  // The link types and confidence tiers the canvas draws: the key lists only
  // what is there.
  const legendLinkTypes = useMemo(() => [...new Set(timelineLinks.map((link) => link.type))], [timelineLinks])
  const legendTiers = useMemo(() => {
    const present = new Set(events.map((event) => confidenceTier(eventConfidence(event))))
    return (['firm', 'probable', 'speculative'] as const).filter((tier) => present.has(tier))
  }, [events])


  const dynamicHeight = useMemo(
    () =>
      timelineContentHeight(arcs, {
        ghost: Boolean(ghost),
        divergence: Boolean(ghost?.divergence),
        links: timelineLinks.length > 0,
      }),
    [arcs, ghost, timelineLinks.length]
  )

  // Measure the card on mount and resize. The card only exists once loading
  // has finished (the skeleton has no ref), so the effect must re-run then:
  // keyed on dynamicHeight alone, a graph whose arc depth did not change the
  // height left the observer attached to nothing and the canvas at its 800px
  // default, overflowing a narrower card.
  const viewIsLoading = eventsLoading || arcsLoading
  useEffect(() => {
    // The skeleton replaced the card (a graph switch that loads): the width
    // held is the last card's, so the opening zoom waits for the next card's
    // measurement rather than spending itself on a stale width.
    if (viewIsLoading) setWidthMeasured(false)
    const measureContainer = () => {
      if (containerRef.current) {
        const rect = containerRef.current.getBoundingClientRect()
        // The card's real content box: its padding differs by breakpoint, and a
        // fixed 600px floor overflowed the card on a phone (the SVG was clipped).
        const style = window.getComputedStyle(containerRef.current)
        const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
        const width = Math.max(280, Math.floor(rect.width - padding))
        setDimensions({ width, height: dynamicHeight })
        setWidthMeasured(true)
      }
    }

    // Measure after a short delay to ensure layout is complete
    const timeoutId = setTimeout(measureContainer, 0)

    // Observe resize. A browser without ResizeObserver (it threw here, and
    // the view did not render) re-measures when the window resizes instead,
    // which misses only a card resized by its panels alone.
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measureContainer)
      return () => {
        clearTimeout(timeoutId)
        window.removeEventListener('resize', measureContainer)
      }
    }
    const resizeObserver = new ResizeObserver(measureContainer)
    if (containerRef.current) {
      resizeObserver.observe(containerRef.current)
    }

    return () => {
      clearTimeout(timeoutId)
      resizeObserver.disconnect()
    }
  }, [dynamicHeight, viewIsLoading])

  const handleEventSelect = useCallback((event: Event) => {
    setSelectedEvent(event)
    setSelectedArc(null)
  }, [setSelectedEvent, setSelectedArc])

  const handleArcSelect = useCallback((arc: Arc) => {
    setSelectedArc(arc)
    setSelectedEvent(null)
  }, [setSelectedEvent, setSelectedArc])

  // A link can name the event to open on (`?event=<id>`; the landing page's
  // hero links into the demo this way). Select it once the events have
  // loaded (the canvas pans to a selection), then drop the parameter so a
  // reload or Back does not select it again. An id this graph does not have
  // is dropped the same way. In a graph past a thousand events it is looked
  // for by its id first.
  const linkedEventPending = timelineEvents.wantedPending
  useEffect(() => {
    if (!linkedEventId || eventsLoading || linkedEventPending) return
    const linked = events.find((e) => e.id === linkedEventId)
    if (linked) handleEventSelect(linked)
    setSearchParams(
      (params) => {
        params.delete('event')
        return params
      },
      { replace: true }
    )
  }, [linkedEventId, eventsLoading, linkedEventPending, events, handleEventSelect, setSearchParams])

  // Escape clears the inspector's selection, and with it the ripple trace.
  // (The marks stop Escape themselves while one has focus: there it returns
  // focus to the canvas first.)
  const hasInspectorSelection = Boolean(selectedEvent || selectedArc)
  // Where the inspector is a bottom sheet, bring the selected mark above it.
  useRevealSelectionAboveSheet(selectedEvent?.id ?? null)
  // What had the focus may go with the selection: it goes to the mark then, or to the canvas.
  useFocusAfterSelection(
    selectedEvent ? `event:${selectedEvent.id}` : selectedArc ? `arc:${selectedArc.id}` : null,
    (key) => [...document.querySelectorAll('[data-timeline-canvas] [data-mark-key]')].find((mark) => mark.getAttribute('data-mark-key') === key) ?? null,
    () => document.querySelector('[data-timeline-canvas]')
  )
  const inspectorIsSheet = useInspectorIsSheet()
  useEffect(() => {
    if (!hasInspectorSelection) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || shouldIgnoreAppShortcut(event)) return
      setSelectedEvent(null)
      setSelectedArc(null)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [hasInspectorSelection, setSelectedEvent, setSelectedArc])

  // The inspector reads the selected event as it is now, not the snapshot
  // taken when it was clicked, so an edit shows without reselecting.
  const inspectedEvent = useMemo(
    () => (selectedEvent ? fetchedEvents.find((e) => e.id === selectedEvent.id) ?? selectedEvent : null),
    [selectedEvent, fetchedEvents]
  )
  // The same for an arc: a rename, a resize or a live change shows at once, and
  // Edit opens the panel on the arc as it is, not as it was when clicked.
  const inspectedArc = useMemo(
    () => (selectedArc ? fetchedArcs.find((a) => a.id === selectedArc.id) ?? selectedArc : null),
    [selectedArc, fetchedArcs]
  )
  // Deleted elsewhere while it was selected: it is still shown as it was, but
  // nothing can be done with it. An event that has only left what is loaded (a
  // larger graph, a filter) is still there: the server is asked.
  const listedEvent = useRef<string | null>(null)
  const eventListed = inspectedEvent !== null && fetchedEvents.some((e) => e.id === inspectedEvent.id)
  if (eventListed) listedEvent.current = inspectedEvent.id
  const eventMissing = inspectedEvent !== null && !eventListed && listedEvent.current === inspectedEvent.id
  const [deletedEventId, setDeletedEventId] = useState<string | null>(null)
  const eventDeleted = eventMissing && deletedEventId === inspectedEvent.id
  const listedArc = useRef<string | null>(null)
  const arcListed = inspectedArc !== null && fetchedArcs.some((a) => a.id === inspectedArc.id)
  if (arcListed) listedArc.current = inspectedArc.id
  const arcDeleted = inspectedArc !== null && !arcListed && listedArc.current === inspectedArc.id
  const deletedNotice = useRef<HTMLParagraphElement>(null)
  const inspectedWasDeleted = eventDeleted || arcDeleted
  const feedTells = useLiveChangesStore((state) => state.status === 'live')
  useEffect(() => {
    if (!inspectedWasDeleted) return
    // Its button, or its mark, had the focus. Nobody's else is taken.
    if (focusWasLost()) deletedNotice.current?.focus({ preventScroll: true })
    else if (!feedTells) announce(`The selected ${eventDeleted ? 'event' : 'arc'} was deleted elsewhere`)
    // Once, when it goes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inspectedWasDeleted])

  // The arc it sits under, named in the inspector (null for a top-level arc).
  const inspectedArcParent = useMemo(
    () => (inspectedArc?.parent_arc_id ? fetchedArcs.find((a) => a.id === inspectedArc.parent_arc_id) ?? null : null),
    [inspectedArc, fetchedArcs]
  )
  const inspector = useMemo(() => {
    if (!inspectedEvent) return null
    return {
      confidence: eventConfidence(inspectedEvent),
      arcs: containingArcs(inspectedEvent, fetchedArcs),
      source: eventSource(inspectedEvent),
      ...causesAndEffects(inspectedEvent.id, relationships, fetchedEvents),
    }
  }, [inspectedEvent, fetchedArcs, fetchedEvents, relationships])

  // How far the selection's consequences reach (the canvas traces the same).
  const rippleReach = useMemo(
    () => (inspectedEvent ? computeRipple(inspectedEvent.id, timelineLinks).effects.size : 0),
    [inspectedEvent, timelineLinks]
  )

  const handleEventCreate = useCallback((timestamp: Date, precision?: DatePrecision) => {
    setCreateAt({ timestamp, precision })
  }, [])

  const handleArcCreateFromRange = useCallback((range: TimeRange) => {
    setCreateArcRange(range)
  }, [])

  const handleCreateArcSave = useCallback(async (data: CreateArcRequest) => {
    // A failure is the panel's to say: it stays open.
    const outcome = await createArcMutation.mutateAsync({ ...data, ...inGraph })
    // Select the new arc: the inspector shows it, and the canvas opens the
    // arcs above a sub-arc rather than leave it folded under its parent.
    if (outcome.delivery === 'sent') {
      recorded.arcCreated(outcome.value)
      setSelectedArc(outcome.value)
    } else recorded.queued(`create the arc "${data.name}"`, outcome)
  }, [createArcMutation, setSelectedArc, recorded, inGraph])

  const handleCreateEventSave = useCallback(async (eventData: Partial<Event>, extras?: EventSaveExtras) => {
    // An offline create that had to drop its cause link says so itself; a
    // failure is the form's to say, which stays open.
    const outcome = await createEventWithCause(
      {
        description: eventData.description ?? '',
        actor: eventData.actor ?? '',
        target: eventData.target ?? '',
        timestamp: eventData.timestamp ?? createAt?.timestamp.toISOString() ?? new Date().toISOString(),
        ...(eventData.metadata && Object.keys(eventData.metadata).length > 0 ? { metadata: eventData.metadata } : {}),
      },
      extras,
      activeGraphId
    )
    setCreateAt(null)
    // Select the new event: the canvas brings it into view, wherever its date put it.
    if (outcome.status === 'created') {
      setSelectedEvent(outcome.event)
      setSelectedArc(null)
    }
  }, [createEventWithCause, createAt, setSelectedEvent, setSelectedArc, activeGraphId])

  // Guardrails, read through refs so the drag preview, the commit, and an
  // undo/redo issued later all judge against the current graph -- not the one
  // captured when the edit was first made.
  const fetchedEventsRef = useRef(fetchedEvents)
  fetchedEventsRef.current = fetchedEvents
  const fetchedArcsRef = useRef(fetchedArcs)
  fetchedArcsRef.current = fetchedArcs
  const relationshipsRef = useRef(relationships)
  relationshipsRef.current = relationships

  /**
   * Why moving `event` to `newTimestamp` would be refused, or null.
   *
   * Reject rather than save-with-warning: the server refuses an event placed in
   * an arc (`metadata.arcId`) a date outside it, and for one that is in an arc
   * by its date alone a saved retime would silently rewrite which arc contains
   * it. Reassignment has its own explicit flow, so drag stays a
   * within-arc operation; the constraint is surfaced instead of written.
   */
  const eventMoveViolation = useCallback((event: Event, newTimestamp: Date): string | null => {
    const excludedArcs = findExcludedContainingArcs(event, newTimestamp, fetchedArcsRef.current)
    if (excludedArcs.length === 0) {
      const [first] = findCauseOrderViolations(event, newTimestamp, relationshipsRef.current, fetchedEventsRef.current)
      if (!first) return null
      return `${first.role === 'cause' ? 'before its cause' : 'after its effect'} "${first.other.description}"`
    }
    return (
      `outside its containing ${excludedArcs.length === 1 ? 'arc' : 'arcs'} ` +
      excludedArcs.map((arc) => `"${arc.name}"`).join(', ')
    )
  }, [])

  /** Why resizing `arc` to `newBounds` would be refused, or null. */
  const arcResizeViolation = useCallback(
    (arc: Arc, newBounds: { start: Date; end: Date }): { verb: 'move' | 'resize' | 'shrink'; reason: string } | null => {
      // Both edges changed: moved as a whole from the keyboard, not resized.
      const moved = movesWhole(arc, newBounds)
      if (compareInstants(newBounds.start, newBounds.end) >= 0) {
        return { verb: 'resize', reason: 'the end of the arc must be after its start' }
      }

      const excludedEvents = findExcludedContainedEvents(arc, newBounds, fetchedEventsRef.current)
      if (excludedEvents.length > 0) {
        return {
          verb: moved ? 'move' : 'shrink',
          reason:
            `${excludedEvents.length} contained ` +
            `${excludedEvents.length === 1 ? 'event' : 'events'} would fall outside the new range: ` +
            excludedEvents.slice(0, MAX_NAMED_EVENTS).map((event) => `"${event.description}"`).join(', ') +
            (excludedEvents.length > MAX_NAMED_EVENTS ? ` and ${excludedEvents.length - MAX_NAMED_EVENTS} more` : ''),
        }
      }

      // Hierarchy constraint, mirroring the event-in-arc rule above: a child arc
      // must stay inside its parent, and a parent must keep containing its
      // children. Reject rather than save-with-warning for the same reason drag
      // does -- a written resize would silently rewrite the hierarchy with no
      // record of intent -- and an empty violation list means the resize is valid.
      const escapedParent = findEscapedParentArc(arc, newBounds, fetchedArcsRef.current)
      const excludedChildren = findExcludedChildArcs(arc, newBounds, fetchedArcsRef.current)
      if (escapedParent || excludedChildren.length > 0) {
        const violations: string[] = []
        if (escapedParent) {
          violations.push(`it would extend outside its parent arc "${escapedParent.name}"`)
        }
        if (excludedChildren.length > 0) {
          violations.push(
            `it would no longer contain child ` +
              `${excludedChildren.length === 1 ? 'arc' : 'arcs'} ` +
              excludedChildren.map((child) => `"${child.name}"`).join(', ')
          )
        }
        return { verb: moved ? 'move' : 'resize', reason: violations.join(' and ') }
      }
      return null
    },
    []
  )

  // The same rules, phrased for the live drag preview (shown before release).
  const previewEventDragViolation = useCallback((event: Event, newTimestamp: Date) => {
    const reason = eventMoveViolation(event, newTimestamp)
    return reason ? `Will be refused: ${reason}` : null
  }, [eventMoveViolation])

  const previewArcResizeViolation = useCallback((arc: Arc, newBounds: { start: Date; end: Date }) => {
    const violation = arcResizeViolation(arc, newBounds)
    return violation ? `Will be refused: ${violation.reason}` : null
  }, [arcResizeViolation])

  /**
   * Persist an event's new time. `restored` is how much of the new time is
   * known: a drag puts the event at a day (none), a month or a year, and
   * undoing it restores the one the event was dated to.
   */
  const writeEventTime = useCallback(async (event: Event, newTimestamp: Date, restored?: DatePeriod) => {
    // The precision goes with the time: a month an event was dated to no
    // longer applies once it is dragged to an exact instant (left in place it
    // would show the move as "May 1871"). Metadata is sent only when that
    // changes, and then whole, as the API replaces it.
    // (Its calendar, the one a month or year was given in, goes with it.)
    const { datePrecision, dateCalendar, ...rest } = event.metadata ?? {}
    const next: DatePeriod = restored?.datePrecision
      ? { datePrecision: restored.datePrecision, ...(restored.dateCalendar ? { dateCalendar: restored.dateCalendar } : {}) }
      : {}
    // An undo restoring a month always says so: the copy of the event held
    // here can be the one from before the move (an offline queue, a refetch
    // still on its way), and would read as nothing to change.
    const changed = next.datePrecision !== undefined || datePrecision !== next.datePrecision || dateCalendar !== next.dateCalendar
    const metadata = changed ? { ...rest, ...next } : undefined
    return updateEventMutation.mutateAsync({
      id: event.id,
      ...inGraph,
      data: { timestamp: newTimestamp.toISOString(), ...(metadata ? { metadata } : {}) },
      ...(metadata ? { metadataPatch: { datePrecision: next.datePrecision, dateCalendar: next.dateCalendar } } : {}),
    })
  }, [updateEventMutation, inGraph])

  /** Says why a move was refused: once for a key held against what stops it. */
  const refusedMoveRef = useRef<{ id: string; at: number } | null>(null)
  const refuseMove = useCallback((id: string, message: string) => {
    const at = Date.now()
    const said = refusedMoveRef.current
    refusedMoveRef.current = { id, at }
    if (said?.id === id && at - said.at <= RUN_GAP_MS) return
    addError({ type: 'validation', message })
  }, [addError])

  const writeArcBounds = useCallback(async (arc: Arc, bounds: { start: Date; end: Date }) => {
    return updateArcMutation.mutateAsync({
      id: arc.id,
      ...inGraph,
      data: { start_time: bounds.start.toISOString(), end_time: bounds.end.toISOString() },
    })
  }, [updateArcMutation, inGraph])

  // Deleting an event ends with "Deleted … · Undo" in the status line below.
  const deleteEventUndoably = useUndoableEventDelete(recordEdit, recorded.queued)
  // ⌘Z on Apple platforms, Ctrl+Z elsewhere (the handler accepts both).
  const editKeys = useMemo(() => editShortcutLabels(), [])
  // A delete under way, held here: a second click on the button lands before
  // the first has re-rendered anything, and sent the request twice (#179).
  const deletingRef = useRef(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const deleteOnce = useCallback(async (run: () => Promise<void>) => {
    if (deletingRef.current) return
    deletingRef.current = true
    setIsDeleting(true)
    try {
      await run()
    } finally {
      deletingRef.current = false
      setIsDeleting(false)
    }
  }, [])
  const deleteArcUndoably = useCallback(async (arc: Arc) => {
    const now = fetchedArcsRef.current.find((a) => a.id === arc.id) ?? arc
    const outcome = await deleteArcMutation.mutateAsync({ id: arc.id, ...inGraph })
    if (outcome?.delivery === 'queued') recorded.queued(`delete the arc "${now.name}"`, outcome)
    else recorded.arcDeleted(now, outcome?.value)
  }, [deleteArcMutation, recorded, inGraph])

  /**
   * How undoing a move writes it back. It puts back a state the graph was in,
   * so the rules a drag is held to are not asked again (an event dragged into
   * an arc could otherwise never go back out); what the server refuses stands
   * aside. An entry recorded before the view was remounted for another calendar
   * (it keeps the history) reaches this, refreshed on every render, not the
   * replaced view's frozen data.
   */
  const writers = {
    event: (current: Event, to: EventMoment) => writeEventTime(current, toInstant(to.timestamp), to as DatePeriod),
    arc: (current: Arc, to: ArcBounds) => writeArcBounds(current, { start: toInstant(to.start_time), end: toInstant(to.end_time) }),
    events: fetchedEventsRef,
    arcs: fetchedArcsRef,
  }
  const moving = useKeptRef('timeline.moving', activeGraphId, writers)
  moving.current = writers

  // The server's copies, to see a change someone else makes during a run of moves.
  const servedEventsRef = useRef(servedEvents)
  servedEventsRef.current = servedEvents
  const servedArcsRef = useRef(servedArcs)
  servedArcsRef.current = servedArcs
  // Another graph or view: what is left of a run of moves is saved now.
  useEffect(() => () => void endMoveRuns(activeGraphId), [activeGraphId])

  /** Puts what a run of moves has saved in the history: in the place of what it had saved before, and nowhere if it ended where it began. */
  const recordRun = useCallback((entry: EditHistoryEntry | null, previous: unknown): EditHistoryEntry | undefined => {
    if (previous) amendEdit(previous as EditHistoryEntry, entry)
    else if (entry) recordEdit(entry)
    return entry ?? undefined
  }, [amendEdit, recordEdit])

  const handleEventDrag = useCallback(async (event: Event, newTimestamp: Date, precision: DatePrecision = 'day') => {
    const reason = eventMoveViolation(event, newTimestamp)
    if (reason) {
      refuseMove(event.id, `Cannot move "${event.description}" ${reason}. The event was left unchanged.`)
      return
    }
    // In a world, a month or a year is one of the calendar the axis is in.
    const calendar = getActiveCalendar()
    const from: EventMoment = { timestamp: event.timestamp, datePrecision: event.metadata?.datePrecision, dateCalendar: event.metadata?.dateCalendar }
    const to: EventMoment = {
      timestamp: newTimestamp.toISOString(),
      ...(precision === 'day' ? {} : { datePrecision: precision, ...(calendar ? { dateCalendar: calendar.primary } : {}) }),
    }
    const entityKey = `event:${event.id}`
    const patchTo = (moment: EventMoment) => toMetadataPatch({ datePrecision: moment.datePrecision, dateCalendar: moment.dateCalendar })
    const isDated = (moment: EventMoment) => moment.datePrecision !== undefined || moment.dateCalendar !== undefined
    await moveInRun<EventMoment>(
      {
        graphId: activeGraphId,
        entityKey,
        same: (a, b) => compareInstants(toInstant(a.timestamp), toInstant(b.timestamp)) === 0 && a.datePrecision === b.datePrecision,
        laid: (moment) => ({ body: { timestamp: moment.timestamp }, metadataPatch: patchTo(moment) }),
        // From what the run has saved, not from what is drawn: a write before this one may have failed.
        send: (saved, moment) =>
          writeEventTime(
            { ...event, metadata: { ...event.metadata, datePrecision: saved.datePrecision, dateCalendar: saved.dateCalendar } },
            toInstant(moment.timestamp),
            moment as DatePeriod
          ),
        request: (saved, moment) => ({
          method: 'PUT',
          url: `/events/${event.id}`,
          body: { timestamp: moment.timestamp },
          ...(isDated(saved) || isDated(moment) ? { metadataPatch: patchTo(moment) } : {}),
          entityKey,
          graphId: activeGraphId,
          label: event.description,
        }),
        read: () => {
          const held = servedEventsRef.current.find((e) => e.id === event.id)
          return held && { timestamp: held.timestamp, datePrecision: held.metadata?.datePrecision, dateCalendar: held.metadata?.dateCalendar }
        },
        saved: (part, previous) => {
          const by: MovedBy<Event, EventMoment> = {
            outcome: part.outcome,
            copy: () => moving.current.events.current.find((e) => e.id === event.id),
            write: (current, moment) => moving.current.event(current, moment),
          }
          // Written when shown, in the calendar shown then (a world's viewer may switch).
          const description = () => `moved "${event.description}" to ${formatHistoricalDateAt(part.to.timestamp, datePrecisionOf({ datePrecision: part.to.datePrecision }))}`
          const back = compareInstants(toInstant(part.from.timestamp), toInstant(part.to.timestamp)) === 0 && part.from.datePrecision === part.to.datePrecision
          return recordRun(back ? null : eventMoved({ graphId: activeGraphId }, event, part.from, part.to, description, by), previous)
        },
        failed: (error) => reportApiError(`Failed to move "${event.description}"`, error),
      },
      from,
      to
    )
  }, [eventMoveViolation, refuseMove, writeEventTime, recordRun, moving, activeGraphId])

  const handleArcResize = useCallback(async (arc: Arc, newBounds: { start: Date; end: Date }) => {
    const violation = arcResizeViolation(arc, newBounds)
    if (violation) {
      refuseMove(arc.id, `Cannot ${violation.verb} "${arc.name}": ${violation.reason}. The arc was left unchanged.`)
      return
    }
    const boundsOf = (bounds: ArcBounds) => ({ start: toInstant(bounds.start_time), end: toInstant(bounds.end_time) })
    const same = (a: ArcBounds, b: ArcBounds) => {
      const [one, other] = [boundsOf(a), boundsOf(b)]
      return compareInstants(one.start, other.start) === 0 && compareInstants(one.end, other.end) === 0
    }
    const entityKey = `arc:${arc.id}`
    await moveInRun<ArcBounds>(
      {
        graphId: activeGraphId,
        entityKey,
        same,
        laid: (bounds) => ({ body: bounds }),
        send: (_saved, bounds) => writeArcBounds(arc, boundsOf(bounds)),
        request: (_saved, bounds) => ({ method: 'PUT', url: `/arcs/${arc.id}`, body: bounds, entityKey, graphId: activeGraphId, label: arc.name }),
        read: () => {
          const held = servedArcsRef.current.find((a) => a.id === arc.id)
          return held && { start_time: held.start_time, end_time: held.end_time }
        },
        saved: (part, previous) => {
          const by: MovedBy<Arc, ArcBounds> = {
            outcome: part.outcome,
            copy: () => moving.current.arcs.current.find((a) => a.id === arc.id),
            write: (current, bounds) => moving.current.arc(current, bounds),
          }
          const verb = movesWhole({ ...arc, ...part.from }, boundsOf(part.to)) ? 'moved' : 'resized'
          const description = () => `${verb} "${arc.name}" to ${formatHistoricalTimestamp(part.to.start_time)} – ${formatHistoricalEnd(part.to.end_time)}`
          return recordRun(same(part.from, part.to) ? null : arcMoved({ graphId: activeGraphId }, arc, part.from, part.to, description, by), previous)
        },
        failed: (error) => reportApiError(`Failed to resize "${arc.name}"`, error),
      },
      { start_time: arc.start_time, end_time: arc.end_time },
      { start_time: newBounds.start.toISOString(), end_time: newBounds.end.toISOString() }
    )
  }, [arcResizeViolation, refuseMove, writeArcBounds, recordRun, moving, activeGraphId])

  // Context menu handlers
  const handleEventContextMenu = useCallback((event: Event, position: { x: number; y: number }) => {
    setContextMenu({ type: 'event', item: event, position })
  }, [])

  const handleArcContextMenu = useCallback((arc: Arc, position: { x: number; y: number }) => {
    setContextMenu({ type: 'arc', item: arc, position })
  }, [])

  const handleContextMenuClose = useCallback(() => {
    setContextMenu(null)
  }, [])

  /**
   * Persist an event's arc assignment.
   *
   * The association lives in the event's `metadata.arcId` -- the same key the
   * CLI writes and the exporter reads. Passing `null` clears it.
   */
  const handleAssignToArc = useCallback(async (eventId: string, arcId: string | null) => {
    const target = assignmentTarget
    if (!target) return

    // The event as it is *now*, not as it was when the menu opened. A PUT
    // replaces the whole metadata object, so merging a snapshot would drop
    // anything another writer added while the modal was open.
    const latest = fetchedEvents.find((event) => event.id === eventId) ?? target

    const metadata: Record<string, unknown> = { ...(latest.metadata ?? {}) }
    if (arcId) {
      metadata.arcId = arcId
    } else {
      delete metadata.arcId
    }

    const outcome = await updateEventMutation.mutateAsync({
      id: eventId,
      ...inGraph,
      data: { metadata },
      metadataPatch: { arcId: arcId ?? undefined },
    })
    const arcName = arcId ? fetchedArcs.find((arc) => arc.id === arcId)?.name : null
    const what = arcName ? `assigned "${latest.description}" to the arc "${arcName}"` : `took "${latest.description}" out of its arc`
    if (outcome?.delivery === 'queued') recorded.queued(what, outcome)
    else recorded.eventEdited(latest, { ...latest, metadata }, what)
    setAssignmentTarget(null)
  }, [assignmentTarget, fetchedEvents, fetchedArcs, updateEventMutation, recorded, inGraph])

  /** Opens the edit form on the server's copy: the form lays the edits that wait over it. */
  const openEditor = useCallback((type: 'event' | 'arc', id: string, shown: Event | Arc) => {
    const served: Array<Event | Arc> = type === 'event' ? servedEvents : servedArcs
    setEditModal({ type, item: served.find((item) => item.id === id) ?? shown } as EditModalState)
  }, [servedEvents, servedArcs])

  // Edit action from context menu
  const handleEdit = useCallback(() => {
    if (contextMenu) {
      openEditor(contextMenu.type, contextMenu.item.id, contextMenu.item)
      setContextMenu(null)
    }
  }, [contextMenu, openEditor])

  const closeAssignment = useCallback(() => setAssignmentTarget(null), [])

  // "Assign to arc" action from the event context menu
  const handleAssignRequest = useCallback(() => {
    if (contextMenu?.type === 'event') {
      setAssignmentTarget(contextMenu.item)
      setContextMenu(null)
    }
  }, [contextMenu])

  // "Branch from this event" from the event context menu
  const handleBranchRequest = useCallback(() => {
    if (contextMenu?.type === 'event') {
      setBranchFromEvent(contextMenu.item)
      setContextMenu(null)
    }
  }, [contextMenu])

  // "Add cause" / "Add effect", from the menu and the inspector
  const [linking, setLinking] = useState<{ event: Event; direction: LinkDirection } | null>(null)
  const handleLinkRequest = useCallback((direction: LinkDirection) => {
    if (contextMenu?.type === 'event') {
      setLinking({ event: contextMenu.item, direction })
      setContextMenu(null)
    }
  }, [contextMenu])

  // "Zoom to this event", which separates it from the ones around it
  const [zoomTo, setZoomTo] = useState<{ eventId: string; token: number } | null>(null)
  const handleZoomRequest = useCallback(() => {
    if (contextMenu?.type === 'event') {
      const { id } = contextMenu.item
      setZoomTo((last) => ({ eventId: id, token: (last?.token ?? 0) + 1 }))
      setContextMenu(null)
    }
  }, [contextMenu])

  // Delete action from context menu
  const handleDeleteRequest = useCallback(() => {
    if (contextMenu) {
      setDeleteConfirm({ type: contextMenu.type, item: contextMenu.item })
      setContextMenu(null)
    }
  }, [contextMenu])

  // Confirm delete
  const handleDeleteConfirm = useCallback(async () => {
    if (!deleteConfirm) return

    await deleteOnce(async () => {
    try {
      if (deleteConfirm.type === 'event') {
        await deleteEventUndoably(deleteConfirm.item as Event, relationships, fetchedEvents, activeGraphId)
      } else {
        await deleteArcUndoably(deleteConfirm.item as Arc)
      }
      setDeleteConfirm(null)
      // Clear selection if deleted item was selected
      if (deleteConfirm.type === 'event' && selectedEvent?.id === deleteConfirm.item.id) {
        setSelectedEvent(null)
      } else if (deleteConfirm.type === 'arc' && selectedArc?.id === deleteConfirm.item.id) {
        setSelectedArc(null)
      }
    } catch (error) {
      reportApiError(`Failed to delete ${deleteConfirm.type}`, error)
    }
    })
  }, [deleteConfirm, deleteOnce, deleteEventUndoably, relationships, fetchedEvents, deleteArcUndoably, selectedEvent, selectedArc, setSelectedEvent, setSelectedArc, activeGraphId])

  // Cancel delete
  const handleDeleteCancel = useCallback(() => {
    setDeleteConfirm(null)
  }, [])

  // Save event changes. A failure is the form's to say, here and below: it stays open.
  const handleEventSave = useCallback(async (updates: Partial<Event>, extras?: EventSaveExtras) => {
    if (editModal?.type === 'event') {
      const before = fetchedEvents.find((event) => event.id === editModal.item.id) ?? (editModal.item as Event)
      const outcome = await updateEventMutation.mutateAsync({
        id: editModal.item.id,
        ...inGraph,
        data: updates,
        ...(extras?.metadataPatch ? { metadataPatch: extras.metadataPatch } : {}),
      })
      if (outcome?.delivery === 'queued') recorded.queued(`edit "${before.description}"`, outcome)
      else recorded.eventEdited(before, { ...before, ...updates })
      setEditModal(null)
    }
  }, [editModal, fetchedEvents, updateEventMutation, recorded, inGraph])

  // Delete event from modal
  const handleEventDelete = useCallback(async () => {
    if (editModal?.type === 'event') {
      const now = fetchedEvents.find((event) => event.id === editModal.item.id) ?? (editModal.item as Event)
      await deleteEventUndoably(now, relationships, fetchedEvents, activeGraphId)
      setEditModal(null)
      if (selectedEvent?.id === editModal.item.id) {
        setSelectedEvent(null)
      }
    }
  }, [editModal, deleteEventUndoably, relationships, fetchedEvents, selectedEvent, setSelectedEvent, activeGraphId])

  /** The arc in the panel as it is now, with its edits not sent yet, as the panel shows it. */
  const editedArcNow = useCallback((edited: Arc): Arc => {
    const now = fetchedArcsRef.current.find((a) => a.id === edited.id) ?? edited
    return withQueuedEdits(now, queuedEditsOf(`arc:${edited.id}`, activeGraphId))
  }, [activeGraphId])

  /**
   * Why the arc being edited in the panel cannot take the edges changed in
   * it, or null: the rule a drag or a resize is judged by (arcResizeViolation),
   * so the panel cannot accept what the canvas refuses. Judged against the arc
   * as it is now; an edge the panel did not change keeps its current time.
   * Under the parent chosen in the panel: the parent it is leaving no longer
   * holds it (the panel judges the new one, see parentArcRefusal).
   */
  const editedArcBoundsViolation = useCallback((changed: { start?: Date; end?: Date }, parentArcId: string | null): string | null => {
    if (editModal?.type !== 'arc') return null
    const arc = editedArcNow(editModal.item as Arc)
    return arcResizeViolation({ ...arc, parent_arc_id: parentArcId }, {
      start: changed.start ?? toInstant(arc.start_time),
      end: changed.end ?? toInstant(arc.end_time),
    })?.reason ?? null
  }, [editModal, arcResizeViolation, editedArcNow])

  // Save arc changes. The panel sends only the fields that were changed, so a
  // rename or resize made meanwhile (a drag, a live update) is not written over.
  const handleArcSave = useCallback(async (updates: UpdateArcRequest) => {
    if (editModal?.type !== 'arc') return
    // Judged against the arc as it is now; the edge not changed keeps its time.
    const arc = editedArcNow(editModal.item as Arc)
    const parentArcId = updates.parent_arc_id !== undefined ? updates.parent_arc_id : arc.parent_arc_id
    const bounds = {
      start: toInstant(updates.start_time ?? arc.start_time),
      end: toInstant(updates.end_time ?? arc.end_time),
    }
    if (updates.start_time !== undefined || updates.end_time !== undefined) {
      const violation = arcResizeViolation({ ...arc, parent_arc_id: parentArcId }, bounds)
      if (violation) {
        // Thrown so the panel stays open with the user's edits, and says why.
        throw new ArcEditRefused(`Cannot ${violation.verb} "${arc.name}": ${violation.reason}. The arc was left unchanged.`)
      }
    }
    // A new parent must hold the arc, as a drag keeps it inside the one it has.
    if (updates.parent_arc_id !== undefined) {
      const reason = parentArcRefusal(arc.id, updates.parent_arc_id, bounds, fetchedArcsRef.current)
      if (reason) {
        throw new ArcEditRefused(`Cannot move "${arc.name}" under that parent: ${reason}. The arc was left unchanged.`)
      }
    }
    const outcome = await updateArcMutation.mutateAsync({
      id: editModal.item.id,
      ...inGraph,
      data: updates
    })
    if (outcome?.delivery === 'queued') recorded.queued(`edit the arc "${arc.name}"`, outcome)
    else recorded.arcEdited(arc, { ...arc, ...updates })
    setEditModal(null)
  }, [editModal, updateArcMutation, arcResizeViolation, recorded, inGraph, editedArcNow])

  // Delete arc from modal
  const handleArcDelete = useCallback(async () => {
    if (editModal?.type === 'arc') {
      await deleteArcUndoably(editModal.item as Arc)
      setEditModal(null)
      if (selectedArc?.id === editModal.item.id) {
        setSelectedArc(null)
      }
      // The panel gives focus back to what opened it, the arc's mark or the
      // inspector's Edit, which went with the arc: focus fell to <body>. It
      // goes to the timeline instead, once the panel has closed.
      setTimeout(() => {
        const active = document.activeElement
        if (active && active !== document.body) return
        containerRef.current?.querySelector<HTMLElement>('[data-timeline-canvas]')?.focus({ preventScroll: true })
      }, 0)
    }
  }, [editModal, deleteArcUndoably, selectedArc, setSelectedArc])

  // Close edit modal
  const handleEditModalClose = useCallback(() => {
    setEditModal(null)
  }, [])

  const editedArcId = editModal?.type === 'arc' ? editModal.item.id : null
  // The panel follows the server's copy of the arc it edits (see openEditor) and judges it among the others as drawn.
  const panelArcs = useMemo(
    () => (editedArcId === null ? fetchedArcs : fetchedArcs.map((arc) => (arc.id === editedArcId ? servedArcs.find((a) => a.id === arc.id) ?? arc : arc))),
    [editedArcId, fetchedArcs, servedArcs]
  )

  /**
   * The events and child arcs of the arc being edited.
   *
   * The panel lists both, and warns that deleting an arc moves its children
   * up a level. Its time range is judged by `editedArcBoundsViolation`.
   */
  const editModalArcContents = useMemo(() => {
    if (editModal?.type !== 'arc') {
      return { containedEvents: [], childArcs: [] }
    }

    const arcId = editModal.item.id
    const arc = fetchedArcs.find((a) => a.id === arcId) ?? (editModal.item as Arc)
    // Contained by time, as a drag judges it (findContainedEvents), and from
    // `fetchedEvents`, not the filtered list: the drag checks every event.
    return {
      containedEvents: findContainedEvents(arc, fetchedEvents),
      childArcs: fetchedArcs.filter((child) => child.parent_arc_id === arcId),
    }
  }, [editModal, fetchedEvents, fetchedArcs])

  if (shownFailure && !eventsLoading && !arcsLoading) {
    return (
      <div className="space-y-6">
        <div className="bg-card border border-line rounded-lg shadow-sm p-6">
          <ViewLoadError
            what={shownFailure.what}
            error={shownFailure.error}
            onRetry={retryLoad}
            isRetrying={eventsQuery.isFetching || arcsQuery.isFetching}
          />
        </div>
      </div>
    )
  }

  if (eventsLoading || arcsLoading) {
    return (
      <div className="space-y-6">
        <div className="bg-card border border-line rounded-lg shadow-sm p-6" aria-busy="true">
          <span className="sr-only">Loading the timeline</span>
          <div className="animate-pulse">
            <div className="h-8 bg-subtle rounded w-1/4 mb-4"></div>
            <div className="h-96 bg-subtle rounded"></div>
          </div>
          {loadIsSlow && <SlowLoadNotice onRetry={retryLoad} />}
        </div>
      </div>
    )
  }

  // An event's links go with it, so the confirmation says how many.
  const linksOf = (id: string) => relationships.filter((r) => r.cause_event_id === id || r.effect_event_id === id).length
  const deleteConfirmLinks = deleteConfirm?.type === 'event' ? linksOf(deleteConfirm.item.id) : 0
  // Its events outlive an arc. Their number is known only where every event is loaded.
  const deleteConfirmArcEventCount =
    deleteConfirm?.type === 'arc' && !timelineEvents.largerThanPage
      ? findContainedEvents(deleteConfirm.item as Arc, fetchedEvents).length
      : null
  const deleteConfirmArcEvents =
    deleteConfirmArcEventCount === null || deleteConfirmArcEventCount === 0
      ? 'No event is deleted with it.'
      : deleteConfirmArcEventCount === 1
      ? 'Its 1 event stays on the timeline.'
      : `Its ${deleteConfirmArcEventCount} events stay on the timeline.`
  const deleteConfirmName = deleteConfirm
    ? deleteConfirm.type === 'event'
      ? (deleteConfirm.item as Event).description
      : (deleteConfirm.item as Arc).name
    : ''

  const deletedParent = baselineGhost.branch?.deletedParent
  const hasInspector = Boolean((inspectedEvent && inspector) || inspectedArc)
  // The sheet covers the status line under the canvas, and its Undo: it shows them then.
  // What is drawn is only what is loaded, and the server did not say more.
  const notSearched = timelineEvents.overviewUnanswered && (
    <NotSearched
      why={timelineEvents.overviewUnanswered}
      searched={timelineEvents.filteredByServer}
      noMatches={events.length === 0}
      error={timelineEvents.overviewError}
      onRetry={() => void timelineEvents.retryOverview()}
      className="rounded-md border border-line bg-subtle px-3 py-2"
    />
  )
  const statusInSheet = hasInspector && inspectorIsSheet
  // With the filter panel open as well, an empty rail squeezed the canvas to a
  // third of the window: then the rail appears only for a selection.
  const reserveRail = hasInspector || !filterPanelOpen

  return (
    // The bottom padding is the docked sheet's height (set by
    // useRevealSelectionAboveSheet), so a mark can be scrolled above it.
    <div className="space-y-6 max-lg:pb-[var(--inspector-sheet-h,0px)]">
      {/* One inspector placement for every lens: a rail beside the canvas from
          xl (as in the causal graph). The rail is always there at that width,
          so selecting an event never re-measures the canvas and moves its
          labels; with nothing selected it says what selection does. */}
      <div className={`${reserveRail ? 'xl:grid xl:grid-cols-[minmax(0,1fr)_20rem] xl:items-start xl:gap-6' : ''} ${hasInspector ? 'docked:grid docked:grid-cols-[minmax(0,1fr)_16rem] docked:items-start docked:gap-3' : ''}`}>
      <div ref={containerRef} className="bg-card border border-line rounded-lg shadow-sm p-6">
        {/* The breadcrumb and the navigation already name the view, so its
            heading is for the document outline only, and the canvas starts
            at the top of the card. */}
        <h2 className="sr-only">Timeline</h2>
        {linksFailure && (
          <LoadFailed
            what="this graph’s causal links, so none are drawn"
            error={linksFailure.error}
            onRetry={linksFailure.onRetry}
            isRetrying={linksFailure.isRetrying}
            className="mb-3"
          />
        )}
        <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-1 mb-2 empty:hidden">
          {deletedParent && (
            <p className="text-sm text-ink-secondary" data-testid="branch-context">
              {deletedParentText(deletedParent)}
              {deletedParent.restorable && '. It can be restored from Deleted in the Graph Manager.'}
            </p>
          )}
          {!deletedParent && baselineGhost.branch && baselineGhost.baseline && <div className="min-w-0">
            {/* On a branch: which baseline it came from and where it departs,
                with the full comparison one click away. */}
            {baselineGhost.branch && baselineGhost.baseline && (
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink-secondary" data-testid="branch-context">
                <svg className="h-4 w-4 shrink-0 text-divergence" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                  <circle cx="6" cy="5" r="2" />
                  <circle cx="6" cy="19" r="2" />
                  <circle cx="18" cy="9" r="2" />
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 7v10M18 11c0 4-6 3-11.2 6.4" />
                </svg>
                <span>
                  Branch of <span className="font-medium text-ink">{baselineGhost.baseline.name}</span>
                  {' · '}
                  {baselineGhost.pointOfDivergence ? (
                    <>
                      diverges{' '}
                      <span className="font-mono-code text-ink">
                        {formatDivergenceDate(baselineGhost.pointOfDivergence)}
                      </span>
                    </>
                  ) : (
                    { known: 'no changes from it yet', loading: 'comparing the two…', failed: 'where it departs could not be read' }[baselineGhost.divergenceState]
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => setShowBranchComparison(true)}
                  className="rounded-sm font-medium text-ink underline decoration-divergence/60 underline-offset-2 hover:decoration-divergence focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-selected"
                >
                  Compare branches
                </button>
              </p>
            )}
            {baselineGhost.unreadableAtStart > 0 && (
              <p className="mt-1 text-sm text-ink-secondary" role="status">
                {unreadableStartNote(baselineGhost.unreadableAtStart)}
              </p>
            )}
          </div>}
        </div>

        {fetchedEvents.length === 0 && fetchedArcs.length === 0 ? (
          <EmptyGraphState kind="empty" />
        ) : events.length === 0 && arcs.length === 0 && filtersActive ? (
          searchingServer ? (
            <div className="mx-auto max-w-prose py-12 text-center" role="status" aria-busy="true" data-testid="timeline-searching">
              <p className="text-sm text-ink-secondary">Searching the whole graph for events that match the filters…</p>
            </div>
          ) : notSearched ? (
            <div className="mx-auto max-w-prose py-12">{notSearched}</div>
          ) : (
            <EmptyGraphState kind="filtered" onClearFilters={clearFilters} />
          )
        ) : (
        <>
        {notSearched && !searchingServer && <div className="mb-3">{notSearched}</div>}
        <div className="mb-2">
          <Timeline
            // A dialog open here holds back the views' remount for another calendar; the canvas is drawn in it at once.
            key={drawnIn}
            events={events}
            arcs={arcs}
            ghost={ghost}
            branchMarks={branchMarks}
            pressures={visiblePressures}
            showPressureIndicators={visualConfig.showIndicators}
            highlightedEventIds={highlightedEventIds}
            selectedEventId={selectedEvent?.id ?? null}
            selectedArcId={selectedArcId}
            onPressureSelect={handlePressureSelect}
            width={dimensions.width}
            widthMeasured={widthMeasured}
            height={dynamicHeight}
            fitToViewTrigger={sessionData.viewportState.timeline.fitToViewTrigger}
            viewKey={activeGraphId ?? undefined}
            filterKey={shownFilterKey}
            zoomTo={zoomTo}
            onEventSelect={handleEventSelect}
            onArcSelect={handleArcSelect}
            onEventCreate={editEvents.allowed ? handleEventCreate : undefined}
            onArcCreate={editArcs.allowed ? handleArcCreateFromRange : undefined}
            onTimeRangeChange={handleVisibleRangeChange}
            onEventDrag={editEvents.allowed ? handleEventDrag : undefined}
            onArcResize={editArcs.allowed ? handleArcResize : undefined}
            getEventDragViolation={previewEventDragViolation}
            getArcResizeViolation={previewArcResizeViolation}
            onEventContextMenu={handleEventContextMenu}
            onArcContextMenu={handleArcContextMenu}
            links={timelineLinks}
            periods={countsApply ? timelineEvents.periods : null}
            searched={activeFilters.searchQuery.trim() !== ''}
            onDrawnAsChange={setDrawnAs}
          />
        </div>

        {/* What the marks and links mean, and the gestures. The gestures are
            pointer-only, so a touch screen is not told to double-click. */}
        <TimelineLegend
          counts={{ events: events.length, arcs: arcs.length, links: timelineLinks.length }}
          // A larger graph's counts are said by its coverage line.
          totals={filtersActive && !timelineEvents.largerThanPage ? { events: fetchedEvents.length, arcs: fetchedArcs.length } : undefined}
          hasLinks={timelineLinks.length > 0}
          isTracing={Boolean(selectedEvent)}
          undoKey={editKeys.undo}
          coverage={timelineEvents.coverage}
          totalLinks={graphLinks.length}
          drawnAs={drawnAs}
          unloadedDrawn={countsApply && timelineEvents.periods !== null}
          unanswered={online ? timelineEvents.windowUnanswered : 'offline'}
          confidenceFiltered={activeFilters.confidenceThreshold > 0}
          pressureTypes={legendPressureTypes}
          hasSuggestedPressures={visualConfig.showIndicators && visiblePressures.some((pressure) => !isKept(pressure))}
          hasSharedPressures={pressuresShareAnArc}
          linkTypes={legendLinkTypes}
          tiers={legendTiers}
        />
        {branchDivergences.length > 0 && (
          <div className="-mt-2 mb-4 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-ink-secondary">
            <span className="text-ink-muted">Branches from this history</span>
            <ul className="flex flex-wrap items-center gap-x-4 gap-y-1.5" aria-label="Branches from this history">
              {branchDivergences.map(({ branch, label, point, unreadableAtStart, state }) => (
                <li key={branch.id} className="inline-flex flex-wrap items-center gap-1.5">
                  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" className="shrink-0">
                    <path d="M6 1.5 L10.5 6 L6 10.5 L1.5 6 Z" fill="var(--surface-card)" stroke="var(--accent-divergence)" strokeWidth="1.75" />
                  </svg>
                  <span className="font-medium text-ink">{label}</span>
                  <span className="font-mono-code text-ink-muted">
                    {point
                      ? `diverges ${formatDivergenceDate(point)}`
                      : { known: 'not diverged yet', loading: 'comparing…', failed: 'could not be compared' }[state]}
                  </span>
                  <button
                    type="button"
                    onClick={() => openGraph(branch.id)}
                    disabled={isOpeningGraph}
                    className="rounded-sm font-medium text-baseline underline underline-offset-2 hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected disabled:cursor-wait disabled:opacity-60"
                    aria-label={`Open the branch ${branch.name}`}
                  >
                    Open
                  </button>
                  {unreadableAtStart > 0 && <span>{unreadableStartNote(unreadableAtStart)}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
        </>
        )}

        {!statusInSheet && <EditStatusBar history={editHistory} className="mb-4" />}

        {/* The pressure exploration: the detail modal, the evidence highlighting
            and the confidence tracker all live inside it. A section of this
            card (rule-separated), closed to its summary line by default so the
            timeline stays the subject of the view. */}
        <PressureExploration
          arcs={arcs}
          events={events}
          scopeToEvents={filtersActive}
          onEventHighlight={handlePressureEvidenceHighlight}
          onEventSelect={handleEventSelect}
          className="mt-6 border-t border-line pt-5"
        />
      </div>

      {/* The inspector: under the canvas below xl, a bottom sheet over the page
          on a phone (so the traced ripple stays in view; it used to scroll the
          page down to an inspector under the legend), a rail from xl. */}
      {hasInspector ? (
        <aside
          aria-label="Selection"
          className="@container mt-6 rounded-lg border border-line bg-card p-5 shadow-sm xl:sticky xl:top-[calc(var(--app-header-h,0px)+1.5rem)] xl:mt-0 xl:max-h-[calc(100dvh-var(--app-header-h,0px)-3rem)] xl:overflow-y-auto sheet:fixed sheet:inset-x-0 sheet:bottom-[calc(3.5rem+env(safe-area-inset-bottom,0px))] sheet:z-30 sheet:mt-0 sheet:max-h-[55dvh] sheet:overflow-y-auto sheet:rounded-b-none sheet:shadow-xl docked:sticky docked:top-2 docked:mt-0 docked:max-h-[calc(100dvh-4.5rem)] docked:overflow-y-auto docked:p-3"
        >
          <button
            type="button"
            onClick={() => {
              setSelectedEvent(null)
              setSelectedArc(null)
            }}
            aria-label="Close the inspector (Esc)"
            title="Close (Esc)"
            className="float-right -mr-1 -mt-1 inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-muted hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected lg:hidden"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
          {statusInSheet && <EditStatusBar history={editHistory} inSheet className="mb-4" />}
      <section aria-label="Selection inspector" className="text-ink [overflow-wrap:anywhere]">
        {eventMissing && (
          <EventLiveValues eventId={inspectedEvent.id} graphId={activeGraphId} onDeleted={() => setDeletedEventId(inspectedEvent.id)} />
        )}
        {inspectedWasDeleted && (
          <p
            ref={deletedNotice}
            tabIndex={-1}
            data-testid="deleted-elsewhere"
            className="mb-4 rounded-md border border-line border-l-4 border-l-warning bg-subtle px-3 py-2 text-sm text-ink"
          >
            This {eventDeleted ? 'event' : 'arc'} was deleted elsewhere. It is shown as it was.
          </p>
        )}
        {inspectedEvent && inspector && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-display text-xl font-semibold text-ink">Selected event</h3>
              {!eventDeleted && <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => openEditor('event', inspectedEvent.id, inspectedEvent)}
                  {...gated(editEvents)}
                  className="px-2.5 py-1 text-xs font-medium rounded-md border border-line bg-card text-ink-secondary hover:bg-subtle hover:text-ink"
                >
                  Edit
                </button>
                <button
                  type="button"
                  onClick={() => setAssignmentTarget(inspectedEvent)}
                  {...gated(editEvents)}
                  className="px-2.5 py-1 text-xs font-medium rounded-md border border-line bg-card text-ink-secondary hover:bg-subtle hover:text-ink"
                >
                  Assign to arc
                </button>
                <button
                  type="button"
                  onClick={() => setDeleteConfirm({ type: 'event', item: inspectedEvent })}
                  {...gated(editEvents)}
                  className="px-2.5 py-1 text-xs font-medium rounded-md border border-danger/40 bg-card text-danger hover:bg-danger/10"
                >
                  Delete
                </button>
                {/* The product's core move: fork a what-if at this point of
                    divergence. Amber is the divergence accent. */}
                <button
                  type="button"
                  onClick={() => setBranchFromEvent(inspectedEvent)}
                  {...gated(makeGraphs)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-md border border-divergence/60 bg-card text-ink hover:bg-divergence/10"
                >
                  <svg className="h-3.5 w-3.5 text-divergence" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                    <circle cx="6" cy="5" r="2" />
                    <circle cx="6" cy="19" r="2" />
                    <circle cx="18" cy="9" r="2" />
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 7v10M18 11c0 4-6 3-11.2 6.4" />
                  </svg>
                  Branch from this event
                </button>
              </div>}
            </div>
            <dl className="grid grid-cols-1 @sm:grid-cols-2 @3xl:grid-cols-4 gap-x-6 gap-y-3 text-sm">
              <div className="@sm:col-span-2 @3xl:col-span-4">
                <dt className="text-xs font-medium text-ink-muted">Description</dt>
                <dd className="text-ink">{inspectedEvent.description}</dd>
              </div>
              {/* Each name opens the actor view on it, with this event still selected. */}
              <div>
                <dt className="text-xs font-medium text-ink-muted">Actor</dt>
                <dd className="text-ink"><ActorLink name={inspectedEvent.actor} /></dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-ink-muted">Target</dt>
                <dd className="text-ink"><ActorLink name={inspectedEvent.target} /></dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-ink-muted">Timestamp</dt>
                <dd className="font-mono-code text-ink">{formatEventDate(inspectedEvent)}</dd>
              </div>
              {inspector.confidence !== null && (
                <div>
                  <dt className="text-xs font-medium text-ink-muted">Confidence</dt>
                  <dd className="font-mono-code text-ink" title="0 (doubtful) to 1 (certain)">
                    {inspector.confidence.toFixed(2)}
                  </dd>
                </div>
              )}
              <div className="@sm:col-span-2">
                <dt className="text-xs font-medium text-ink-muted">
                  {inspector.arcs.arcs.length === 1 ? 'Arc' : 'Arcs'}
                  {inspector.arcs.arcs.length > 0 && inspector.arcs.basis === 'date' && (
                    <span className="font-normal"> (by date)</span>
                  )}
                </dt>
                <dd className="text-ink">
                  {inspector.arcs.arcs.length === 0 ? (
                    <span className="text-ink-muted">In no arc</span>
                  ) : (
                    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                      {inspector.arcs.arcs.map((arc, index) => (
                        <span key={arc.id} className="inline-flex items-center gap-1.5">
                          {index > 0 && (
                            <svg className="h-3 w-3 text-ink-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                            </svg>
                          )}
                          <button
                            type="button"
                            onClick={() => handleArcSelect(arc)}
                            className="rounded-sm text-ink underline decoration-line underline-offset-2 hover:decoration-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-selected"
                          >
                            {arc.name}
                          </button>
                        </span>
                      ))}
                    </span>
                  )}
                </dd>
              </div>
              {inspector.source && (
                <div className="@sm:col-span-2">
                  <dt className="text-xs font-medium text-ink-muted">Source</dt>
                  <dd className="text-ink">
                    {inspector.source.url ? (
                      <a
                        href={inspector.source.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="break-words underline decoration-line underline-offset-2 hover:decoration-ink"
                      >
                        {inspector.source.title}
                      </a>
                    ) : (
                      inspector.source.title
                    )}
                    {inspector.source.origin && (
                      <span className="block text-xs text-ink-muted">{inspector.source.origin}</span>
                    )}
                  </dd>
                </div>
              )}
            </dl>
            {!eventDeleted && <EventCausesEffects
              causes={inspector.causes}
              effects={inspector.effects}
              onSelectEvent={handleEventSelect}
              isLoading={relationshipsLoading}
              onAdd={(direction) => setLinking({ event: inspectedEvent, direction })}
              hiddenCauses={inspector.hiddenCauseIds.length}
              hiddenEffects={inspector.hiddenEffectIds.length}
              // Selected by its id, it is fetched and drawn (useTimelineEvents).
              onShowHidden={(direction) => {
                const id = direction === 'cause' ? inspector.hiddenCauseIds[0] : inspector.hiddenEffectIds[0]
                if (!id) return
                setStoreSelectedArcs([])
                setStoreSelectedEvents([id])
              }}
              loadError={linksFailure}
            />}
            {rippleReach > inspector.effects.length && (
              <p className="text-sm text-ink-secondary" data-testid="ripple-reach">
                In all, it sets{' '}
                <span className="font-medium text-ink">
                  {rippleReach} {rippleReach === 1 ? 'event' : 'events'}
                </span>{' '}
                in motion within {RIPPLE_DEPTH} steps, traced on the timeline above.
              </p>
            )}
          </div>
        )}
        {inspectedArc && (
          <div>
            <div className="flex items-center justify-between gap-2 mb-2">
              <h3 className="font-display text-xl font-semibold text-ink">Selected arc</h3>
              {!arcDeleted && <button
                type="button"
                onClick={() => openEditor('arc', inspectedArc.id, inspectedArc)}
                {...gated(editArcs)}
                className="px-2.5 py-1 text-xs font-medium rounded-md border border-line bg-card text-ink-secondary hover:bg-subtle hover:text-ink"
              >
                Edit
              </button>}
            </div>
            <dl className="grid grid-cols-1 @sm:grid-cols-2 gap-x-6 gap-y-2 text-sm">
              <div>
                <dt className="text-xs font-medium text-ink-muted">Name</dt>
                <dd className="text-ink">{inspectedArc.name}</dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-ink-muted">Description</dt>
                <dd className="text-ink">{inspectedArc.description}</dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-ink-muted">Start</dt>
                <dd className="font-mono-code text-ink">{formatHistoricalTimestamp(inspectedArc.start_time)}</dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-ink-muted">End</dt>
                <dd className="font-mono-code text-ink">{formatHistoricalEnd(inspectedArc.end_time)}</dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-ink-muted">Parent arc</dt>
                <dd className="text-ink">
                  {inspectedArcParent ? (
                    <button
                      type="button"
                      onClick={() => handleArcSelect(inspectedArcParent)}
                      className="rounded-sm text-ink underline decoration-line underline-offset-2 hover:decoration-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-selected"
                    >
                      {inspectedArcParent.name}
                    </button>
                  ) : (
                    <span className="text-ink-muted">None (a top-level arc)</span>
                  )}
                </dd>
              </div>
            </dl>
          </div>
        )}
      </section>
        </aside>
      ) : (
        <aside aria-label="Selection" className={`hidden rounded-lg border border-dashed border-line p-5 text-sm text-ink-secondary ${reserveRail ? 'xl:block' : ''}`}>
          <h3 className="font-display text-xl font-semibold text-ink">Nothing selected</h3>
          <p className="mt-2">
            Select an event to see why it is there and to trace what it caused: its ripple stays lit on the
            timeline while the rest fades back.
          </p>
        </aside>
      )}
      </div>

      {/* Context Menu */}
      {contextMenu && (
        <ContextMenu
          isOpen={true}
          title={contextMenu.type === 'event' ? contextMenu.item.description : contextMenu.item.name}
          position={contextMenu.position}
          items={[
            { id: 'edit', label: 'Edit', onClick: handleEdit, ...withheld(contextMenu.type === 'event' ? editEvents : editArcs) },
            // Only an event belongs to an arc; an arc has no such action.
            ...(contextMenu.type === 'event'
              ? [
                  { id: 'add-cause', label: 'Add cause', onClick: () => handleLinkRequest('cause'), ...withheld(editLinks) },
                  { id: 'add-effect', label: 'Add effect', onClick: () => handleLinkRequest('effect'), ...withheld(editLinks) },
                  { id: 'assign', label: 'Assign to arc', onClick: handleAssignRequest, ...withheld(editEvents) },
                  { id: 'zoom', label: 'Zoom to this event', onClick: handleZoomRequest },
                  {
                    id: 'branch',
                    label: 'Branch from this event',
                    onClick: handleBranchRequest,
                    ...withheld(makeGraphs),
                  },
                ]
              : []),
            { id: 'delete', label: 'Delete', onClick: handleDeleteRequest, danger: true, ...withheld(contextMenu.type === 'event' ? editEvents : editArcs) }
          ]}
          onClose={handleContextMenuClose}
        />
      )}

      {/* Delete Confirmation Dialog */}
      {deleteConfirm && (
        <ConfirmDialog
          isOpen={true}
          title={`Delete “${deleteConfirmName}”?`}
          message={
            (deleteConfirm.type === 'arc'
              ? `The arc is removed from this graph. ${deleteConfirmArcEvents} `
              : deleteConfirmLinks > 0
              ? `The event and its ${deleteConfirmLinks} causal ${deleteConfirmLinks === 1 ? 'link' : 'links'} are removed from this graph. `
              : 'The event is removed from this graph. ') +
            `You can undo this straight afterwards, and the graph's Version history keeps the earlier version.`
          }
          graphId={activeGraphId}
          confirmLabel={`Delete ${deleteConfirm.type}`}
          onConfirm={handleDeleteConfirm}
          onCancel={handleDeleteCancel}
          isLoading={isDeleting}
          variant="danger"
        />
      )}

      {/* Arc assignment for a single event, opened from the context menu.
          The current arc is read from the event's metadata, so the modal
          opens on the assignment the event already has. */}
      {assignmentTarget && (
        <EventArcAssignmentDialog
          event={assignmentTarget}
          availableArcs={fetchedArcs}
          currentArcId={
            typeof assignmentTarget.metadata?.arcId === 'string'
              ? assignmentTarget.metadata.arcId
              : null
          }
          graphId={activeGraphId}
          onAssign={handleAssignToArc}
          onCancel={closeAssignment}
        />
      )}

      {/* Event Edit Modal */}
      {editModal?.type === 'event' && (
        <EventDetailModal
          event={editModal.item as Event}
          isOpen={true}
          graphId={activeGraphId}
          linkCount={linksOf(editModal.item.id)}
          onClose={handleEditModalClose}
          onSave={handleEventSave}
          onDelete={handleEventDelete}
        />
      )}

      {/* A cause or an effect for an event that is there already */}
      {linking && (
        <AddLinkDialog
          event={linking.event}
          direction={linking.direction}
          events={fetchedEvents}
          relationships={relationships}
          searchServer={timelineEvents.coverage !== null}
          onClose={() => setLinking(null)}
        />
      )}

      {/* Arc Edit Panel */}
      {editModal?.type === 'arc' && (
        <ArcDetailPanel
          arc={editModal.item as Arc}
          isOpen={true}
          graphId={activeGraphId}
          onClose={handleEditModalClose}
          onSave={handleArcSave}
          onDelete={handleArcDelete}
          containedEvents={editModalArcContents.containedEvents}
          childArcs={editModalArcContents.childArcs}
          arcs={panelArcs}
          arcsAreLoaded={arcsQuery.isSuccess}
          validateTimeRange={editedArcBoundsViolation}
        />
      )}

      {/* Compare branches, from the branch line under the title: this branch
          against the baseline it was forked from. */}
      {showBranchComparison && baselineGhost.branch && baselineGhost.baseline && (
        <BranchComparisonModal
          isOpen={true}
          onClose={() => setShowBranchComparison(false)}
          initialBaselineGraphId={baselineGhost.baseline.id}
          initialCounterfactualGraphId={baselineGhost.branch.id}
        />
      )}

      {/* Branch from this event: fork a counterfactual at the selected point
          of divergence. The dialog renders nothing until it has an event. */}
      <BranchFromEventDialog
        event={branchFromEvent}
        isOpen={branchFromEvent !== null}
        onClose={() => setBranchFromEvent(null)}
      />

      {/* Create Arc panel, opened on the span Shift+drag drew on the canvas */}
      {createArcRange && (
        <ArcDetailPanel
          arc={null}
          isOpen={true}
          graphId={activeGraphId}
          initialRange={createArcRange}
          arcs={fetchedArcs}
          onClose={() => setCreateArcRange(null)}
          onSave={async () => {}}
          onCreate={handleCreateArcSave}
        />
      )}

      {/* Create Event Modal (opened by double-clicking the timeline) */}
      {createAt && (
        <EventDetailModal
          event={null}
          isOpen={true}
          graphId={activeGraphId}
          initialTimestamp={createAt.timestamp.toISOString()}
          initialPrecision={createAt.precision}
          onClose={() => setCreateAt(null)}
          onSave={handleCreateEventSave}
        />
      )}
    </div>
  )
}
