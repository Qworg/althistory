import { useState, useCallback, useMemo, useEffect, useRef } from 'react'
import { Link, useSearchParams } from 'react-router'
import { ActorTimeline } from '@/components/timeline/ActorTimeline'
import { ActorSelector } from '@/components/actor/ActorSelector'
import { ActorStats } from '@/components/actor/ActorStats'
import { useEvents, VIEW_EVENT_LIMIT } from '@/hooks/useEvents'
import { ViewLoadError, SlowLoadNotice } from './ViewLoadState'
import { useSlowLoading } from '@/hooks/useSlowLoading'
import { EmptyGraphState } from './EmptyGraphState'
import { eventYear } from '@/components/causal-graph/causalGraphPresentation'
import { useArcs } from '@/hooks/useArcs'
import { useGlobalStore } from '@/stores/globalStore'
import { useKeyHint, useSingleKeyShortcuts } from '@/hooks/useSingleKeyShortcuts'
import { useShallow } from 'zustand/react/shallow'
import { filterArcs, filterEvents, hasActiveFilters } from '@/components/filters/filterUtils'
import { Event, Arc } from '@/types'
import { historicalYear, formatEventDate } from '@/utils/historicalTime'
import { compareInstants, toAxisTime, toInstant } from '@althistory/calendar'
import { useActorEntry, useActorEvents, useActorSummary, ACTOR_SUMMARY_LIMIT } from '@/hooks/useActorEvents'
import { useDebounce } from '@/hooks/useDebounce'
import { useGraphEditHistory } from '@/hooks/useGraphEditHistory'
import { focusWasLost } from '@/components/a11y/lostFocus'
import { useFocusRevealed } from '@/components/a11y/useFocusRevealed'
import { useAnnounceSettled, announce } from '@/components/a11y/announcer'
import { useAnnounceFilterResult } from '@/components/filters/useAnnounceFilterResult'
import { scrollBehavior } from '@/utils/motion'
import { useUpdateEvent } from '@/hooks/useAPI'
import { gated, useKeyAccess } from '@/hooks/useKeyAccess'
import { useActiveGraphId } from '@/hooks/useGraphs'
import { EventDetailModal } from '@/components/modals'
import type { EventSaveExtras } from '@/components/modals/EventDetailModal'
import { ActorLink } from './ActorLink'
import { EditStatusBar } from './EditStatusBar'
import { eventFilterKey, eventFilterOfKey, serverEventFilter } from '@/services/eventFilter'

export interface ActorPerspectiveViewProps {
  className?: string
}

export interface ActorEventData extends Event {
  role: 'actor' | 'target'
  isHighlighted: boolean
}

export interface ActorStats {
  eventCount: number
  timeSpan: { start: Date; end: Date } | null
  relationshipMetrics: {
    asActor: number
    asTarget: number
    uniqueTargets: number
    uniqueActors: number
  }
  /** Past a page: the events loaded, of which the partners are counted (see ActorStats). */
  loaded?: { events: number; asActor: number; asTarget: number }
  note?: string
}

/** How many actors the opening list shows; the picker holds the rest. */
const ACTOR_INDEX_LIMIT = 12

/** How many of an actor's events its list shows at first, and each time more are asked for. */
const EVENT_LIST_STEP = 100

const PANEL_BUTTON =
  'inline-flex min-h-9 items-center rounded-md border border-line bg-card px-3 py-1 text-sm font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected aria-disabled:cursor-not-allowed aria-disabled:opacity-60'

/** How long a change to the filters must settle before the server is asked again. */
const SERVER_FILTER_SETTLE_MS = 300

/**
 * What the figures are when not every event of the actor's is loaded and the
 * server's totals do not stand in for them (#106): under filters, the matches
 * loaded; without, the events loaded while the actor's totals are read, or
 * because they could not be.
 */
function partialNote(loaded: number, total: number, entry: 'listed' | 'loading' | 'failed' | null): string {
  const counted = `Counted in the ${loaded.toLocaleString()} earliest of the ${total.toLocaleString()}`
  if (entry === 'loading') return `${counted} events, the ones loaded, while the totals over the whole graph are read…`
  if (entry === 'failed') return `${counted} events, the ones loaded: the totals over the whole graph could not be read.`
  return `${counted} events that match the filters, the ones loaded.`
}

export function ActorPerspectiveView({ className = '' }: ActorPerspectiveViewProps) {
  const singleKeys = useSingleKeyShortcuts()
  const keyHint = useKeyHint()
  // The toolbar creates events and arcs over this view too.
  const editHistory = useGraphEditHistory()
  const eventsQuery = useEvents({ limit: VIEW_EVENT_LIMIT })
  const arcsQuery = useArcs()
  const { data: fetchedEvents = [], isLoading: eventsLoading } = eventsQuery
  const { data: fetchedArcs = [], isLoading: arcsLoading } = arcsQuery
  const clearFilters = useGlobalStore((state) => state.clearFilters)
  const { activeFilters, sessionData, updateSessionData, selectedEvents, setSelectedEvents, setSelectedArcs } = useGlobalStore(
    useShallow((state) => ({
      activeFilters: state.activeFilters,
      sessionData: state.sessionData,
      updateSessionData: state.updateSessionData,
      selectedEvents: state.selectedEvents,
      setSelectedEvents: state.setSelectedEvents,
      setSelectedArcs: state.setSelectedArcs,
    }))
  )

  // The actor is in the address (`?actor=<name>`), so the view can be linked
  // to (the inspectors' actor and target names do), shared and reloaded.
  const [searchParams, setSearchParams] = useSearchParams()
  const selectedActor = searchParams.get('actor') ?? ''

  // Past the list route's thousand, the actors are the server's summary of
  // every event, and the chosen actor's events are read by its name, under
  // the filters, a page at a time (#106): not what the first thousand hold.
  const capped = fetchedEvents.length >= VIEW_EVENT_LIMIT
  const serverFilterKey = useDebounce(eventFilterKey(serverEventFilter(activeFilters)), SERVER_FILTER_SETTLE_MS)
  const serverFilter = useMemo(() => eventFilterOfKey(serverFilterKey), [serverFilterKey])
  const summaryQuery = useActorSummary(capped)
  const actorPagesQuery = useActorEvents(capped, selectedActor, serverFilter)
  const actorPages = actorPagesQuery.data?.pages
  const actorTotal = actorPages?.[actorPages.length - 1]?.total ?? 0
  const pagedActorEvents = useMemo(() => actorPages?.flatMap((page) => page.events) ?? [], [actorPages])
  const actorLoading = capped && selectedActor !== '' && actorPagesQuery.isLoading
  // The actor's events not yet read: there are more than one page.
  const actorPartial = capped && pagedActorEvents.length < actorTotal

  const loadFailure = eventsQuery.isError
    ? { what: 'this graph’s events', error: eventsQuery.error }
    : arcsQuery.isError
    ? { what: 'this graph’s arcs', error: arcsQuery.error }
    : capped && summaryQuery.isError
    ? { what: 'this graph’s actors', error: summaryQuery.error }
    : capped && actorPagesQuery.isError && !actorPagesQuery.isFetchNextPageError
    ? { what: `${selectedActor}’s events`, error: actorPagesQuery.error }
    : null
  const retryLoad = () => {
    void eventsQuery.refetch()
    void arcsQuery.refetch()
    if (capped) {
      void summaryQuery.refetch()
      if (selectedActor) void actorPagesQuery.refetch()
    }
  }
  const loadIsSlow = useSlowLoading(eventsLoading || arcsLoading)

  // Apply the global filters client-side (see filterUtils for why). The actor
  // list is derived from the unfiltered events so filters do not remove the
  // option to select an actor.
  const sourceEvents = capped ? pagedActorEvents : fetchedEvents
  const allEvents = useMemo(
    () => filterEvents(sourceEvents, activeFilters),
    [sourceEvents, activeFilters]
  )
  const allArcs = useMemo(
    () => filterArcs(fetchedArcs, activeFilters),
    [fetchedArcs, activeFilters]
  )
  
  const setSelectedActor = useCallback((actor: string) => {
    setSearchParams((params) => {
      if (actor) params.set('actor', actor)
      else params.delete('actor')
      return params
    })
  }, [setSearchParams])
  const [localLayoutMode, setLocalLayoutMode] = useState<'chronological' | 'thematic'>('chronological')
  // The selected event is the app's (the store's selectedEvents), shared with
  // the timeline and the causal graph: an event selected there and opened
  // here through its actor is still selected.
  const selectedEventId = selectedEvents[0] ?? null
  const setSelectedEvent = useCallback((event: Event | null) => {
    setSelectedEvents(event ? [event.id] : [])
    if (event) setSelectedArcs([])
  }, [setSelectedEvents, setSelectedArcs])
  // The chart's card, kept in state through a callback ref: it mounts only
  // once the data has loaded, which may be after the actor is chosen (an
  // actor from the URL is chosen before the first render), so the measuring
  // effect waits for the card itself rather than for the actor.
  const [timelineContainer, setTimelineContainer] = useState<HTMLDivElement | null>(null)
  const [timelineWidth, setTimelineWidth] = useState<number>(800)

  const layoutMode = sessionData?.viewportState?.actorPerspective?.layout ?? localLayoutMode
  const showStats = sessionData?.viewportState?.actorPerspective?.showStats ?? true

  useEffect(() => {
    const container = timelineContainer
    if (!container) return
    const measure = () => {
      const rect = container.getBoundingClientRect()
      if (rect.width > 0) {
        // The card's padding changes with the breakpoint, so read it, and its
        // border, which the box includes: the chart was cut off by its width.
        const style = window.getComputedStyle(container)
        const around = [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth]
          .reduce((sum, width) => sum + (parseFloat(width) || 0), 0)
        setTimelineWidth(Math.max(300, Math.floor(rect.width - around)))
      }
    }
    const timeoutId = setTimeout(measure, 0)
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => {
      clearTimeout(timeoutId)
      observer.disconnect()
    }
  }, [timelineContainer])

  /**
   * The event that was selected under each actor.
   *
   * Switching actor used to clear the selection for good, so going back to an
   * actor started from nothing. The selection is remembered per actor and
   * restored when the actor is chosen again; it is derived from what has been
   * selected, so it never holds an event that was not chosen.
   */
  const [selectionByActor, setSelectionByActor] = useState<Record<string, string>>({})

  const summary = capped ? summaryQuery.data : undefined
  // The chosen actor's own entry: its totals over the whole graph, from the
  // summary, or looked up by name when it is not among the most involved.
  // The entry counts every event, so it stands for the actor's only when no
  // filter narrows which events are read (link strength, confidence, arc
  // levels do not), and only when not all of them are loaded: only then is
  // it asked for by name.
  const listedEntry = capped && selectedActor ? summary?.actors.find((entry) => entry.name === selectedActor) : undefined
  const entryWanted = actorPartial && serverFilter === null
  const entryQuery = useActorEntry(entryWanted && !!summary && !listedEntry, selectedActor)
  const actorEntry = entryWanted ? listedEntry ?? entryQuery.data ?? undefined : undefined
  const entryState: 'listed' | 'loading' | 'failed' | null = !entryWanted
    ? null
    : actorEntry
      ? 'listed'
      : entryQuery.isError
        ? 'failed'
        : 'loading'

  // Get all unique actors from events (from the server's summary, past a thousand)
  const availableActors = useMemo(() => {
    const actorSet = new Set<string>()
    if (capped) {
      summary?.actors.forEach((entry) => actorSet.add(entry.name))
      if (selectedActor) actorSet.add(selectedActor)
    } else {
      fetchedEvents.forEach(event => {
        actorSet.add(event.actor)
        actorSet.add(event.target)
      })
    }
    return Array.from(actorSet).sort()
  }, [capped, summary, selectedActor, fetchedEvents])

  // Every actor (or target) with how many events involve it and the years
  // they span, most involved first: what the view lists before one is chosen.
  const actorIndex = useMemo(() => {
    if (capped) {
      return (summary?.actors ?? []).map(({ name, events, first, last }) => {
        const from = eventYear(first)
        const to = eventYear(last)
        return { name, count: events, span: from === to ? from : `${from}–${to}` }
      })
    }
    // The first and last moments compared exactly: past 2^53 ms a getTime() is a rounded double.
    const byName = new Map<string, { count: number; first: Date; last: Date }>()
    for (const event of fetchedEvents) {
      const time = toInstant(event.timestamp)
      for (const name of new Set([event.actor, event.target])) {
        if (!name) continue
        const entry = byName.get(name)
        if (entry) {
          entry.count += 1
          if (compareInstants(time, entry.first) < 0) entry.first = time
          if (compareInstants(time, entry.last) > 0) entry.last = time
        } else {
          byName.set(name, { count: 1, first: time, last: time })
        }
      }
    }
    return Array.from(byName, ([name, { count, first, last }]) => {
      const from = eventYear(first)
      const to = eventYear(last)
      return { name, count, span: from === to ? from : `${from}–${to}` }
    }).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
  }, [capped, summary, fetchedEvents])
  // Every actor, though the index past a thousand holds the most involved only.
  const actorCount = capped ? summary?.total ?? 0 : actorIndex.length

  // Filter events for selected actor
  const actorEvents = useMemo((): ActorEventData[] => {
    if (!selectedActor) return []
    
    return allEvents
      .filter(event => event.actor === selectedActor || event.target === selectedActor)
      .map(event => ({
        ...event,
        role: event.actor === selectedActor ? 'actor' as const : 'target' as const,
        isHighlighted: false
      }))
      .sort((a, b) => compareInstants(toInstant(a.timestamp), toInstant(b.timestamp)))
  }, [allEvents, selectedActor])

  // Filter arcs that contain actor events
  const relevantArcs = useMemo((): Arc[] => {
    if (!selectedActor || actorEvents.length === 0) return []
    
    // The actor's events are in order: the first and last are its span.
    const minTime = toAxisTime(actorEvents[0]!.timestamp)
    const maxTime = toAxisTime(actorEvents[actorEvents.length - 1]!.timestamp)
    if (minTime === null || maxTime === null) return []

    return allArcs.filter(arc => {
      const arcStart = toAxisTime(arc.start_time)
      const arcEnd = toAxisTime(arc.end_time)

      // Include arc if it overlaps with actor's event timespan, exactly
      return arcStart !== null && arcEnd !== null && arcStart <= maxTime && arcEnd >= minTime
    })
  }, [allArcs, selectedActor, actorEvents])

  // The shared selection, when it is one of this actor's events.
  const selectedEvent = useMemo(
    () => (selectedEventId ? actorEvents.find((event) => event.id === selectedEventId) ?? null : null),
    [selectedEventId, actorEvents]
  )

  // Calculate actor statistics
  const actorStats = useMemo((): ActorStats => {
    if (!selectedActor || actorEvents.length === 0) {
      return {
        eventCount: 0,
        timeSpan: null,
        relationshipMetrics: {
          asActor: 0,
          asTarget: 0,
          uniqueTargets: 0,
          uniqueActors: 0
        }
      }
    }

    const asActorEvents = actorEvents.filter(e => e.role === 'actor')
    const asTargetEvents = actorEvents.filter(e => e.role === 'target')
    
    const uniqueTargets = new Set(asActorEvents.map(e => e.target)).size
    const uniqueActors = new Set(asTargetEvents.map(e => e.actor)).size

    // Past a page, not every event is loaded: the totals, sides and span are
    // the server's over the whole graph (#106), and only the partners are
    // counted from what is loaded.
    if (actorPartial && actorEntry) {
      return {
        eventCount: actorEntry.events,
        timeSpan: { start: toInstant(actorEntry.first), end: toInstant(actorEntry.last) },
        relationshipMetrics: {
          asActor: actorEntry.asActor,
          asTarget: actorEntry.asTarget,
          uniqueTargets,
          uniqueActors
        },
        loaded: { events: actorEvents.length, asActor: asActorEvents.length, asTarget: asTargetEvents.length },
        note: `Unique targets and actors, and the averages, are counted in the ${actorEvents.length.toLocaleString()} earliest events loaded.`
      }
    }
    
    // The actor's events are in order: the first and last are its span, exactly.
    const timeSpan = {
      start: toInstant(actorEvents[0]!.timestamp),
      end: toInstant(actorEvents[actorEvents.length - 1]!.timestamp)
    }

    return {
      eventCount: actorEvents.length,
      timeSpan,
      relationshipMetrics: {
        asActor: asActorEvents.length,
        asTarget: asTargetEvents.length,
        uniqueTargets,
        uniqueActors
      },
      ...(actorPartial ? { note: partialNote(actorEvents.length, actorTotal, entryState) } : {})
    }
  }, [selectedActor, actorEvents, actorPartial, actorEntry, entryState, actorTotal])
  // What the actor has whatever the filters: an actor with none is not in the
  // graph, and one with some that shows none has them hidden by the filters.
  const filtersActive = hasActiveFilters(activeFilters)
  const nothingShown = selectedActor !== '' && !actorLoading && actorEvents.length === 0
  const existenceQuery = useActorEntry(capped && nothingShown && filtersActive && !listedEntry, selectedActor)
  const unfilteredCount = useMemo((): number | null => {
    if (!selectedActor) return null
    if (capped) return listedEntry?.events ?? existenceQuery.data?.events ?? (existenceQuery.data === null ? 0 : null)
    return fetchedEvents.filter((event) => event.actor === selectedActor || event.target === selectedActor).length
  }, [capped, listedEntry, existenceQuery.data, fetchedEvents, selectedActor])
  // Names that differ only in how they are written ("Ada", "ada") are two actors here.
  const alsoWritten = useMemo(() => {
    const byFold = new Map<string, string[]>()
    for (const name of availableActors) {
      const key = name.trim().toLocaleLowerCase()
      if (key) byFold.set(key, [...(byFold.get(key) ?? []), name])
    }
    return byFold
  }, [availableActors])
  const variantsOf = (name: string) => (alsoWritten.get(name.trim().toLocaleLowerCase()) ?? []).filter((other) => other !== name)
  const twins = useMemo(() => [...alsoWritten.values()].filter((names) => names.length > 1), [alsoWritten])

  // The selected event can be changed from here, as in the other two views.
  const activeGraphId = useActiveGraphId()
  const editing = useKeyAccess('write:events')
  const updateEvent = useUpdateEvent()
  const [editedEvent, setEditedEvent] = useState<Event | null>(null)
  const { recorded } = editHistory
  const handleEventSave = async (updates: Partial<Event>, extras?: EventSaveExtras) => {
    if (!editedEvent) return
    const before = sourceEvents.find((event) => event.id === editedEvent.id) ?? editedEvent
    const outcome = await updateEvent.mutateAsync({
      id: before.id,
      ...(activeGraphId ? { graphId: activeGraphId } : {}),
      data: updates,
      ...(extras?.metadataPatch ? { metadataPatch: extras.metadataPatch } : {}),
    })
    if (outcome?.delivery === 'queued') recorded.queued(`edit "${before.description}"`, outcome)
    else recorded.eventEdited(before, { ...before, ...updates })
    setEditedEvent(null)
  }

  const [listOpen, setListOpen] = useState(false)
  const [listed, setListed] = useState(EVENT_LIST_STEP)
  const { list: eventList, reveal: revealEvents } = useFocusRevealed<HTMLOListElement>()
  useEffect(() => setListed(EVENT_LIST_STEP), [selectedActor])

  // The header's count: past a page, the actor's events (or matches) by the server's count.
  const headerCount = actorPartial ? actorTotal : actorStats.eventCount
  const hiddenByFilters = filtersActive && !actorPartial && unfilteredCount !== null && unfilteredCount > headerCount

  // The actor chosen, said once its events are read; a filter's effect on them
  // likewise. (The list before an actor is chosen is not filtered.)
  const isReading = eventsLoading || arcsLoading || actorLoading
  const count = `${headerCount.toLocaleString('en')} ${headerCount === 1 ? 'event' : 'events'}`
  useAnnounceSettled(
    selectedActor,
    isReading ? null : selectedActor ? (nothingShown && unfilteredCount === 0 ? `No one is called “${selectedActor}”` : `Showing ${selectedActor}, ${count}`) : `No actor chosen: ${actorCount.toLocaleString('en')} listed`,
    300
  )
  useAnnounceFilterResult(activeFilters, {
    shown: headerCount,
    total: unfilteredCount,
    pending: isReading || (capped && selectedActor !== '' && actorPagesQuery.isFetching),
    saidByView: selectedActor === '',
  })

  // A name chosen from the list goes with the list, and one in the selected
  // event's panel with the panel, and focus with it: it moves to the heading
  // of what the choice opened, once that is there.
  const headingRef = useRef<HTMLHeadingElement>(null)
  // (And "Load later events", which goes with the notice once all are read.)
  const placeKey = `${selectedActor}\n${actorPartial}`
  const placeShown = useRef(placeKey)
  useEffect(() => {
    if (placeShown.current === placeKey || isReading) return
    placeShown.current = placeKey
    if (!selectedActor || !focusWasLost()) return
    headingRef.current?.focus({ preventScroll: true })
    headingRef.current?.scrollIntoView?.({ block: 'nearest', behavior: scrollBehavior() })
  }, [placeKey, selectedActor, isReading])

  // The statistics are under the timeline, mostly past the fold: switched on,
  // they are brought into view, so that the button is seen to do something.
  const statsRef = useRef<HTMLDivElement>(null)
  const statsShown = useRef(showStats)
  useEffect(() => {
    if (statsShown.current === showStats) return
    statsShown.current = showStats
    if (!selectedActor) return
    announce(showStats ? 'Statistics shown, under the timeline' : 'Statistics hidden')
    if (showStats) statsRef.current?.scrollIntoView?.({ block: 'nearest', behavior: scrollBehavior() })
  }, [showStats, selectedActor])

  const handleActorSelect = useCallback((actor: string) => {
    // Choosing the actor that is already selected is not a switch: the
    // selection must survive it. The selector does call back on a re-pick, and
    // restoring from the remembered map there would replace the current
    // selection with a stale one.
    if (actor === selectedActor) return

    // Remember what was selected under the actor being left.
    if (selectedActor && selectedEvent) {
      setSelectionByActor((remembered) => ({
        ...remembered,
        [selectedActor]: selectedEvent.id,
      }))
    }

    // Restore what was selected under the actor being entered, if it is still
    // an event of that actor, unless the selection already is one of its
    // events (selected in another view). Otherwise nothing of its is selected.
    const involves = (event: Event | undefined) => event !== undefined && (event.actor === actor || event.target === actor)
    // Past a thousand, the events at hand are the last actor's, with the first page.
    const known = (id: string) => allEvents.find((event) => event.id === id) ?? fetchedEvents.find((event) => event.id === id)
    const current = selectedEventId ? known(selectedEventId) : undefined
    if (!involves(current)) {
      const rememberedId = selectionByActor[actor]
      const restored = rememberedId ? known(rememberedId) : undefined
      setSelectedEvent(involves(restored) ? restored! : null)
    }

    setSelectedActor(actor)
  }, [selectedActor, selectedEvent, selectedEventId, selectionByActor, allEvents, fetchedEvents, setSelectedEvent, setSelectedActor])

  const handleEventSelect = useCallback((event: Event) => {
    setSelectedEvent(event)
  }, [setSelectedEvent])

  const handleLayoutModeChange = useCallback((mode: 'chronological' | 'thematic') => {
    setLocalLayoutMode(mode)
    if (updateSessionData && sessionData?.viewportState) {
      updateSessionData({
        viewportState: {
          ...sessionData.viewportState,
          actorPerspective: {
            layout: mode,
            showStats
          }
        }
      })
    }
  }, [updateSessionData, sessionData, showStats])

  if (loadFailure && !eventsLoading && !arcsLoading) {
    return (
      <div className={`space-y-6 ${className}`}>
        <div className="bg-card border border-line rounded-lg shadow-sm p-6">
          <ViewLoadError
            what={loadFailure.what}
            error={loadFailure.error}
            onRetry={retryLoad}
            isRetrying={eventsQuery.isFetching || arcsQuery.isFetching || summaryQuery.isFetching || actorPagesQuery.isFetching}
          />
        </div>
      </div>
    )
  }

  if (eventsLoading || arcsLoading) {
    return (
      <div className={`space-y-6 ${className}`}>
        <div className="bg-card border border-line rounded-lg shadow-sm p-6" aria-busy="true">
          <span className="sr-only">Loading actors</span>
          <div className="animate-pulse">
            <div className="h-8 bg-subtle rounded w-1/3 mb-4"></div>
            <div className="h-12 bg-subtle rounded mb-4"></div>
            <div className="h-96 bg-subtle rounded"></div>
          </div>
          {loadIsSlow && <SlowLoadNotice onRetry={retryLoad} />}
        </div>
      </div>
    )
  }

  return (
    <div className={`space-y-6 ${className}`}>
      <EditStatusBar history={editHistory} />

      {/* Header with actor selection */}
      <div className="bg-card border border-line rounded-lg shadow-sm p-4 sm:p-6">
        <div className="flex flex-wrap justify-between items-start gap-4 mb-6">
          <div>
            {/* The breadcrumb and the navigation already name the view. */}
            <h2 className="sr-only">Actor Perspective</h2>
            {/* One line, for the input in use; the keys are in Help (?). */}
            <p className="text-xs text-ink-muted">
              Pick an actor, then select a mark to inspect it
              {singleKeys && <span className="[@media(pointer:coarse)]:hidden"> · C and T switch the layout, S the statistics</span>}
            </p>
          </div>
          
          {/* The one layout switch for this view (the toolbar's C and T keys
              drive the same session state). */}
          {selectedActor && (
            <div className="flex items-center space-x-2">
              <span className="text-sm text-ink-secondary">Layout:</span>
              <div className="flex bg-subtle border border-line rounded-lg p-1" role="group" aria-label="Actor timeline layout">
                <button
                  type="button"
                  onClick={() => handleLayoutModeChange('chronological')}
                  aria-pressed={layoutMode === 'chronological'}
                  aria-keyshortcuts={singleKeys ? 'C' : undefined}
                  title={keyHint('Chronological layout (C)')}
                  className={`px-3 py-1 min-h-9 text-sm rounded-md transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-selected ${
                    layoutMode === 'chronological'
                      ? 'bg-card text-ink shadow-sm'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  Chronological
                </button>
                <button
                  type="button"
                  onClick={() => handleLayoutModeChange('thematic')}
                  aria-pressed={layoutMode === 'thematic'}
                  aria-keyshortcuts={singleKeys ? 'T' : undefined}
                  title={keyHint('Thematic layout (T)')}
                  className={`px-3 py-1 min-h-9 text-sm rounded-md transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-selected ${
                    layoutMode === 'thematic'
                      ? 'bg-card text-ink shadow-sm'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  Thematic
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Actor selector */}
        <ActorSelector
          actors={availableActors}
          selectedActor={selectedActor}
          onActorSelect={handleActorSelect}
          className="mb-6"
        />
        {selectedActor && nothingShown === false && variantsOf(selectedActor).length > 0 && (
          <p className="-mt-3 mb-3 text-xs text-ink-secondary" data-testid="actor-also-written">
            Also written{' '}
            {variantsOf(selectedActor).map((name, i) => (
              <span key={name}>
                {i > 0 && ', '}
                <ActorLink name={name} />
              </span>
            ))}
            : counted as another actor.
          </p>
        )}
        {/* The picker holds the summary's first page: say so, and how to reach the rest. */}
        {capped && actorCount > ACTOR_SUMMARY_LIMIT && (
          <p className="-mt-4 text-xs text-ink-muted" data-testid="actor-picker-limit">
            The picker holds the {ACTOR_SUMMARY_LIMIT.toLocaleString()} most involved of the graph’s{' '}
            {actorCount.toLocaleString()} actors and targets. Any other opens from an event’s actor or target.
          </p>
        )}

      </div>

      {/* Actor timeline visualization */}
      {selectedActor && actorEvents.length > 0 && (
        <div ref={setTimelineContainer} className="bg-card border border-line rounded-lg shadow-sm p-4 sm:p-6">
          <div className="flex flex-wrap justify-between items-baseline gap-x-4 gap-y-1 mb-4">
            <h3 ref={headingRef} tabIndex={-1} className="font-display text-xl font-semibold text-ink">
              Timeline for {selectedActor}
            </h3>
            {/* The figures that matter at a glance, in one line; the full
                statistics follow the timeline (the actor's history comes first). */}
            <div className="font-mono-code text-xs text-ink-muted">
              {/* Past a page, the actor's events (or its matches) are the server's count, not those loaded.
                  The figures after it are the server's too when its totals stand for the actor's;
                  otherwise they are the loaded events', and say so. */}
              {headerCount.toLocaleString()}
              {hiddenByFilters && <> of {unfilteredCount!.toLocaleString()}</>}{' '}
              {headerCount === 1 && !hiddenByFilters ? 'event' : 'events'}
              {actorPartial && actorEntry && <> ({actorEvents.length.toLocaleString()} loaded)</>}
              {actorPartial && !actorEntry ? <> · of the {actorEvents.length.toLocaleString()} loaded: </> : ' · '}
              {actorStats.relationshipMetrics.asActor.toLocaleString()} as actor ·{' '}
              {actorStats.relationshipMetrics.asTarget.toLocaleString()} as target
              {actorStats.timeSpan && (
                <> · {[...new Set([historicalYear(actorStats.timeSpan.start), historicalYear(actorStats.timeSpan.end)])].join('–')}</>
              )}
              {' '}· {relevantArcs.length} {relevantArcs.length === 1 ? 'arc' : 'arcs'}
            </div>
          </div>

          {/* Not every event of the actor's is read yet: say so, and read on (#106). */}
          {actorPartial && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-subtle px-3 py-2 text-xs text-ink-secondary">
              <p role="status" data-testid="actor-partial-notice">
                The {pagedActorEvents.length.toLocaleString()} earliest of {selectedActor}’s{' '}
                {actorTotal.toLocaleString()} events{serverFilter ? ' that match the filters' : ''} are shown on
                the timeline.
              </p>
              <button
                type="button"
                // Not disabled: the focus would go with it.
                onClick={() => {
                  if (!actorPagesQuery.isFetchingNextPage) void actorPagesQuery.fetchNextPage()
                }}
                aria-disabled={actorPagesQuery.isFetchingNextPage || undefined}
                className="rounded-md border border-line bg-card px-2.5 py-1 font-medium text-ink-secondary hover:bg-subtle hover:text-ink aria-disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
              >
                {actorPagesQuery.isFetchingNextPage
                  ? 'Loading…'
                  : actorPagesQuery.isFetchNextPageError
                    ? 'Loading failed: try again'
                    : 'Load later events'}
              </button>
            </div>
          )}

          <div className="transition-all duration-500 ease-in-out overflow-x-auto">
            <ActorTimeline
              events={actorEvents}
              arcs={relevantArcs}
              actor={selectedActor}
              layoutMode={layoutMode}
              width={timelineWidth}
              height={340}
              onEventSelect={handleEventSelect}
              selectedEventId={selectedEvent?.id ?? null}
              className="w-full"
            />
          </div>

          {/* Selected event details */}
          {selectedEvent && (
            <section
              aria-label="Selected event"
              className="mt-6 p-4 bg-subtle text-ink border border-selected/35 rounded-lg"
            >
              <h4 className="text-base font-semibold text-ink mb-2">Selected event</h4>
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 text-sm">
                <div className="sm:col-span-2">
                  <dt className="text-xs font-medium text-ink-muted">Description</dt>
                  <dd className="text-ink">{selectedEvent.description}</dd>
                </div>
                <div>
                  <dt className="text-xs font-medium text-ink-muted">Actor</dt>
                  <dd className="text-ink">{selectedEvent.actor === selectedActor ? selectedEvent.actor : <ActorLink name={selectedEvent.actor} />}</dd>
                </div>
                <div>
                  <dt className="text-xs font-medium text-ink-muted">Target</dt>
                  <dd className="text-ink">{selectedEvent.target === selectedActor ? selectedEvent.target : <ActorLink name={selectedEvent.target} />}</dd>
                </div>
                <div>
                  <dt className="text-xs font-medium text-ink-muted">Timestamp</dt>
                  <dd className="font-mono-code text-ink">{formatEventDate(selectedEvent)}</dd>
                </div>
                <div>
                  <dt className="text-xs font-medium text-ink-muted">Role</dt>
                  <dd>
                    <span className={`inline-block px-2 py-0.5 rounded-full text-xs font-medium ${
                      selectedEvent.actor === selectedActor
                        ? 'bg-blue-100 text-blue-800'
                        : 'bg-green-100 text-green-800'
                    }`}>
                      {selectedEvent.actor === selectedActor ? 'Actor' : 'Target'}
                    </span>
                  </dd>
                </div>
              </dl>
              <div className="mt-4 flex flex-wrap gap-2">
                <button type="button" onClick={() => setEditedEvent(selectedEvent)} {...gated(editing)} className={PANEL_BUTTON}>
                  Edit event
                </button>
                <Link to={`/timeline?event=${encodeURIComponent(selectedEvent.id)}`} className={PANEL_BUTTON}>
                  Show on the timeline
                </Link>
                <Link to={`/causal-graph?event=${encodeURIComponent(selectedEvent.id)}`} className={PANEL_BUTTON}>
                  Show its causes and effects
                </Link>
              </div>
            </section>
          )}

          {/* The same history to read in order, each title in full. */}
          <details className="mt-4 text-sm" open={listOpen} onToggle={(toggled) => setListOpen(toggled.currentTarget.open)}>
            <summary className="cursor-pointer rounded-sm [@media(pointer:coarse)]:py-3 font-medium text-ink-secondary hover:text-ink focus-visible:outline-2 focus-visible:outline-selected">
              Read the events in order
            </summary>
            {listOpen && (
              <>
                <ol ref={eventList} className="mt-2 divide-y divide-line" aria-label={`${selectedActor}’s events in order`}>
                  {actorEvents.slice(0, listed).map((event) => (
                    <li key={event.id}>
                      <button
                        type="button"
                        onClick={() => handleEventSelect(event)}
                        aria-pressed={event.id === selectedEvent?.id}
                        className={`flex w-full flex-wrap items-baseline gap-x-3 rounded-sm px-1 py-1.5 text-left hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected ${event.id === selectedEvent?.id ? 'bg-selected/10' : ''}`}
                      >
                        <span className="font-mono-code shrink-0 text-xs text-ink-muted">{formatEventDate(event)}</span>
                        <span className="min-w-0 flex-1 basis-60 text-ink">{event.description}</span>
                      </button>
                    </li>
                  ))}
                </ol>
                {actorEvents.length > listed && (
                  <button
                    type="button"
                    onClick={() => {
                      revealEvents(listed)
                      setListed(listed + EVENT_LIST_STEP)
                    }}
                    className={`mt-2 ${PANEL_BUTTON}`}
                  >
                    Show more of the {actorEvents.length.toLocaleString()}
                  </button>
                )}
              </>
            )}
          </details>
        </div>
      )}

      {/* Actor statistics, after the actor's timeline (S shows or hides them) */}
      {selectedActor && showStats && !nothingShown && (
        <div ref={statsRef} className="scroll-mb-20 bg-card border border-line rounded-lg shadow-sm p-4 sm:p-6">
          <ActorStats actor={selectedActor} stats={actorStats} />
        </div>
      )}

      {/* The actor's events are on their way (a graph past a thousand). */}
      {actorLoading && (
        <div className="bg-card border border-line rounded-lg shadow-sm p-6" aria-busy="true">
          <p className="text-ink-secondary">Loading {selectedActor}’s events…</p>
        </div>
      )}

      {/* Nothing to show: hidden by the filters, or no such actor. */}
      {nothingShown && (
        <div className="bg-card border border-line rounded-lg shadow-sm p-6">
          {filtersActive && unfilteredCount !== 0 ? (
            <EmptyGraphState kind="filtered" noun={`events of ${selectedActor}`} onClearFilters={clearFilters} headingRef={headingRef} />
          ) : (
            <div className="mx-auto max-w-prose py-12 text-center" data-testid="unknown-actor">
              <h3 ref={headingRef} tabIndex={-1} className="font-display text-xl font-semibold text-ink">No one is called “{selectedActor}”</h3>
              <p className="mt-2 text-sm text-ink-secondary">
                {variantsOf(selectedActor).length > 0 ? (
                  <>
                    Did you mean{' '}
                    {variantsOf(selectedActor).map((name, i) => (
                      <span key={name}>
                        {i > 0 && ' or '}
                        <ActorLink name={name} />
                      </span>
                    ))}
                    ? Capitals count in a name.
                  </>
                ) : (
                  'No event in this graph has that actor or target. Choose another above.'
                )}
              </p>
            </div>
          )}
        </div>
      )}

      {/* No actor selected: the actors themselves, most involved first, so
          the view opens on something to choose rather than an instruction. */}
      {!selectedActor && (
        <div className="bg-card border border-line rounded-lg shadow-sm p-4 sm:p-6">
          {actorIndex.length === 0 ? (
            <EmptyGraphState kind="empty" />
          ) : (
            <>
              <h3 className="font-display text-xl font-semibold text-ink">Actors in this graph</h3>
              <p className="mt-1 text-sm text-ink-secondary">
                Most involved first. Choose one to see its history from its side.
                {filtersActive && ' Counts cover the whole history, not only what the filters show.'}
              </p>
              {twins.length > 0 && (
                <p className="mt-1 text-xs text-ink-secondary" data-testid="actor-twins">
                  Counted apart, though the names differ only in capitals or spaces:{' '}
                  {twins.slice(0, 3).map((names) => names.map((name) => `“${name}”`).join(' and ')).join('; ')}
                  {twins.length > 3 && `; and ${(twins.length - 3).toLocaleString()} more`}.
                </p>
              )}
              <ul className="mt-4 grid gap-x-6 sm:grid-cols-2 xl:grid-cols-3" aria-label="Actors, most involved first">
                {actorIndex.slice(0, ACTOR_INDEX_LIMIT).map(entry => (
                  <li key={entry.name} className="border-b border-line last:border-b-0 sm:[&:nth-last-child(-n+2)]:border-b-0">
                    <button
                      type="button"
                      onClick={() => handleActorSelect(entry.name)}
                      className="group flex w-full items-baseline justify-between gap-3 py-2.5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-selected rounded-sm"
                    >
                      <span className="min-w-0 truncate font-medium text-ink group-hover:text-baseline">{entry.name}</span>
                      <span className="shrink-0 font-mono-code text-xs text-ink-muted">
                        {entry.count} {entry.count === 1 ? 'event' : 'events'} · {entry.span}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {actorCount > ACTOR_INDEX_LIMIT && (
                <p className="mt-3 text-sm text-ink-muted">
                  And {(actorCount - ACTOR_INDEX_LIMIT).toLocaleString()} more
                  {actorCount > ACTOR_SUMMARY_LIMIT
                    ? `: the actor picker above holds the ${ACTOR_SUMMARY_LIMIT.toLocaleString()} most involved.`
                    : ' in the actor picker above.'}
                </p>
              )}
            </>
          )}
        </div>
      )}

      {editedEvent && (
        <EventDetailModal event={editedEvent} isOpen graphId={activeGraphId} onClose={() => setEditedEvent(null)} onSave={handleEventSave} />
      )}
    </div>
  )
}