import { useCallback, useEffect, useMemo, useRef } from 'react'
import { FilterPanel } from './FilterPanel'
import type { FilterState as PanelFilterState } from './FilterPanel'
import { SearchInterface } from './SearchInterface'
import type { SearchSuggestion } from './SearchInterface'
import { ActiveFilters } from './ActiveFilters'
import {
  fromPanelFilters,
  filtersEqual,
  toPanelFilters
} from './filterUtils'
import { useEvents, VIEW_EVENT_LIMIT } from '@/hooks/useEvents'
import { useArcs } from '@/hooks/useArcs'
import { useActorSummary, ACTOR_SUMMARY_LIMIT } from '@/hooks/useActorEvents'
import { useGlobalStore } from '@/stores/globalStore'
import { useShallow } from 'zustand/react/shallow'
import { useWorldCalendar } from '@/stores/worldCalendarStore'
import { type AxisTime, compareAxisTime, isoOfAxisTime, toAxisTime } from '@althistory/calendar'
import { eventConfidence } from '@/components/timeline/eventInspectorUtils'
import { dateFieldValue } from '@/utils/dateField'
import { focusedOpener, restoreFocus } from '@/components/modals/useDialog'

function unique(values: string[]): string[] {
  return Array.from(new Set(values))
}

function suggestionId(type: SearchSuggestion['type'], value: string): string {
  return `${type}:${value}`
}

/**
 * The toolbar's `filterPanelOpen` toggle used to flip a store flag that nothing
 * rendered. This is the mount point: it reads the global filter state, fetches
 * the unfiltered collections for the option lists, and renders the panel plus
 * the debounced search box. All state flows to/from the store so the views can
 * read the same `activeFilters`.
 */
export function FilterPanelContainer() {
  const {
    activeFilters,
    setFilters,
    setFilterPanelOpen
  } = useGlobalStore(useShallow((state) => ({ activeFilters: state.activeFilters, setFilters: state.setFilters, setFilterPanelOpen: state.setFilterPanelOpen })))

  const { data: events = [] } = useEvents({ limit: VIEW_EVENT_LIMIT })
  const { data: arcs = [] } = useArcs()
  // Past the list route's thousand, the names to pick from and the span are
  // the server's summary of every event's actors (#106), not the first page's.
  const capped = events.length >= VIEW_EVENT_LIMIT
  const { data: summary } = useActorSummary(capped)
  const actorSummary = capped ? summary?.actors : undefined

  // Bounds are written in the world calendar shown, and rewritten when it changes.
  const calendar = useWorldCalendar()
  const panelFilters = useMemo(
    () => toPanelFilters(activeFilters, calendar),
    [activeFilters, calendar]
  )

  const handleFiltersChange = useCallback((next: PanelFilterState) => {
    const mapped = fromPanelFilters(next, calendar)
    if (!filtersEqual(mapped, activeFilters)) {
      setFilters(mapped)
    }
  }, [activeFilters, setFilters, calendar])

  const availableActors = useMemo(
    () =>
      actorSummary
        ? actorSummary.map((entry) => entry.name).sort()
        : unique(events.flatMap(event => [event.actor, event.target])).sort(),
    [events, actorSummary]
  )

  const availableTargets = useMemo(
    () =>
      actorSummary
        ? actorSummary.filter((entry) => entry.asTarget > 0).map((entry) => entry.name).sort()
        : unique(events.map(event => event.target)).sort(),
    [events, actorSummary]
  )

  const timeRange = useMemo(() => {
    if (events.length === 0) {
      return { start: '', end: '' }
    }
    // Exact bigint axis times: a deep moment's getTime() is a rounded double,
    // and `new Date` of it past 8.64e15 is invalid.
    const moments = actorSummary
      ? [...events.map((event) => event.timestamp), ...actorSummary.flatMap((entry) => [entry.first, entry.last])]
      : events.map((event) => event.timestamp)
    const times = moments
      .map(moment => toAxisTime(moment))
      .filter((time): time is AxisTime => time !== null)
    if (times.length === 0) {
      return { start: '', end: '' }
    }
    const first = times.reduce((a, b) => (compareAxisTime(b, a) < 0 ? b : a))
    const last = times.reduce((a, b) => (compareAxisTime(b, a) > 0 ? b : a))
    return {
      start: dateFieldValue(isoOfAxisTime(first), 'date', { calendar: null }),
      end: dateFieldValue(isoOfAxisTime(last), 'date', { calendar: null })
    }
  }, [events, actorSummary])

  const unratedEvents = useMemo(
    () => ({ none: events.filter((event) => eventConfidence(event) === null).length, of: events.length, partial: capped }),
    [events, capped]
  )

  const suggestions = useMemo((): SearchSuggestion[] => {
    const eventSuggestions = events.map(event => ({
      id: suggestionId('event', event.id),
      text: event.description,
      type: 'event' as const,
      description: `${event.actor} -> ${event.target}`
    }))
    const arcSuggestions = arcs.map(arc => ({
      id: suggestionId('arc', arc.id),
      text: arc.name,
      type: 'arc' as const,
      description: arc.description
    }))
    const actorSuggestions = availableActors.map(actor => ({
      id: suggestionId('actor', actor),
      text: actor,
      type: 'actor' as const
    }))
    const targetSuggestions = availableTargets.map(target => ({
      id: suggestionId('target', target),
      text: target,
      type: 'target' as const
    }))
    return [...eventSuggestions, ...arcSuggestions, ...actorSuggestions, ...targetSuggestions]
  }, [events, arcs, availableActors, availableTargets])

  const handleClose = useCallback(() => setFilterPanelOpen?.(false), [setFilterPanelOpen])

  // Opened, the panel takes the focus: to the search box, or on a touch screen
  // to its heading, where the box would bring up the keyboard over the panel.
  // Closed from inside, it gives it back to the button that opened it.
  const panelRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const opener = focusedOpener()
    const panel = panelRef.current
    const touch = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)')?.matches
    const start = panel?.querySelector<HTMLElement>(touch ? '[data-filter-heading]' : '[role="combobox"]')
    start?.focus({ preventScroll: true })
    return () => {
      if (!focusedOpener() || panel?.contains(document.activeElement)) restoreFocus(opener)
    }
  }, [])

  // One dismiss control at every breakpoint: the panel header's Close button
  // flips the same `uiState.filterPanelOpen` flag as the toolbar's
  // Hide/Show Filters toggle, and MainLayout unmounts the panel when it is off,
  // so closing on desktop gives the column back to the view.
  return (
    <aside
      ref={panelRef}
      className="fixed inset-y-0 right-0 z-40 w-80 max-w-full shrink-0 overflow-y-auto border-l border-line bg-card text-ink shadow-xl lg:order-last lg:static lg:z-auto lg:shadow-none"
      aria-label="Filter panel"
    >
      <FilterPanel
        filters={panelFilters}
        onFiltersChange={handleFiltersChange}
        availableActors={availableActors}
        availableTargets={availableTargets}
        timeRange={timeRange}
        unratedEvents={events.length > 0 ? unratedEvents : undefined}
        onClose={handleClose}
        search={
          <SearchInterface
            value={panelFilters.searchQuery}
            onChange={(value) => handleFiltersChange({ ...panelFilters, searchQuery: value })}
            suggestions={suggestions}
            placeholder="Search events, arcs, or actors..."
          />
        }
      />
      {/* The lists hold the summary's first page: the search reaches the rest. */}
      {capped && summary && summary.total > ACTOR_SUMMARY_LIMIT && (
        <p className="px-4 pb-4 text-xs text-ink-muted" data-testid="filter-names-limit">
          The actor and target lists hold the {ACTOR_SUMMARY_LIMIT.toLocaleString()} most involved of the graph’s{' '}
          {summary.total.toLocaleString()} names. The search finds any of them.
        </p>
      )}
    </aside>
  )
}

/**
 * Always-visible indicator for the global filter state. Removing a tag for a
 * multi-select filter drops that value; removing a scalar filter resets it to
 * its neutral default.
 */
export function ActiveFiltersBar({ className = '' }: { className?: string }) {
  const {
    activeFilters,
    updateFilters,
    clearFilters
  } = useGlobalStore(useShallow((state) => ({ activeFilters: state.activeFilters, updateFilters: state.updateFilters, clearFilters: state.clearFilters })))

  const calendar = useWorldCalendar()
  const panelFilters = useMemo(
    () => toPanelFilters(activeFilters, calendar),
    [activeFilters, calendar]
  )

  const handleRemoveFilter = useCallback((key: keyof PanelFilterState, value?: unknown) => {
    switch (key) {
      case 'actors':
        updateFilters({ actors: panelFilters.actors.filter(actor => actor !== value) })
        break
      case 'targets':
        updateFilters({ targets: panelFilters.targets.filter(target => target !== value) })
        break
      case 'eventTypes':
        updateFilters({ eventTypes: panelFilters.eventTypes.filter(type => type !== value) })
        break
      case 'arcLevels':
        updateFilters({ arcLevels: panelFilters.arcLevels.filter(level => level !== value) })
        break
      case 'searchQuery':
        updateFilters({ searchQuery: '' })
        break
      case 'dateRange':
        updateFilters({ dateRange: null })
        break
      case 'confidenceThreshold':
        updateFilters({ confidenceThreshold: 0 })
        break
      case 'causalWeightRange':
        updateFilters({ causalWeightRange: [0, 1] })
        break
    }
  }, [panelFilters, updateFilters])

  return (
    <ActiveFilters
      filters={panelFilters}
      onRemoveFilter={handleRemoveFilter}
      onClearAll={clearFilters}
      className={className}
    />
  )
}
