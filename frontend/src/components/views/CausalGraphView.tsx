import { reportApiError } from '@/services/rateLimitNotice'
import { gated, useKeyAccess, withheld } from '@/hooks/useKeyAccess'
import { useState, useCallback, useMemo, useEffect, useRef } from 'react'
import { useSearchParams } from 'react-router'
import { useQueryClient } from '@tanstack/react-query'
import { CAUSAL_QUERY_KEY } from '@/hooks/causalQueryKey'
import { graphKeys, useActiveGraphId } from '@/hooks/useGraphs'
import { useCausalGraphPart, useCausalMatches, CAUSAL_PART_DEPTH, CAUSAL_PART_MAX_ANCHORS } from '@/hooks/useCausalGraphPart'
import { useDebounce } from '@/hooks/useDebounce'
import { eventFilterKey, eventFilterOfKey, serverEventFilter } from '@/services/eventFilter'
import type { CausalGraphPart } from '@/services/api'
import { shouldIgnoreAppShortcut } from '@/utils/keyboardShortcuts'
import { CausalGraphComponent } from '@/components/causal-graph'
import { Event, CausalRelationship } from '@/types'
import { useGlobalStore } from '@/stores/globalStore'
import { calendarKey, useWorldCalendar } from '@/stores/worldCalendarStore'
import { filterCausalRelationships, filterEvents } from '@/components/filters/filterUtils'
import { VIEW_EVENT_LIMIT } from '@/hooks/useEvents'
import { useShownLoadFailure } from '@/hooks/useShownLoadFailure'
import { ViewLoadError, SlowLoadNotice } from './ViewLoadState'
import { useSlowLoading } from '@/hooks/useSlowLoading'
import { EmptyGraphState } from './EmptyGraphState'
import { useEvents, useCausalRelationships, useDeleteCausalLink, useUpdateEvent } from '@/hooks/useAPI'
import { ContextMenu, ConfirmDialog } from '@/components/ui'
import { EventDetailModal, CausalRelationshipModal } from '@/components/modals'
import { useUndoableEventDelete } from '@/hooks/useUndoableEventDelete'
import { linkName, useGraphEditHistory } from '@/hooks/useGraphEditHistory'
import { useInspectorIsSheet, usePhoneLayout } from '@/hooks/useMediaQuery'
import { AddLinkDialog, type LinkDirection } from '@/components/causal-graph/AddLinkDialog'
import { useAnnounceFilterResult } from '@/components/filters/useAnnounceFilterResult'
import { announce } from '@/components/a11y/announcer'
import { lostFocusFrom, useFocusAfterSelection } from '@/components/a11y/lostFocus'
import { EditStatusBar } from './EditStatusBar'
import type { EventSaveExtras } from '@/components/modals/EventDetailModal'
import { CausalEventInspector } from '@/components/causal-graph/CausalEventInspector'
import { truncateLabel, formatActorTarget } from '@/components/causal-graph/causalGraphPresentation'

/**
 * The graph canvas is as tall as the window allows below the view header
 * (never under 400px, never so tall that it dwarfs a large screen). The page
 * is not height-constrained, so "fill the parent" would collapse it.
 */
const GRAPH_CANVAS_HEIGHT = 'h-[clamp(400px,calc(100dvh_-_18rem),960px)]'

type ContextMenuState = {
  type: 'event' | 'relationship'
  item: Event | CausalRelationship
  position: { x: number; y: number }
} | null

type DeleteConfirmState = {
  type: 'event' | 'relationship'
  item: Event | CausalRelationship
} | null

/** What a delete is about to remove, named, and how it can be undone. */
const RESTORE_NOTE = 'Version history keeps the graph as it was, so you can restore it from Versions.'

function eventName(event: Event | undefined): string {
  if (!event) return 'an event no longer in this graph'
  return `“${truncateLabel(event.description || formatActorTarget(event) || event.id, 80)}”`
}

function describeDeletion(
  target: NonNullable<DeleteConfirmState>,
  events: Event[],
  relationships: CausalRelationship[]
): { title: string; message: string } {
  if (target.type === 'event') {
    const event = target.item as Event
    const links = relationships.filter(
      rel => rel.cause_event_id === event.id || rel.effect_event_id === event.id
    ).length
    const cascade = links === 0 ? '' : links === 1 ? ' Its causal link goes with it.' : ` Its ${links} causal links go with it.`
    return {
      title: 'Delete event',
      message: `Delete ${eventName(event)}?${cascade} ${RESTORE_NOTE}`
    }
  }
  const rel = target.item as CausalRelationship
  const cause = events.find(e => e.id === rel.cause_event_id)
  const effect = events.find(e => e.id === rel.effect_event_id)
  return {
    title: 'Delete link',
    message: `Delete the link from ${eventName(cause)} to ${eventName(effect)}? ${RESTORE_NOTE}`
  }
}

type EditModalState = {
  type: 'event' | 'relationship'
  item: Event | CausalRelationship
} | null

/** How long a change to the filters must settle before the server is asked again. */
const SERVER_FILTER_SETTLE_MS = 300

/** Nothing drawn yet: one array each, so the memos that read them stay put. */
const NO_EVENTS: Event[] = []
const NO_LINKS: CausalRelationship[] = []

/**
 * What a filtered part of a large graph is, in a sentence (#106): `drawn`
 * is the matches drawn (the neighbourhood of the first `anchors` holds
 * others besides), of `total` across the graph.
 */
function describeMatches(drawn: number, anchors: number, total: number): string {
  const all = total.toLocaleString()
  if (drawn >= total) {
    return `The filters match ${total === 1 ? 'one event' : `${all} events`} across the graph: ${total === 1 ? 'it is' : 'all are'} drawn, with the links between them.`
  }
  const around = anchors < drawn ? `, around the first ${anchors.toLocaleString()},` : ''
  return `The filters match ${all} events across the graph: ${drawn.toLocaleString()} of them are drawn${around} with the links between them. Narrow the filters to see others.`
}

/** What the drawn part of a large graph is, in a sentence (#106). */
function describePart(part: CausalGraphPart, anchors: number): string {
  const total = part.totals.events.toLocaleString()
  const drawn = part.events.length.toLocaleString()
  const beyond = Object.values(part.linksOut).filter((n) => n > 0).length
  const reach = beyond === 0 ? '' : ` ${beyond.toLocaleString()} of them ${beyond === 1 ? 'has links' : 'have links'} to events not drawn.`
  if (anchors === 0) {
    return `The graph is too large to draw whole: these are the ${drawn} most-linked of its ${total} events, and the links between them.${reach} Select an event and show its neighbourhood to follow its causes and effects.`
  }
  const around = anchors === 1 ? 'the event shown' : `the ${anchors} events shown`
  const cut = part.complete ? '' : ', as many as fit'
  return `Showing ${drawn} of the graph’s ${total} events: those within ${CAUSAL_PART_DEPTH} links of ${around}${cut}.${reach}`
}

/** The place of what is selected: a rail beside the canvas from `xl`, a sheet over the page on a phone, beside the canvas on one held sideways. */
const INSPECTOR_PANEL =
  'bg-card border border-line rounded-lg shadow-sm p-4 xl:sticky xl:top-[calc(var(--app-header-h,0px)+1.5rem)] xl:max-h-[calc(100dvh-var(--app-header-h,0px)-3rem)] xl:overflow-y-auto sheet:fixed sheet:inset-x-0 sheet:bottom-[calc(3.5rem+env(safe-area-inset-bottom,0px))] sheet:z-30 sheet:max-h-[42dvh] sheet:overflow-y-auto sheet:rounded-b-none sheet:shadow-xl docked:sticky docked:top-2 docked:mt-0 docked:max-h-[calc(100dvh-4.5rem)] docked:overflow-y-auto docked:p-3'

export function CausalGraphView() {
  // The selected event is the app's (the store's selectedEvents), shared with
  // the timeline and the actor view; a selected link is this view's own.
  const drawnIn = calendarKey(useWorldCalendar())
  const selectedEventId = useGlobalStore(state => state.selectedEvents[0] ?? null)
  const setSelectedEvents = useGlobalStore(state => state.setSelectedEvents)
  const setSelectedArcs = useGlobalStore(state => state.setSelectedArcs)
  const setSelectedEvent = useCallback((event: Event | null) => {
    setSelectedEvents(event ? [event.id] : [])
    if (event) setSelectedArcs([])
  }, [setSelectedEvents, setSelectedArcs])
  const [selectedRelationship, setSelectedRelationship] = useState<CausalRelationship | null>(null)

  // Context menu and modal state
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null)
  // What this browser's key may change here.
  const editEvents = useKeyAccess('write:events')
  const editLinks = useKeyAccess('write:relationships')
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState>(null)
  const [editModal, setEditModal] = useState<EditModalState>(null)

  // Fetch events and causal relationships. A graph past the list route's
  // thousand is drawn a part at a time instead (#106): the neighbourhood of
  // the events the view is anchored on, or an overview when it is anchored on
  // none; its links are read with the part, not all of them.
  const eventsQuery = useEvents({ limit: VIEW_EVENT_LIMIT })
  const capped = (eventsQuery.data?.length ?? 0) >= VIEW_EVENT_LIMIT
  const relationshipsQuery = useCausalRelationships({ enabled: eventsQuery.isSuccess && !capped })
  const { data: listedEvents = [], isLoading: eventsLoading } = eventsQuery
  const { data: listedRelationships = [], isLoading: relationshipsLoading } = relationshipsQuery

  // Anchored on the event a link names or the selection the view opens with,
  // if any: from the timeline, it may be far outside the overview.
  const [searchParams, setSearchParams] = useSearchParams()
  const linkedEventId = searchParams.get('event')
  const [anchors, setAnchors] = useState<string[]>(() => {
    const opening = linkedEventId ?? selectedEventId
    return opening ? [opening] : []
  })
  const graphId = useActiveGraphId()
  const anchoredGraph = useRef(graphId)
  useEffect(() => {
    if (anchoredGraph.current === graphId) return
    anchoredGraph.current = graphId
    setAnchors([])
  }, [graphId])

  // With filters, a large graph's part is anchored on the server's matches
  // over the whole graph (the first fifty, as many as a neighbourhood takes),
  // not on the overview: filtering only the drawn part would hide the rest.
  const activeFilters = useGlobalStore(state => state.activeFilters)
  const liveFilterKey = eventFilterKey(serverEventFilter(activeFilters))
  const serverFilterKey = useDebounce(liveFilterKey, SERVER_FILTER_SETTLE_MS)
  const serverFilter = useMemo(() => eventFilterOfKey(serverFilterKey), [serverFilterKey])
  const filteredByServer = capped && serverFilter !== null
  const matchesQuery = useCausalMatches(filteredByServer, serverFilter)
  const matches = filteredByServer ? matchesQuery.data : undefined
  const matchIds = useMemo(() => matches?.events.map((event) => event.id) ?? [], [matches])
  const partAnchors = filteredByServer ? matchIds : anchors
  const partQuery = useCausalGraphPart(capped && (!filteredByServer || matchIds.length > 0), partAnchors)
  // No match anywhere: nothing to draw (and the graph's own part is not one).
  const part = capped && !(filteredByServer && matches?.total === 0) ? partQuery.data : undefined
  const fetchedEvents = part ? part.events : capped ? NO_EVENTS : listedEvents
  const fetchedRelationships = part ? part.relationships : capped ? NO_LINKS : listedRelationships
  // A part around some events is drawn on a canvas of its own: laid out and
  // framed for itself, while the overview keeps its places for the way back.
  // By the events it was read for, so that the last part stays as it is while
  // the next one loads.
  const partKey = useMemo(() => [...(part?.focus ?? [])].sort().join('\n'), [part])
  const partLoading = capped && partQuery.isLoading && !(filteredByServer && matches?.total === 0)
  // The server has yet to answer for the filters as they stand.
  const searchingServer =
    capped &&
    (liveFilterKey !== serverFilterKey ||
      (filteredByServer && (matchesQuery.isLoading || (matchIds.length > 0 && partQuery.isPlaceholderData))))

  // A failed request must not read as an empty graph (see ViewLoadError).
  const loadFailure = eventsQuery.isError
    ? { what: 'this graph’s events', error: eventsQuery.error }
    : relationshipsQuery.isError
    ? { what: 'this graph’s causal links', error: relationshipsQuery.error }
    : filteredByServer && matchesQuery.isError
    ? { what: 'the events that match the filters', error: matchesQuery.error }
    : capped && partQuery.isError
    ? { what: 'this part of the causal graph', error: partQuery.error }
    : null
  const shownFailure = useShownLoadFailure(
    loadFailure,
    eventsQuery.data !== undefined && (capped ? part !== undefined : relationshipsQuery.data !== undefined)
  )
  const retryLoad = () => {
    void eventsQuery.refetch()
    if (filteredByServer) void matchesQuery.refetch()
    if (capped) void partQuery.refetch()
    else void relationshipsQuery.refetch()
  }

  const clearFilters = useGlobalStore(state => state.clearFilters)

  // Apply the global filters client-side (see filterUtils for why).
  const filteredEvents = useMemo(
    () => filterEvents(fetchedEvents, activeFilters),
    [fetchedEvents, activeFilters]
  )
  const filteredRelationships = useMemo(
    () => filterCausalRelationships(fetchedRelationships, activeFilters),
    [fetchedRelationships, activeFilters]
  )

  const isLoading = eventsLoading || relationshipsLoading || partLoading
  // A part of a large graph is said by its own line (causal-part-notice).
  useAnnounceFilterResult(activeFilters, {
    shown: filteredEvents.length,
    total: capped ? null : fetchedEvents.length,
    pending: isLoading || searchingServer,
    saidByView: capped,
  })

  // What the notice says, aloud too when it changes; not while what it counts
  // is still the last part's, which is drawn until the next one has come.
  const partNotice = !part
    ? null
    : liveFilterKey !== serverFilterKey
      ? 'Updating the part drawn for the filters as they now stand…'
      : filteredByServer && matches
        ? describeMatches(filteredEvents.length, matchIds.length, matches.total)
        : describePart(part, anchors.length)
  const settledNotice = liveFilterKey !== serverFilterKey || partQuery.isPlaceholderData || isLoading ? null : partNotice
  const lastNotice = useRef<string | null>(null)
  useEffect(() => {
    if (settledNotice === null || settledNotice === lastNotice.current) return
    if (lastNotice.current !== null) announce(settledNotice)
    lastNotice.current = settledNotice
  }, [settledNotice])

  // The links drawn: those whose two events are both shown. The canvas is
  // given these alone: a link to an event a filter hides was drawn as a
  // "Missing" node, and from the minimap's size up made cytoscape throw.
  const drawnRelationships = useMemo(() => {
    const shown = new Set(filteredEvents.map((event) => event.id))
    return filteredRelationships.filter(
      (relationship) => shown.has(relationship.cause_event_id) && shown.has(relationship.effect_event_id)
    )
  }, [filteredEvents, filteredRelationships])
  const visibleRelationshipCount = drawnRelationships.length
  const loadIsSlow = useSlowLoading(isLoading)

  // The selected event as the graph holds it now (an edit shows at once), or
  // none once a filter has hidden it.
  const selectedEventNow = useMemo(
    () => (selectedEventId ? filteredEvents.find((e) => e.id === selectedEventId) ?? null : null),
    [selectedEventId, filteredEvents]
  )
  const selectedEvent = selectedEventNow

  // A link can name the event to open on (`?event=<id>`), as on the timeline.
  // It is selected once the events have loaded, and the parameter dropped.
  useEffect(() => {
    if (!linkedEventId || eventsLoading) return
    if (capped) {
      // Past a thousand, by its id: its neighbourhood is drawn around it.
      setSelectedEvents([linkedEventId])
      setSelectedArcs([])
      setSelectedRelationship(null)
      setAnchors([linkedEventId])
    } else {
      const linked = fetchedEvents.find((e) => e.id === linkedEventId)
      if (linked) {
        setSelectedEvent(linked)
        setSelectedRelationship(null)
      }
    }
    setSearchParams(
      (params) => {
        params.delete('event')
        return params
      },
      { replace: true }
    )
  }, [linkedEventId, eventsLoading, capped, fetchedEvents, setSelectedEvent, setSelectedEvents, setSelectedArcs, setSearchParams])

  // Expand on demand: anchor on the selected event too (or only, from the overview).
  const showNeighbourhood = useCallback((eventId: string) => {
    setAnchors((current) => (current.includes(eventId) ? current : [...current, eventId].slice(-CAUSAL_PART_MAX_ANCHORS)))
  }, [])
  const showOverview = useCallback(() => setAnchors([]), [])
  const selectedReachesFurther =
    !!part && !filteredByServer && !!selectedEventId && !anchors.includes(selectedEventId) &&
    (anchors.length === 0 || (part.linksOut[selectedEventId] ?? 0) > 0)

  const furtherButton = selectedReachesFurther && selectedEventId && (
    <button
      type="button"
      data-part-control
      onClick={() => showNeighbourhood(selectedEventId)}
      className="rounded-md border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected max-lg:min-h-11"
    >
      {anchors.length === 0 ? 'Show its neighbourhood' : 'Expand around it'}
    </button>
  )

  // The selected link as the graph holds it now, by its id: a copy kept from
  // the click went stale once the link was edited, and editing it again from
  // the bar sent the old values back. None once deleted or filtered out (as
  // for the selected event).
  const selectedRelationshipNow = useMemo(
    () =>
      selectedRelationship ? drawnRelationships.find((r) => r.id === selectedRelationship.id) ?? null : null,
    [selectedRelationship, drawnRelationships]
  )

  // Below `lg` a selected link is shown where a selected event is, in the sheet
  // or beside the canvas: the bar above the canvas was off the screen there.
  const phone = usePhoneLayout()
  const linkInPanel = phone ? selectedRelationshipNow : null
  // The sheet covers the status line, and its Undo: it shows them then.
  const inspectorIsSheet = useInspectorIsSheet()
  const statusInSheet = inspectorIsSheet && (selectedEventNow !== null || linkInPanel !== null)
  // What had the focus may go with the selection: the canvas takes it then.
  useFocusAfterSelection(
    selectedEventNow?.id ?? selectedRelationshipNow?.id ?? null,
    () => null,
    () => document.querySelector('[data-graph-canvas]')
  )

  // "Show its neighbourhood" and "Show the overview" go once pressed, and each
  // part is drawn on a canvas of its own: the focus goes on to that.
  const partFetching = partQuery.isFetching
  useEffect(() => {
    if (isLoading || partFetching || !lostFocusFrom('[data-part-control], [data-graph-canvas]')) return
    document.querySelector<HTMLElement>('[data-graph-canvas]')?.focus({ preventScroll: true })
  }, [partKey, anchors, isLoading, partFetching, selectedReachesFurther])

  // The graph this view shows, which every write made in it names, whatever
  // the tab opens meanwhile (the view is mounted anew per graph).
  const activeGraphId = useActiveGraphId()
  const inGraph = useMemo(() => (activeGraphId ? { graphId: activeGraphId } : {}), [activeGraphId])

  // Mutation hooks
  const queryClient = useQueryClient()
  const deleteCausalLinkMutation = useDeleteCausalLink()
  // The graph's one history of changes, shared with the timeline.
  const editHistory = useGraphEditHistory()
  const { recorded } = editHistory
  const deleteEventUndoably = useUndoableEventDelete(editHistory.record, recorded.queued)
  const nameOfLink = useCallback((link: CausalRelationship) => {
    const name = (id: string) => fetchedEvents.find((event) => event.id === id)?.description
    return linkName(name(link.cause_event_id), name(link.effect_event_id))
  }, [fetchedEvents])
  // Held here: a second click on Delete lands before the first re-rendered it.
  const deletingRef = useRef(false)
  const [isDeleting, setIsDeleting] = useState(false)
  // "Add cause" / "Add effect", from the inspector and the node's menu
  const [linking, setLinking] = useState<{ event: Event; direction: LinkDirection } | null>(null)
  const handleAddLink = useCallback((event: Event, direction: LinkDirection) => setLinking({ event, direction }), [])
  const updateEventMutation = useUpdateEvent()

  const handleNodeClick = useCallback((event: Event) => {
    setSelectedEvent(event)
    setSelectedRelationship(null)
  }, [setSelectedEvent])


  const handleEdgeClick = useCallback((relationship: CausalRelationship) => {
    setSelectedRelationship(relationship)
    setSelectedEvent(null)
  }, [setSelectedEvent])

  const filterPanelOpen = useGlobalStore((state) => state.uiState?.filterPanelOpen ?? false)

  const clearSelection = useCallback(() => {
    setSelectedEvent(null)
    setSelectedRelationship(null)
  }, [setSelectedEvent])

  // Escape clears the selection, as on the timeline. The canvas handles its
  // own Escape first (cancel a link being drawn, close a tool) and marks it
  // handled; only a bare Escape reaches this.
  const hasLocalSelection = selectedEventId !== null || selectedRelationship !== null
  useEffect(() => {
    if (!hasLocalSelection) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || shouldIgnoreAppShortcut(event)) return
      setSelectedEvent(null)
      setSelectedRelationship(null)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [hasLocalSelection, setSelectedEvent])

  const handleInspectorEdit = useCallback((event: Event) => {
    setEditModal({ type: 'event', item: event })
  }, [])

  // A link's actions without the pointer: from the inspector's list of the
  // selected event's links, and from the selected-link bar (#102).
  const editLink = useCallback((relationship: CausalRelationship) => {
    setEditModal({ type: 'relationship', item: relationship })
  }, [])
  // Settles a delete asked for from the inspector's list: true once the link
  // is deleted, false when the dialog is cancelled (a failure keeps the dialog
  // open, to retry or cancel) or another delete replaces it.
  const settleLinkDelete = useRef<((deleted: boolean) => void) | null>(null)
  const settleLinkDeleteWith = useCallback((deleted: boolean) => {
    settleLinkDelete.current?.(deleted)
    settleLinkDelete.current = null
  }, [])
  const deleteLink = useCallback((relationship: CausalRelationship) => {
    settleLinkDeleteWith(false)
    setDeleteConfirm({ type: 'relationship', item: relationship })
    return new Promise<boolean>((resolve) => {
      settleLinkDelete.current = resolve
    })
  }, [settleLinkDeleteWith])

  // Context menu handlers
  const handleNodeContextMenu = useCallback((event: Event, position: { x: number; y: number }) => {
    setContextMenu({ type: 'event', item: event, position })
  }, [])

  const handleRelationshipContextMenu = useCallback((relationship: CausalRelationship, position: { x: number; y: number }) => {
    setContextMenu({ type: 'relationship', item: relationship, position })
  }, [])

  const handleContextMenuClose = useCallback(() => {
    setContextMenu(null)
  }, [])

  // Edit action from context menu
  const handleEdit = useCallback(() => {
    if (contextMenu) {
      setEditModal({ type: contextMenu.type, item: contextMenu.item })
      setContextMenu(null)
    }
  }, [contextMenu])

  // Delete action from context menu
  const handleDeleteRequest = useCallback(() => {
    if (contextMenu) {
      settleLinkDeleteWith(false)
      setDeleteConfirm({ type: contextMenu.type, item: contextMenu.item })
      setContextMenu(null)
    }
  }, [contextMenu, settleLinkDeleteWith])

  // Confirm delete
  const handleDeleteConfirm = useCallback(async () => {
    if (!deleteConfirm || deletingRef.current) return
    deletingRef.current = true
    setIsDeleting(true)

    try {
      if (deleteConfirm.type === 'event') {
        await deleteEventUndoably(deleteConfirm.item as Event, fetchedRelationships, fetchedEvents, activeGraphId)
        if (selectedEvent?.id === deleteConfirm.item.id) {
          setSelectedEvent(null)
        }
      } else {
        const rel = deleteConfirm.item as CausalRelationship
        // By the link's own id: a pair can hold several links.
        await deleteCausalLinkMutation.mutateAsync({
          causeEventId: rel.cause_event_id,
          effectEventId: rel.effect_event_id,
          linkId: rel.id,
          ...inGraph
        })
        recorded.linkDeleted(rel, nameOfLink(rel))
        if (selectedRelationship?.id === rel.id) {
          setSelectedRelationship(null)
        }
        settleLinkDeleteWith(true)
      }
      setDeleteConfirm(null)
    } catch (error) {
      console.error('Failed to delete:', error)
      reportApiError(`Failed to delete ${deleteConfirm.type}`, error)
    } finally {
      deletingRef.current = false
      setIsDeleting(false)
    }
  }, [deleteConfirm, deleteEventUndoably, fetchedEvents, fetchedRelationships, recorded, nameOfLink, deleteCausalLinkMutation, selectedEvent, selectedRelationship, setSelectedEvent, settleLinkDeleteWith, inGraph, activeGraphId])

  // Cancel delete
  const handleDeleteCancel = useCallback(() => {
    settleLinkDeleteWith(false)
    setDeleteConfirm(null)
  }, [settleLinkDeleteWith])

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
      await deleteEventUndoably(editModal.item as Event, fetchedRelationships, fetchedEvents, activeGraphId)
      setEditModal(null)
      if (selectedEvent?.id === editModal.item.id) {
        setSelectedEvent(null)
      }
    }
  }, [editModal, deleteEventUndoably, fetchedEvents, fetchedRelationships, selectedEvent, setSelectedEvent, activeGraphId])

  // The relationship modal has already sent its own request, by the link's
  // id. These only tell the view to read the links again (it holds no copy of
  // its own, #95): sending the change again by the pair would land on the
  // oldest link of the two events, not this one.
  const refreshLinks = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: CAUSAL_QUERY_KEY })
    queryClient.invalidateQueries({ queryKey: graphKeys.all })
  }, [queryClient])

  // Relationship saved by the modal
  const handleRelationshipSave = useCallback((saved: CausalRelationship) => {
    if (editModal?.type === 'relationship') {
      const before = editModal.item as CausalRelationship
      recorded.linkEdited(before, { ...before, ...saved }, nameOfLink(before))
    }
    refreshLinks()
    setEditModal(null)
  }, [editModal, refreshLinks, recorded, nameOfLink])

  // Relationship deleted by the modal
  const handleRelationshipDelete = useCallback((relationshipId?: string) => {
    if (editModal?.type === 'relationship') {
      const link = editModal.item as CausalRelationship
      recorded.linkDeleted(link, nameOfLink(link))
    }
    refreshLinks()
    setEditModal(null)
    if (relationshipId && selectedRelationship?.id === relationshipId) {
      setSelectedRelationship(null)
    }
  }, [editModal, refreshLinks, recorded, nameOfLink, selectedRelationship])

  // Close edit modal
  const handleEditModalClose = useCallback(() => {
    setEditModal(null)
  }, [])

  /** The selected link in words: a finger has no hover to read them from. */
  const linkFacts = (link: CausalRelationship) => (
    <span className="text-ink">
      <span className="font-medium text-selected">Selected link:</span>{' '}
      <span className="[overflow-wrap:anywhere]">{nameOfLink(link)}</span>
      <span className="text-ink-secondary"> · {link.relationship_type}</span>
      <span className="text-ink-secondary"> · weight </span>
      <span className="font-mono-code">{link.weight.toFixed(2)}</span>
    </span>
  )
  const linkActions = (link: CausalRelationship) => (
    <span className="flex gap-1">
      <button
        type="button"
        onClick={() => editLink(link)}
        {...gated(editLinks)}
        aria-label="Edit the selected link"
        className="rounded-md border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
      >
        Edit
      </button>
      <button
        type="button"
        onClick={() => deleteLink(link)}
        {...gated(editLinks)}
        aria-label="Delete the selected link"
        className="rounded-md border border-danger/40 bg-card px-2.5 py-1 text-xs font-medium text-danger hover:bg-danger/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
      >
        Delete
      </button>
    </span>
  )

  return (
    <div className="flex flex-col h-full space-y-4 max-lg:pb-[var(--inspector-sheet-h,0px)]">
      {/* Header with stats */}
      <div className="bg-card border border-line rounded-lg shadow-sm p-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            {/* The breadcrumb and the navigation already name the view. */}
            <h2 className="sr-only">Causal Graph</h2>
            {/* One line, for the input in use; the rest is in Help (?). */}
            <p className="text-xs text-ink-secondary">
              <span className="[@media(pointer:coarse)]:hidden">Click a node to inspect it · arrow keys step through events · right-click one to edit or link it</span>
              <span className="hidden [@media(pointer:coarse)]:inline">Tap a node to inspect it · drag to move the graph · two fingers zoom</span>
            </p>
          </div>

          {/* Statistics */}
          <p className="font-mono-code shrink-0 whitespace-nowrap text-xs text-ink-muted">
            {filteredEvents.length} {filteredEvents.length === 1 ? 'event' : 'events'} ·{' '}
            {isLoading ? '…' : visibleRelationshipCount}{' '}
            {visibleRelationshipCount === 1 ? 'link' : 'links'}
            {part && <> · of {part.totals.events.toLocaleString()}</>}
          </p>
        </div>

        {/* A large graph is drawn a part at a time: say which, and how to see more (#106). */}
        {part && (
          <div className="mt-3 pt-3 border-t border-line flex flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary">
            <p data-testid="causal-part-notice">
              {partNotice}
              {partQuery.isPlaceholderData && ' Loading more…'}
            </p>
            <span className="flex gap-1">
              {!inspectorIsSheet && furtherButton}
              {anchors.length > 0 && !filteredByServer && (
                <button
                  type="button"
                  data-part-control
                  onClick={showOverview}
                  className="rounded-md border border-line bg-card px-2.5 py-1 font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
                >
                  Show the overview
                </button>
              )}
            </span>
          </div>
        )}

        {/* A selected link (a selected event is described in the inspector) */}
        {selectedRelationshipNow && !linkInPanel && (
          <div className="mt-3 pt-3 border-t border-line text-sm flex flex-wrap items-center justify-between gap-2">
            {linkFacts(selectedRelationshipNow)}
            {linkActions(selectedRelationshipNow)}
          </div>
        )}
      </div>

      {!statusInSheet && <EditStatusBar history={editHistory} />}

      {/* The graph, with the selected event's inspector beside it on a wide
          screen and under it on a narrow one. */}
      {/* The inspector takes a column only while an event is selected: empty,
          its 20rem column was most of the reason the graph had ~40% of the
          window. With nothing selected the hint bar above says what to do. */}
      {/* The same placement as the timeline's: a rail beside the canvas from
          xl, always there at that width (so selecting never resizes the
          canvas), with the inspector in it once an event is selected. */}
      <div className={`flex-1 grid grid-cols-1 gap-4 xl:items-start ${selectedEventNow || !filterPanelOpen ? 'xl:grid-cols-[minmax(0,1fr)_20rem]' : ''} ${selectedEventNow || linkInPanel ? 'docked:grid-cols-[minmax(0,1fr)_16rem] docked:items-start' : ''}`}>
      <div className="bg-card border border-line rounded-lg shadow-sm p-4 min-w-0">
        {shownFailure && !isLoading ? (
          <ViewLoadError
            what={shownFailure.what}
            error={shownFailure.error}
            onRetry={retryLoad}
            isRetrying={eventsQuery.isFetching || relationshipsQuery.isFetching || partQuery.isFetching}
          />
        ) : isLoading ? (
          <div className="flex items-center justify-center h-full min-h-[400px]" aria-busy="true">
            <div className="text-center">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-baseline mx-auto mb-4" aria-hidden="true"></div>
              <p className="text-ink-secondary">Loading the causal graph…</p>
              {loadIsSlow && <SlowLoadNotice onRetry={retryLoad} />}
            </div>
          </div>
        ) : filteredEvents.length === 0 ? (
          <div className="flex items-center justify-center h-full min-h-[400px]">
            {searchingServer ? (
              <p role="status" aria-busy="true" data-testid="causal-searching" className="text-sm text-ink-secondary">
                Searching the whole graph for events that match the filters…
              </p>
            ) : (
              <EmptyGraphState
                kind={listedEvents.length === 0 ? 'empty' : 'filtered'}
                onClearFilters={clearFilters}
              />
            )}
          </div>
        ) : (
          <CausalGraphComponent
            // A dialog open here holds back the views' remount for another calendar; the canvas is drawn in it at once.
            key={`${drawnIn} ${partKey}`}
            persistPositions={partKey === ''}
            canvasClassName={GRAPH_CANVAS_HEIGHT}
            events={filteredEvents}
            causalRelationships={drawnRelationships}
            focusEventId={selectedEventNow?.id}
            focusLinkId={linkInPanel?.id}
            onNodeClick={handleNodeClick}
            onEdgeClick={handleEdgeClick}
            onNodeContextMenu={handleNodeContextMenu}
            onRelationshipContextMenu={handleRelationshipContextMenu}
          />
        )}
      </div>

        {!selectedEventNow && !filterPanelOpen && (
          <aside aria-label="Selection" className="hidden rounded-lg border border-dashed border-line p-5 text-sm text-ink-secondary xl:block">
            <h3 className="font-display text-xl font-semibold text-ink">Nothing selected</h3>
            <p className="mt-2">
              Select an event to see what caused it and what it set in motion: its ripple stays lit on the graph
              while the rest fades back.
            </p>
          </aside>
        )}
        {linkInPanel && !selectedEventNow && (
          <section data-inspector-sheet aria-label="Selected link" className={`${INSPECTOR_PANEL} text-sm`}>
            {statusInSheet && <EditStatusBar history={editHistory} inSheet className="mb-3" />}
            <button
              type="button"
              onClick={clearSelection}
              aria-label="Close the selected link (Esc)"
              title="Close (Esc)"
              className="float-right -mr-1 -mt-1 inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-muted hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
            <p>{linkFacts(linkInPanel)}</p>
            <p className="mt-3">{linkActions(linkInPanel)}</p>
          </section>
        )}
        {selectedEventNow && (
          <div data-inspector-sheet className={INSPECTOR_PANEL}>
            {statusInSheet && <EditStatusBar history={editHistory} inSheet className="mb-3" />}
            {/* The sheet covers the notice that offers it, too. */}
            {inspectorIsSheet && furtherButton && <div className="mb-3">{furtherButton}</div>}
            <CausalEventInspector
              event={selectedEventNow}
              events={filteredEvents}
              // Its own links, those to an event not shown too (it names them so).
              relationships={filteredRelationships}
              onSelectEvent={handleNodeClick}
              onEdit={handleInspectorEdit}
              onEditLink={editLink}
              onDeleteLink={deleteLink}
              onAddLink={handleAddLink}
              onClose={clearSelection}
              isLoading={relationshipsLoading}
              // At the edge of the part drawn, its chain goes on: say so.
              linksBeyond={part ? part.linksOut[selectedEventNow.id] ?? 0 : 0}
              onShowBeyond={selectedReachesFurther ? () => showNeighbourhood(selectedEventNow.id) : undefined}
            />
          </div>
        )}
      </div>

      {/* Context Menu */}
      {contextMenu && (
        <ContextMenu
          isOpen={true}
          title={
            contextMenu.type === 'event'
              ? (contextMenu.item as Event).description
              : 'The causal link'
          }
          position={contextMenu.position}
          items={[
            { id: 'edit', label: 'Edit', onClick: handleEdit, ...withheld(contextMenu.type === 'event' ? editEvents : editLinks) },
            ...(contextMenu.type === 'event'
              ? (['cause', 'effect'] as const).map((direction) => ({
                  id: `add-${direction}`,
                  label: `Add ${direction}`,
                  onClick: () => {
                    setLinking({ event: contextMenu.item as Event, direction })
                    setContextMenu(null)
                  },
                  ...withheld(editLinks),
                }))
              : []),
            { id: 'delete', label: 'Delete', onClick: handleDeleteRequest, danger: true, ...withheld(contextMenu.type === 'event' ? editEvents : editLinks) }
          ]}
          onClose={handleContextMenuClose}
        />
      )}

      {/* Delete Confirmation Dialog */}
      {deleteConfirm && (
        <ConfirmDialog
          isOpen={true}
          {...describeDeletion(deleteConfirm, fetchedEvents, fetchedRelationships)}
          graphId={activeGraphId}
          confirmLabel="Delete"
          onConfirm={handleDeleteConfirm}
          onCancel={handleDeleteCancel}
          isLoading={isDeleting}
          variant="danger"
        />
      )}

      {/* Event Edit Modal */}
      {editModal?.type === 'event' && (
        <EventDetailModal
          event={editModal.item as Event}
          isOpen={true}
          graphId={activeGraphId}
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
          relationships={fetchedRelationships}
          searchServer={capped}
          onClose={() => setLinking(null)}
        />
      )}

      {/* Relationship Edit Modal */}
      {editModal?.type === 'relationship' && (
        <CausalRelationshipModal
          relationship={editModal.item as CausalRelationship}
          graphId={activeGraphId}
          eventPool={fetchedEvents}
          currentLinks={fetchedRelationships}
          // A part of a large graph leaves out links that are still there.
          linksAreComplete={!capped && relationshipsQuery.isSuccess}
          isOpen={true}
          onClose={handleEditModalClose}
          onSave={handleRelationshipSave}
          onDelete={handleRelationshipDelete}
        />
      )}
    </div>
  )
}
