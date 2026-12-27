import React, { useMemo, useRef, useState, useEffect, useCallback, useId, memo } from 'react'
import * as d3 from 'd3'
import { instantScale, type InstantScale } from '@/utils/timeScale'
import { allowedX, glideTo, plotXOf, rangeShown, setZoomQuietly, zoomTransformAt } from './plotZoom'
import { Event, Arc, TimeRange } from '@/types'
import { PressureWithContext } from '@/types/pressure'
import { type ArcWithUIState, calculateArcHierarchy, processArcsWithUIState } from './arcHierarchyUtils'
import { axisTicks, fitAxis, formatDuration } from '@/utils/d3Calculations'
import { useWorldCalendar } from '@/stores/worldCalendarStore'
import { maxZoomFor, paddedExtent, rangeAroundEvent } from './timelineExtent'
import { recallTimelineView, rememberTimelineView } from './timelineViewMemory'
import EventArcAssignment from './EventArcAssignment'
import PressureIndicators from './PressureIndicators'
import { atLeast, pickMoment, stepOfView, withinHalfStep, type PickedMoment } from './snapToView'
import { TimelineEvent } from './TimelineEvent'
import { TimelineArc, type ArcResizeEdge } from './TimelineArc'
import { useTimelineScales } from '@/hooks/useTimelineScales'
import { useTimelineEventHandlers } from '@/hooks/useTimelineEventHandlers'
import { computeTimeWindow, filterArcsInWindow, filterPressuresInWindow } from './timelineVirtualization'
import {
  barText,
  countBefore,
  CROWDED_EVENTS,
  countsFor,
  crowdedAbove,
  eventsByTime,
  eventsWithin,
  missingEvents,
  missingIn,
  periodBars,
  periodKeyPrefix,
  type PeriodBar,
  type Span,
} from './timelineDensity'
import { TimelinePeriodBars, type DrawnBar } from './TimelinePeriodBars'
import type { EventPeriods } from '@/services/api'
import type { TimelinePeriods } from '@/hooks/useTimelineEvents'
import { pressuresOnDrawnArcs } from '@/utils/pressureVisualization'
import { formatHistoricalDateAt, formatHistoricalTimestamp, formatEventDate, formatHistoricalEnd } from '@/utils/historicalTime'
import { measureLabelInk, measureLabelWidth } from './labelWidth'
import { useFontEpoch } from './useFontEpoch'
import { PLATE_MIN_FONT_SIZE, PLATE_ONLY_ASCENT, PLATE_PAD, type PlacedLabelBox, type PlateSize } from './pinnedLabel'
import { planSelectionPlate, shortenedPlateTexts, type PlateLink } from './selectionPlate'
import { layoutEventLabels, truncateLabel, PRIORITY_LABEL_MAX_CHARS, BESIDE_PX, LABEL_FONT_SIZE, TIMELINE_BELOW_ROW_OFFSETS, TIMELINE_LABEL_CONFIG } from './eventLabelLayout'
import { tooltipPlacement } from './tooltipPlacement'
import { useLiveChangesStore } from '@/stores/liveChangesStore'
import {
  ARC_BAR_HEIGHT,
  DEFAULT_TIMELINE_MARGIN,
  mainAxisMaxTicks,
  DIVERGENCE_BAND_HEIGHT,
  EVENT_STEM_LENGTH,
  arcRowY,
  COARSE_POINTER,
  computeTimelineLayout,
  DOCKED_SHEET_BELOW_PX,
  NARROW_ARC_PX,
  PLATE_ONLY_ROWS,
} from './timelineLayout'
import {
  computeRipple,
  computeReach,
  reachRadius,
  restingLinkOpacity,
  RIPPLE_OPACITY,
  linkPath,
  linkStrokeWidth,
  linkSpansInBands,
  LINK_DASH,
  type TimelineLink,
} from './timelineLinks'
import {
  arcLanes,
  eventLane,
  navModelOf,
  nearestItem,
  keyboardTimeStep,
  markSpan,
  navigate,
  movedArcBounds,
  offsetByStep,
  parseMarkKey,
  resizedArcBounds,
  eventMarkKey,
  arcMarkKey,
  type MarkKey,
  type NavMove,
  type TimeStep,
} from './timelineNavigation'
import { type DatePrecision, type AxisTime, datePrecisionOf, addInstantMs, axisOf, compareInstants, instantOfAxisTime, msApart, toAxisTime, toInstant } from '@althistory/calendar'
import { restartTouch, type TouchPoint } from './touchRestart'
import { useNearTap } from './nearTap'
import { CANVAS_TOUCH_ACTION, scrollPageOnSteepSwipe } from './pageScroll'

/**
 * A branch's baseline, drawn as a ghosted lane under the active events.
 *
 * `events` is the baseline's history on the same time scale; `divergence` is
 * the point where the branch departs from it, drawn as a permanent amber
 * landmark. Active events after the divergence with no counterpart in
 * `events` are drawn as the branch's own.
 */
export interface TimelineGhost {
  /** The baseline's name, shown on its lane ("Baseline: <label>"). */
  label: string
  events: Event[]
  divergence?: Date | null
  /** The id of the event the point of divergence names, when this graph has it: its label is protected. */
  divergenceEventId?: string | null
  /** How many events each stretch of the baseline holds, when `events` is only a part of it. */
  counts?: EventPeriods | null
  /**
   * The ids of the events only the branch and only the baseline has, when
   * either is larger than what is loaded of it: an event that is not among
   * those loaded may still be there.
   */
  differing?: { own: ReadonlySet<string>; dropped: ReadonlySet<string> } | null
}

/** How the canvas draws its events: each as a mark, stretches of them as bars, or marks with bars for what is not loaded. */
export type TimelineDrawnAs = 'marks' | 'bars' | 'marks-and-bars'

export interface TimelineProps {
  events: Event[]
  arcs: Arc[]
  /**
   * How many events each stretch of the history holds, when `events` is only
   * a part of it: what is not loaded is drawn as bars with their counts.
   */
  periods?: TimelinePeriods | null
  /** A text search is on: `events` are what it found, and stay marks for longer before they are drawn as bars. */
  searched?: boolean
  /** Told when the canvas changes how it draws the events (see TimelineDrawnAs). */
  onDrawnAsChange?: (drawnAs: TimelineDrawnAs) => void
  pressures?: PressureWithContext[]
  width?: number
  /**
   * Whether `width` is the measured width of the space the canvas has (the
   * default), or a placeholder its parent gives before it has measured. The
   * opening zoom on a phone waits for the measured width: run against a
   * placeholder, it was spent on a canvas the phone never shows (#142).
   */
  widthMeasured?: boolean
  /**
   * Minimum SVG height. The canvas always grows to fit what it draws (arc
   * rows, label rows, the event track, the baseline lane, the axis), so a
   * parent can omit this; see timelineContentHeight() in timelineLayout.ts.
   * Height beyond the content is left below the axis, never between the arcs
   * and the event track.
   */
  height?: number
  margin?: { top: number; right: number; bottom: number; left: number }
  fitToViewTrigger?: number
  /**
   * What this timeline is a view of (the graph's id). Its stretch of time in
   * view is kept under this name, so the same history opens where it was left
   * after another view was open; under another name the view starts afresh.
   */
  viewKey?: string
  /**
   * The filters behind `events`, as text; empty for none. When it changes and
   * a match is out of view, the view moves to show every match, and the view
   * from before the filters comes back once they are cleared.
   */
  filterKey?: string
  /** Zoom to this event and its nearest neighbour in time, once per `token`. */
  zoomTo?: { eventId: string; token: number } | null
  onEventSelect?: (event: Event) => void
  onArcSelect?: (arc: Arc) => void
  onPressureSelect?: (pressure: PressureWithContext) => void
  onPressureHover?: (pressure: PressureWithContext | null) => void
  /**
   * The stretch of time in view, as zooming and panning change it (and when
   * the extent does). `atMaxZoom`: the timeline cannot zoom in further.
   */
  onTimeRangeChange?: (range: TimeRange, view?: { atMaxZoom: boolean }) => void
  /**
   * A new event at a point of the canvas, and an event moved to one. The date
   * is a round one, as fine as the zoom can tell apart, and `precision` says
   * how much of it that is (a year picked over a century is only a year).
   */
  onEventCreate?: (timestamp: Date, precision?: DatePrecision) => void
  onEventDrag?: (event: Event, newTimestamp: Date, precision?: DatePrecision) => void
  onArcExpand?: (arc: Arc) => void
  onArcCollapse?: (arc: Arc) => void
  onArcCreate?: (timeRange: TimeRange) => void
  onArcResize?: (arc: Arc, newBounds: { start: Date; end: Date }) => void
  /**
   * Live guardrail for the drag preview: given a prospective drop, return why
   * it would be refused (shown on the preview before release) or null if it is
   * valid. The commit itself is still decided by onEventDrag / onArcResize.
   */
  getEventDragViolation?: (event: Event, newTimestamp: Date) => string | null
  getArcResizeViolation?: (arc: Arc, newBounds: { start: Date; end: Date }) => string | null
  onEventAssignToArc?: (event: Event, arc: Arc) => void
  onEventContextMenu?: (event: Event, position: { x: number; y: number }) => void
  onArcContextMenu?: (arc: Arc, position: { x: number; y: number }) => void
  /**
   * The ids of the events that are the evidence of the selected pressure.
   *
   * The exploration panel's "highlight evidence" button sets them; without a
   * mark for them the button changed nothing anyone could see.
   */
  highlightedEventIds?: Set<string>
  selectedEventId?: string | null
  /**
   * The arc selected outside the canvas (the inspector, or an arc just
   * created). When it changes the canvas highlights it and opens every arc
   * above it, so a sub-arc is not left folded away under a collapsed parent.
   */
  selectedArcId?: string | null
  showPressureIndicators?: boolean
  /** When the active graph is a branch: its baseline, ghosted beneath (see TimelineGhost). */
  ghost?: TimelineGhost
  /**
   * The causal links between the events. Drawn in a band under the track;
   * selecting an event traces its ripple through them (see timelineLinks.ts).
   */
  links?: TimelineLink[]
  /**
   * Where the open graph's branches depart from it: an outlined amber diamond
   * each, in the divergence band. Lighter than the open branch's own full-height
   * divergence line, so "a what-if splits off here" and "you are in a what-if"
   * stay distinct.
   */
  branchMarks?: Array<{ id: string; label: string; date: Date }>
  className?: string
}

/** The element currently under the pointer (or keyboard focus), with its inner-SVG position. */
type HoveredElement =
  | { kind: 'event'; event: Event; x: number; y: number }
  | { kind: 'arc'; arc: ArcWithUIState; x: number; y: number }
  | { kind: 'period'; bar: PeriodBar; x: number; y: number }

/** A gesture in progress, resolved against the shared time scale on mouseup. */
type TimelineDrag =
  | { type: 'event'; event: Event }
  | { type: 'arc-resize'; arc: Arc; edge: ArcResizeEdge; y: number }

/**
 * Where an in-progress drag would land, drawn as a ghost over the canvas so
 * the user sees the target date (and any guardrail it would hit) before
 * releasing. Positions are inner-SVG coordinates.
 */
type DragPreview =
  | { kind: 'event'; event: Event; x: number; timestamp: Date; precision: DatePrecision; violation: string | null }
  | {
      kind: 'arc-resize'
      arc: Arc
      edge: ArcResizeEdge
      x1: number
      x2: number
      y: number
      bounds: { start: Date; end: Date }
      violation: string | null
    }

/** What is known of a date moved by whole steps: the finer of what was known of it and the step's own unit. */
function finerPrecision(known: DatePrecision, unit: TimeStep['unit']): DatePrecision {
  if (known === 'day' || (unit !== 'year' && unit !== 'month')) return 'day'
  return known === 'month' || unit === 'month' ? 'month' : 'year'
}

/** A range's exact ends. */
const spanOf = ({ start, end }: TimeRange): Span => ({ start: axisOf(start) ?? 0n, end: axisOf(end) ?? 0n })

/** What is not loaded is drawn by itself, beside the marks for what is. */
const NONE_LOADED = eventsByTime([])
/** Marks another writer just changed stay marks among the bars, unless they are this many (an import). */
const MOST_FRESH_MARKS = 50
/** So do a branch's own events. */
const MOST_OWN_MARKS = 100
/** After a bar was opened, a double-click's second press creates no event. */
const BAR_CLICK_ECHO_MS = 500

/** Clamp an arc resize so the moved edge never crosses the other one. */
function resizedBounds(arc: Arc, edge: ArcResizeEdge, timestamp: Date): { start: Date; end: Date } {
  return resizedArcBounds(arc.start_time, arc.end_time, edge, timestamp)
}

/**
 * Below this viewport width the device is a phone, and the timeline opens
 * zoomed in rather than fitted (#108). It is the window's width, not the
 * canvas's: on a desktop, side panels can leave the canvas as narrow as a
 * phone's, and a mouse can point at marks that close together (#142).
 */
const PHONE_VIEWPORT_PX = 640
/** The spacing per event that the opening zoom aims for: a touch target. */
const TOUCH_SPACING_PX = 44

/** A phone-sized window, or a primary pointer that is a finger: the devices the opening zoom is for. */
function opensZoomedForTouch(): boolean {
  if (typeof window === 'undefined') return false
  if (window.innerWidth < PHONE_VIEWPORT_PX) return true
  return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
}

/** Pointer travel (px) required before a mousedown is treated as a drag rather than a click. */
const DRAG_THRESHOLD_PX = 3

/** How far the timeline zooms out, from the whole extent (1). How far it zooms in is maxZoomFor's to say. */
const MIN_ZOOM = 0.5

/** Two ranges within a thousandth of the first's span of each other, at both ends. */
function nearlySameRange(a: TimeRange, b: TimeRange): boolean {
  const slack = Math.abs(msApart(a.start, a.end)) / 1000
  return Math.abs(msApart(a.start, b.start)) <= slack && Math.abs(msApart(a.end, b.end)) <= slack
}

/** Back to the whole extent. */
function zoomToWhole(svgEl: SVGSVGElement, zoom: d3.ZoomBehavior<SVGSVGElement, unknown>): void {
  glideTo(svgEl, zoom, d3.zoomIdentity)
}

/**
 * The view to keep when the extent changes under a zoomed or panned
 * timeline: the same stretch of time, now `k` times the new extent, at the
 * transform (`k`, `x`) that shows it. Where the zoom's limits do not allow
 * that transform (too far in, or past the new extent's edge), the nearest
 * they allow. Null when the stretch no longer meets the extent. (A view of
 * the whole extent is not kept: it follows the new one.)
 */
function viewOf(
  visible: TimeRange,
  next: TimeRange,
  innerWidth: number,
  maxZoom: number
): { range: TimeRange; k: number; x: number } | null {
  if (compareInstants(visible.end, next.start) <= 0 || compareInstants(next.end, visible.start) <= 0) return null
  const nextSpan = msApart(next.start, next.end)
  let span = msApart(visible.start, visible.end)
  if (!(nextSpan > 0) || !(span > 0) || !(innerWidth > 0)) return null
  let range = visible
  let k = nextSpan / span
  // How far into the new extent it starts: a distance, as a start before the
  // first moment there is (deep time ends) is no date.
  let from = msApart(next.start, visible.start)
  if (k > maxZoom || k < MIN_ZOOM) {
    // Past what the zoom allows on the new extent: the nearest it allows, about the same centre.
    k = Math.min(maxZoom, Math.max(MIN_ZOOM, k))
    from += (span - nextSpan / k) / 2
    span = nextSpan / k
    const start = addInstantMs(next.start, from)
    range = { start, end: addInstantMs(start, span) }
  }
  const wanted = -k * (from / nextSpan) * innerWidth
  // Inside the new extent (zoomed in, the plot's width of it), as d3 allows.
  const x = allowedX(wanted, k, innerWidth)
  if (x !== wanted) {
    // Moved: the stretch that transform shows.
    const start = addInstantMs(next.start, (-x / k / innerWidth) * nextSpan)
    range = { start, end: addInstantMs(start, span) }
  }
  return { range, k, x }
}

/**
 * A finger on a mark picks it up once it has been held this long
 * without moving; moving sooner pans the timeline, and a second finger
 * pinches. Shorter than a browser's own long press (about 500 ms), so the
 * hold arms before the browser would open its context menu.
 */
const TOUCH_HOLD_MS = 350
/** Finger travel (px) that turns a hold into a pan (d3-zoom's own tap distance). */
const TOUCH_SLOP_PX = 10
/** How long after lifting a held finger its stray click is swallowed. */
const TOUCH_CLICK_ECHO_MS = 500

/**
 * Swallow the click a browser may still send where a held finger lifted
 * without moving: it would select the mark under it, or close the menu the
 * hold just opened. A click anywhere else, or after TOUCH_CLICK_ECHO_MS, is
 * the user's own and goes through.
 */
function swallowClickAt(clientX: number, clientY: number) {
  const swallow = (event: MouseEvent) => {
    if (Math.hypot(event.clientX - clientX, event.clientY - clientY) > TOUCH_SLOP_PX) return
    event.preventDefault()
    event.stopPropagation()
    done()
  }
  const timer = setTimeout(done, TOUCH_CLICK_ECHO_MS)
  function done() {
    clearTimeout(timer)
    window.removeEventListener('click', swallow, true)
  }
  window.addEventListener('click', swallow, true)
}

/** Inline-style highlight applied to the mark being dragged (see beginDrag). */
const DRAG_HIGHLIGHT_FILTER = 'drop-shadow(0 0 4px rgba(37, 99, 235, 0.95))'

/** Keep an inner-SVG x inside the plotted range, mirroring the double-click handler. */
function clampInnerX(innerX: number, innerWidth: number): number {
  return Math.max(0, Math.min(innerWidth, innerX))
}

/**
 * Same instant and description: how a baseline event is recognised in the
 * branch when the copy gave it a new id.
 */
function eventSignature(ev: Event): string {
  // The exact axis time: past 2^53 ms a getTime() is a rounded double, and two
  // events a second apart would share a signature.
  return `${toAxisTime(ev.timestamp)}|${ev.description}`
}

/** How long after a keyboard-opened menu a native contextmenu event counts as its echo. */
const KEYBOARD_MENU_ECHO_MS = 1000

/**
 * Zoom keys, honoured on a focused mark as well as on the canvas. On a mark
 * they zoom around it, so the mark keeps its place (and its focus). Panning
 * keys are the canvas's only: a pan could carry the focused mark out of view.
 */
const MARK_ZOOM_KEYS = new Set(['+', '=', '-', '_', '0'])

/**
 * Shows that a mark is being dragged by mutating its inline style directly.
 *
 * The marks are React.memo'd and the repo's ref pattern keeps the gesture
 * callbacks stable, so writing to the DOM here is what lets the drag have live
 * feedback without re-rendering the whole timeline on every pointer move.
 * Returns the restore function for the end of the gesture (or unmount).
 */
function highlightDraggedMark(mark: Element | null): () => void {
  if (!(mark instanceof SVGElement)) return () => {}
  const previousFilter = mark.style.filter
  const previousCursor = mark.style.cursor
  mark.style.filter = DRAG_HIGHLIGHT_FILTER
  mark.style.cursor = 'grabbing'
  return () => {
    mark.style.filter = previousFilter
    mark.style.cursor = previousCursor
  }
}

/**
 * Timeline component for visualizing events and arcs over time.
 *
 * This component is wrapped in React.memo to prevent unnecessary re-renders
 * from parent component updates that don't affect Timeline's props.
 *
 */
const Timeline = memo(function Timeline({
  events,
  arcs,
  periods = null,
  searched = false,
  onDrawnAsChange,
  pressures = [],
  width = 1000,
  widthMeasured = true,
  height,
  margin = DEFAULT_TIMELINE_MARGIN,
  fitToViewTrigger = 0,
  viewKey,
  filterKey = '',
  zoomTo = null,
  onEventSelect,
  onArcSelect,
  onPressureSelect,
  onPressureHover,
  onTimeRangeChange,
  onEventCreate,
  onEventDrag,
  onArcExpand,
  onArcCollapse,
  onArcCreate,
  onArcResize,
  getEventDragViolation,
  getArcResizeViolation,
  onEventAssignToArc,
  onEventContextMenu,
  onArcContextMenu,
  highlightedEventIds,
  selectedEventId = null,
  selectedArcId,
  showPressureIndicators = true,
  ghost,
  branchMarks,
  links,
  className = '',
}: TimelineProps) {
  // The graph's world calendar, if any: the axis labels its years as the event labels do.
  const worldCalendar = useWorldCalendar()
  // Marks another writer just added or changed (the live change feed) pulse for a few seconds.
  const fresh = useLiveChangesStore((state) => state.fresh)
  const containerRef = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const zoomRef = useRef<d3.ZoomBehavior<SVGSVGElement, unknown> | null>(null)

  const [eventAssignmentModal, setEventAssignmentModal] = useState<{
    isOpen: boolean
    event: Event | null
    position: { x: number; y: number } | null
  }>({ isOpen: false, event: null, position: null })

  // Expanded arc ids drive isExpanded (and thus which descendants enter the
  // hierarchy); selected arc ids drive the isSelected visual highlight.
  const [expandedArcIds, setExpandedArcIds] = useState<Set<string>>(() => new Set())
  const [selectedArcIds, setSelectedArcIds] = useState<Set<string>>(() => new Set())
  const [hovered, setHovered] = useState<HoveredElement | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const [dragPreview, setDragPreview] = useState<DragPreview | null>(null)
  // A span being dragged out with Shift on empty plot space: a new arc's dates.
  const [rangePreview, setRangePreview] = useState<{ x1: number; x2: number; start: Date; end: Date } | null>(null)

  // Arc hierarchy and levels.
  //
  // OUTSTANDING COST PROBLEM, not fixed here: this runs over the WHOLE arc and
  // event sets before any windowing, and it reruns whenever arcs, events or the
  // selection/expansion sets change -- i.e. on every arc click and every
  // expand/collapse. Measured on this machine (vitest, node): 300 arcs against
  // 10,000 events costs ~1.0s in processArcsWithUIState (it parses two Dates
  // per arc-event pair) plus ~20ms in calculateArcHierarchy; 2,000 arcs with no
  // events costs ~3.0s in calculateArcHierarchy alone (its overlap scan re-parses
  // bounds and does a linear lookup per comparison). Either way a click that
  // moves the selection blocks the main thread for that long. Windowing does not
  // help: the full sets are still processed upstream of the window, and only the
  // number of DOM nodes is reduced. Both need pre-parsed timestamps and an
  // index/incremental pass; until then this is a known limit, not a solved one.
  const { arcHierarchy } = useMemo(() => {
    const withState = processArcsWithUIState(arcs, events, expandedArcIds, selectedArcIds)
    return calculateArcHierarchy(withState)
  }, [arcs, events, expandedArcIds, selectedArcIds])

  const maxArcLevel = useMemo(
    () => arcHierarchy.reduce((max, arc) => Math.max(max, arc.renderLevel), -1),
    [arcHierarchy]
  )

  // Top-down layout: the event track sits just below the deepest arc row that
  // is drawn, and the canvas is as tall as its content (see timelineLayout.ts).
  // Everything below keys on the ghost's parts, not the object, so a parent
  // that rebuilds `ghost` on each render does not reset the zoom (a new
  // domain resets the viewport). Its `events` array should be stable.
  const ghostEvents = ghost?.events
  const hasGhost = ghostEvents !== undefined
  const differing = ghost?.differing ?? null
  const divergence = ghost?.divergence ?? null
  const hasBranchMarks = (branchMarks?.length ?? 0) > 0
  // The band at the top holds the open branch's divergence and its branches' marks.
  const hasDivergence = divergence !== null || hasBranchMarks
  // Only links between two events on this canvas can be drawn.
  const drawableLinks = useMemo(() => {
    if (!links || links.length === 0) return []
    const ids = new Set(events.map(ev => ev.id))
    return links.filter(link => ids.has(link.causeId) && ids.has(link.effectId))
  }, [links, events])
  const hasLinks = drawableLinks.length > 0
  // The bars stand in the band the links hang in, so a history that may be
  // drawn as bars keeps the band at every zoom, linked or not.
  const mayDrawBars = periods !== null || events.length > crowdedAbove(width - margin.left - margin.right, searched, false)
  const hasBand = hasLinks || mayDrawBars
  const fullOnAnyCanvas = periods !== null || events.length > CROWDED_EVENTS
  const pressureTouch = COARSE_POINTER && showPressureIndicators && pressures.some(pressure => pressure.isVisible)
  const layout = useMemo(
    () =>
      computeTimelineLayout({
        maxArcLevel,
        hasGhostLane: hasGhost,
        hasDivergence,
        hasLinks: hasBand,
        pressureTouch,
        margin,
      }),
    [maxArcLevel, hasGhost, hasDivergence, hasBand, pressureTouch, margin]
  )
  const ripple = useMemo(() => computeRipple(selectedEventId, drawableLinks), [selectedEventId, drawableLinks])
  // What each event sets in motion, shown at rest as mark size and link
  // weight, so the consequential events stand out before anything is clicked.
  const reach = useMemo(() => computeReach(drawableLinks), [drawableLinks])
  const maxReach = useMemo(() => Math.max(0, ...reach.values()), [reach])
  const isTracing = selectedEventId !== null && ripple.links.size > 0
  const svgHeight = Math.max(height ?? 0, layout.height)

  // The baseline shares the time scale, so its events count toward the extent.
  const domainEvents = useMemo(
    () => (ghostEvents ? [...events, ...ghostEvents] : events),
    [events, ghostEvents]
  )

  // Use custom hook for memoized scale calculations
  // This gives us the original domain from events/arcs
  const { innerWidth, xDomain } = useTimelineScales(
    domainEvents,
    arcs,
    width,
    svgHeight,
    margin,
    1 // Always fit to view for original extent
  )
  const { eventY, axisY } = layout
  // The clip's top: the plot's, or (no arcs, no band) the margin the plate rises into.
  const clipTop = layout.plateTopLimit < 0 ? layout.plateTopLimit - 2 : 0

  // On a phone or a touch screen the timeline opens zoomed in (see the zoom
  // effect); applied once per history (and point of divergence), not once per
  // extent: applied again whenever an edit changed the extent, it threw away a
  // Fit to View and could leave the event just saved out of view (#165).
  const openedRef = useRef<string | null>(null)
  // The view this history was left at, read once per history.
  const recalledRef = useRef<{ key: string | undefined; view: ReturnType<typeof recallTimelineView> } | null>(null)
  if (recalledRef.current === null || recalledRef.current.key !== viewKey) {
    recalledRef.current = { key: viewKey, view: recallTimelineView(viewKey) }
  }
  const domainEventCount = domainEvents.length

  // State for visible time range (for zoom/pan)
  const [visibleTimeRange, setVisibleTimeRange] = useState<TimeRange | null>(null)

  // Original time extent (memoized, doesn't change with zoom)
  const originalExtent = useMemo(() => ({
    start: xDomain[0],
    end: xDomain[1]
  }), [xDomain])

  const maxZoom = useMemo(
    () => maxZoomFor(domainEvents, arcs, originalExtent, innerWidth),
    [domainEvents, arcs, originalExtent, innerWidth]
  )
  const maxZoomRef = useRef(maxZoom)
  maxZoomRef.current = maxZoom
  const atMaxZoom = (k: number) => k >= maxZoomRef.current * 0.999

  // The zoom factor d3 holds now (kept by the zoom handler): keyboard pan
  // steps are divided by it, so they are the same distance on screen at any zoom.
  const zoomScaleRef = useRef(1)

  // When the extent changes (it is keyed on the extent's values, so a refetch
  // or an edit inside it does not change it): a view that showed the whole
  // extent shows the new whole; a zoomed or panned view keeps the stretch of
  // time it showed, so data arriving (a create, a page of a larger graph) never
  // throws away the user's zoom. d3 keeps its own transform on the SVG; it is
  // set to match, quietly (see setZoomQuietly), or the next wheel tick would jump.
  const previousExtentRef = useRef<TimeRange | null>(null)
  const visibleTimeRangeRef = useRef<TimeRange | null>(null)
  visibleTimeRangeRef.current = visibleTimeRange
  /** The view was kept across the latest extent change (the narrow-canvas zoom then stays out). */
  const viewKeptRef = useRef(false)
  /** The view was the whole extent when it was last drawn. */
  const wholeInViewRef = useRef(true)
  /** The range shown once the extent changed, to report upwards. */
  const shownRangeRef = useRef<TimeRange | null>(null)
  /** The user has zoomed or panned since the view last showed the whole extent. */
  const userZoomedRef = useRef(false)
  /** The narrow canvas's opening zoom is being applied (it is not the user's). */
  const openingZoomRef = useRef(false)
  /**
   * The plot width d3's transform is in pixels of, and the left margin it is
   * offset by (see zoomTransformAt and the resize effect).
   */
  const transformWidthRef = useRef<number | null>(null)
  const transformMarginRef = useRef(margin.left)
  const marginLeft = margin.left
  /** d3's transform is being set to match the view (see setZoomQuietly): the zoom handler ignores it. */
  const quietZoomRef = useRef(false)
  /** The extent laid over the plot's pixels in the SVG, that d3's transform rescales (see the zoom effect). */
  const zoomBaseScaleRef = useRef<InstantScale | null>(null)
  const viewKeyRef = useRef(viewKey)
  useEffect(() => {
    // Another history opened in place: nothing of the last one's view is kept.
    if (viewKeyRef.current !== viewKey) {
      viewKeyRef.current = viewKey
      previousExtentRef.current = null
      openedRef.current = null
      userZoomedRef.current = false
    }
    const previous = previousExtentRef.current
    previousExtentRef.current = originalExtent
    // The transform set here is in pixels of this width and margin, kept or
    // not: a resize in the same commit is not the next effect's to scale again.
    transformWidthRef.current = innerWidth
    transformMarginRef.current = marginLeft
    const visible = visibleTimeRangeRef.current
    const wanted =
      previous === null
        ? recalledRef.current?.view?.range ?? null
        : visible && !nearlySameRange(previous, visible)
          ? visible
          : null
    const kept = wanted ? viewOf(wanted, originalExtent, innerWidth, maxZoomRef.current) : null
    viewKeptRef.current = kept !== null
    if (kept) {
      shownRangeRef.current = kept.range
      setVisibleTimeRange(kept.range)
      zoomScaleRef.current = kept.k
      if (svgRef.current) setZoomQuietly(svgRef.current, zoomTransformAt(kept.x, kept.k, marginLeft), quietZoomRef)
      return
    }
    shownRangeRef.current = originalExtent
    userZoomedRef.current = false
    setVisibleTimeRange(originalExtent)
    zoomScaleRef.current = 1
    if (svgRef.current) setZoomQuietly(svgRef.current, d3.zoomIdentity, quietZoomRef)
    // innerWidth and the margin are read, not watched: a resize alone is the next effect's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [originalExtent, viewKey])

  // A resize keeps the stretch in view, and d3 must agree: its transform is
  // in pixels of the old width, so its x is scaled to the new one (its k, a
  // ratio of spans, holds), or the first gesture after the resize would jump.
  // A new left margin moves the plot inside the SVG, and d3's x with it.
  // Where the zoom's limits move it, the stretch shown follows.
  useEffect(() => {
    const before = transformWidthRef.current
    const marginBefore = transformMarginRef.current
    transformWidthRef.current = innerWidth
    transformMarginRef.current = marginLeft
    const svgEl = svgRef.current
    if (before === null || !(before > 0) || !(innerWidth > 0) || !svgEl) return
    if (before === innerWidth && marginBefore === marginLeft) return
    const current = d3.zoomTransform(svgEl) as d3.ZoomTransform | undefined
    if (!current || (current.x === 0 && current.k === 1)) return
    const scaled = (plotXOf(current, marginBefore) * innerWidth) / before
    const x = allowedX(scaled, current.k, innerWidth)
    setZoomQuietly(svgEl, zoomTransformAt(x, current.k, marginLeft), quietZoomRef)
    if (x !== scaled) {
      const base = instantScale().domain([originalExtent.start, originalExtent.end]).range([0, innerWidth])
      setVisibleTimeRange(rangeShown(d3.zoomIdentity.translate(x, 0).scale(current.k), base))
    }
    // Only a change of width or margin moves it; the extent's own changes are the effect above's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [innerWidth, marginLeft])

  // Respond to external fit-to-view trigger (from toolbar button)
  const prevTriggerRef = useRef(fitToViewTrigger)
  useEffect(() => {
    if (fitToViewTrigger !== prevTriggerRef.current) {
      prevTriggerRef.current = fitToViewTrigger
      // Reset zoom
      setVisibleTimeRange(originalExtent)
      if (svgRef.current && zoomRef.current) {
        zoomToWhole(svgRef.current, zoomRef.current)
      }
    }
  }, [fitToViewTrigger, originalExtent])

  // The visible range is the single source of truth for the viewport: the x
  // scale is built from it and the render window is derived from it, so panning
  // and zooming move both together.
  const currentRange = visibleTimeRange || originalExtent

  // Create xScale based on visible range (or original if not set)
  const xScale = useMemo(() => {
    return instantScale()
      .domain([currentRange.start, currentRange.end])
      .range([0, innerWidth])
  }, [currentRange, innerWidth])

  // The axis's ticks and day caption. Ticks and labels in UTC, as the event
  // labels read every date (local-time ticks put 1 January 1843 (UTC) on the
  // wrong side of the "1843" tick west of Greenwich); in a world calendar, on
  // its own years, months, days and hours. Labelled as a set, so two ticks
  // never share a label. A set before 1 CE writes long labels ("9000-03-01
  // BCE"): an end label is anchored inside the SVG, ticks that would overprint
  // are dropped, and times of day get a caption naming their day. A world
  // calendar's set is fitted the same way. Any other is drawn whole, with a
  // caption for what its labels leave unsaid. Memoised on the scale, so it is
  // fitted again when the view zooms or pans, not on every render.
  const marginRight = margin.right
  const { ticks: axisTickMarks, caption: axisCaption, captionFull: axisCaptionFull, captionX: axisCaptionX } = useMemo(() => {
    const maxTicks = mainAxisMaxTicks(innerWidth)
    const [start, end] = xScale.domain()
    return fitAxis(
      axisTicks([start!, end!], maxTicks > 0 ? maxTicks : 5, worldCalendar).map((tick) => ({ ...tick, x: xScale(tick.date) })),
      worldCalendar,
      { left: -marginLeft, right: innerWidth + marginRight },
      [start!, end!]
    )
  }, [xScale, innerWidth, marginLeft, marginRight, worldCalendar])

  // Windowing: render only the marks whose time falls inside the current
  // viewport (plus a fixed multiple of the visible span either side). This
  // culls marks that are drawn off-screen and invisible under the clip path.
  //
  // It is NOT a bound on the mounted count independent of the dataset: the
  // window admits (local mark density) x (window span), which stays
  // proportional to N. d3-zoom stops where the two closest events stand apart
  // (maxZoomFor), 20x at the least, so a uniform dataset of N events mounts at
  // most about N/10 when fully zoomed. Nothing is culled
  // while the window still covers the whole extent (about 2x with the default
  // overscan, a little earlier off-centre). See timelineVirtualization.ts.
  const timeWindow = useMemo(() => computeTimeWindow(currentRange), [currentRange])

  // Stable ref for time range callback to avoid infinite loops
  // See: docs/adr-001-d3-react-integration.md
  const onTimeRangeChangeRef = useRef(onTimeRangeChange)
  onTimeRangeChangeRef.current = onTimeRangeChange

  const startDomain = xDomain[0]
  const endDomain = xDomain[1]

  // Expose time range upwards - callback NOT in dependencies to prevent infinite loops.
  // When the extent changes this is the range shown (kept, or the new whole).
  useEffect(() => {
    const shown = shownRangeRef.current ?? { start: startDomain, end: endDomain }
    onTimeRangeChangeRef.current?.(shown, { atMaxZoom: atMaxZoom(zoomScaleRef.current) })
  }, [startDomain, endDomain])

  // Refs keep pointer handlers stable across renders so the memoized mark
  // components do not re-render on every Timeline update.
  const xScaleRef = useRef(xScale)
  xScaleRef.current = xScale
  const selectedEventIdRef = useRef(selectedEventId)
  selectedEventIdRef.current = selectedEventId
  const innerWidthRef = useRef(innerWidth)
  innerWidthRef.current = innerWidth
  const marginLeftRef = useRef(margin.left)
  marginLeftRef.current = margin.left

  const onEventCreateRef = useRef(onEventCreate)
  onEventCreateRef.current = onEventCreate
  const onEventDragRef = useRef(onEventDrag)
  onEventDragRef.current = onEventDrag
  const onArcResizeRef = useRef(onArcResize)
  onArcResizeRef.current = onArcResize
  const onArcCreateRef = useRef(onArcCreate)
  onArcCreateRef.current = onArcCreate
  const getEventDragViolationRef = useRef(getEventDragViolation)
  getEventDragViolationRef.current = getEventDragViolation
  const getArcResizeViolationRef = useRef(getArcResizeViolation)
  getArcResizeViolationRef.current = getArcResizeViolation
  const onArcExpandRef = useRef(onArcExpand)
  onArcExpandRef.current = onArcExpand
  const onArcCollapseRef = useRef(onArcCollapse)
  onArcCollapseRef.current = onArcCollapse
  const expandedArcIdsRef = useRef(expandedArcIds)
  expandedArcIdsRef.current = expandedArcIds

  const arcLevelMap = useMemo(() => new Map(arcHierarchy.map(a => [a.id, a.renderLevel])), [arcHierarchy])

  const visibleArcs = useMemo(
    () => filterArcsInWindow(arcHierarchy, timeWindow),
    [arcHierarchy, timeWindow]
  )
  // Pressure indicators are a DOM group per (pressure, affected arc) pair, so
  // they need their own windowing pass or the pressure node count keeps scaling
  // with the full arc set however far the view is zoomed in.
  const visiblePressures = useMemo(
    () => filterPressuresInWindow(pressuresOnDrawnArcs(pressures, arcs, arcLevelMap), timeWindow),
    [pressures, arcs, arcLevelMap, timeWindow]
  )

  // Each date is read once, not once a frame: a frame looks its events up by time.
  const loaded = useMemo(() => eventsByTime(events), [events])
  const eventInstants = useMemo(() => new Map(events.map((ev) => [ev.id, toInstant(ev.timestamp)])), [events])
  const xOf = useCallback(
    (ev: Event) => xScale(eventInstants.get(ev.id) ?? toInstant(ev.timestamp)),
    [xScale, eventInstants]
  )

  // ── Branch baseline (ghost) ──────────────────────────────────────────────
  // A baseline event has a counterpart in the branch when the branch holds the
  // same id, or the same instant and description (a copy with a new id).
  // Active events after the divergence without a counterpart are the branch's
  // own; baseline events after it without one are what the branch dropped.
  // Exact, for comparing and as a dependency: past 2^53 ms the millisecond count is a rounded double.
  const divergenceTime = divergence ? toAxisTime(divergence) : null
  const ghostComparison = useMemo(() => {
    if (!ghostEvents) return null
    const after = (ev: Event) => {
      if (divergenceTime === null) return true
      const at = toAxisTime(toInstant(ev.timestamp))
      return at !== null && at >= divergenceTime
    }
    if (differing) {
      const among = (list: readonly Event[], ids: ReadonlySet<string>) =>
        new Set(list.filter((ev) => ids.has(ev.id) && after(ev)).map((ev) => ev.id))
      return { branchOwn: among(events, differing.own), dropped: among(ghostEvents, differing.dropped) }
    }
    const activeIds = new Set(events.map(ev => ev.id))
    const activeSignatures = new Set(events.map(eventSignature))
    const baselineIds = new Set(ghostEvents.map(ev => ev.id))
    const baselineSignatures = new Set(ghostEvents.map(eventSignature))
    const branchOwn = new Set<string>()
    for (const ev of events) {
      if (after(ev) && !baselineIds.has(ev.id) && !baselineSignatures.has(eventSignature(ev))) branchOwn.add(ev.id)
    }
    const dropped = new Set<string>()
    for (const ev of ghostEvents) {
      if (after(ev) && !activeIds.has(ev.id) && !activeSignatures.has(eventSignature(ev))) dropped.add(ev.id)
    }
    return { branchOwn, dropped }
  }, [ghostEvents, differing, events, divergenceTime])
  const branchOwnIds = ghostComparison?.branchOwn

  // ── Marks or bars ────────────────────────────────────────────────────────
  // Above a few hundred events in view, a bar for each stretch of time in
  // place of a mark for each event (timelineDensity.ts); and at any zoom a bar
  // for each stretch with events that are not loaded.
  const viewSpan = useMemo(() => spanOf(currentRange), [currentRange])
  const windowSpan = useMemo(() => spanOf(timeWindow), [timeWindow])
  const loadedWhole = useMemo(() => (periods?.loadedWhole ? spanOf(periods.loadedWhole) : null), [periods?.loadedWhole])
  const wholeMissing = useMemo(
    () => (periods ? missingEvents(periods.whole, loaded, loadedWhole) : null),
    [periods, loaded, loadedWhole]
  )
  const windowMissing = useMemo(
    () => (periods?.window ? missingEvents(periods.window.counts, loaded, loadedWhole, spanOf(periods.window.stretch)) : null),
    [periods, loaded, loadedWhole]
  )
  const missing = useMemo(
    () => (wholeMissing ? countsFor(viewSpan, wholeMissing.covers, wholeMissing, windowMissing, loadedWhole) : null),
    [viewSpan, wholeMissing, windowMissing, loadedWhole]
  )
  const eventsInView =
    countBefore(loaded.times, viewSpan.end + 1n) - countBefore(loaded.times, viewSpan.start) + missingIn(missing, viewSpan)
  const viewMs = msApart(currentRange.start, currentRange.end)
  // Zoomed in all the way there is nowhere to open a bar: what is there is drawn.
  const zoomsFurther = viewMs > 0 && msApart(originalExtent.start, originalExtent.end) / viewMs < maxZoom * 0.999
  const crowdedRef = useRef(false)
  const crowded = zoomsFurther && eventsInView > crowdedAbove(innerWidth, searched, crowdedRef.current)
  crowdedRef.current = crowded

  // Among bars, the events someone asked for are marks all the same.
  const keptAsMarks = useMemo(() => {
    const kept = new Set<string>(highlightedEventIds)
    if (selectedEventId) for (const id of [selectedEventId, ...ripple.causes, ...ripple.effects.keys()]) kept.add(id)
    const freshIds = Object.keys(fresh.event)
    if (freshIds.length <= MOST_FRESH_MARKS) for (const id of freshIds) kept.add(id)
    if (branchOwnIds && branchOwnIds.size <= MOST_OWN_MARKS) for (const id of branchOwnIds) kept.add(id)
    return kept
  }, [highlightedEventIds, selectedEventId, ripple, fresh.event, branchOwnIds])
  /** The events drawn as marks. */
  const visibleEvents = useMemo(() => {
    const inWindow = eventsWithin(loaded, windowSpan)
    return crowded ? inWindow.filter((ev) => keptAsMarks.has(ev.id)) : inWindow
  }, [loaded, windowSpan, crowded, keptAsMarks])
  const bars = useMemo((): DrawnBar[] => {
    if (!crowded && !missing) return []
    return periodBars(crowded ? loaded : NONE_LOADED, missing, windowSpan, viewMs / innerWidth).map((bar) => {
      const x = xScale(instantOfAxisTime(bar.start) ?? currentRange.start)
      return { ...bar, x, width: Number(bar.end - bar.start) / (viewMs / innerWidth) }
    })
  }, [crowded, loaded, missing, windowSpan, viewMs, innerWidth, xScale, currentRange])
  const drawnAs: TimelineDrawnAs = crowded ? 'bars' : bars.length > 0 ? 'marks-and-bars' : 'marks'
  const onDrawnAsChangeRef = useRef(onDrawnAsChange)
  onDrawnAsChangeRef.current = onDrawnAsChange
  useEffect(() => {
    onDrawnAsChangeRef.current?.(drawnAs)
  }, [drawnAs])

  // The baseline's lane, by the same rule on its own events.
  const ghostLoaded = useMemo(() => (ghostEvents ? eventsByTime(ghostEvents) : NONE_LOADED), [ghostEvents])
  const ghostCounts = ghost?.counts ?? null
  const ghostMissing = useMemo(() => (ghostCounts ? missingEvents(ghostCounts, ghostLoaded, null) : null), [ghostCounts, ghostLoaded])
  const ghostInView =
    countBefore(ghostLoaded.times, viewSpan.end + 1n) - countBefore(ghostLoaded.times, viewSpan.start) + missingIn(ghostMissing, viewSpan)
  const ghostCrowded = ghostInView > crowdedAbove(innerWidth, searched, false)
  const visibleGhostEvents = useMemo(() => {
    const dropped = ghostComparison?.dropped
    const inWindow = eventsWithin(ghostLoaded, windowSpan)
    if (!ghostCrowded) return inWindow
    return dropped && dropped.size <= MOST_OWN_MARKS ? inWindow.filter((ev) => dropped.has(ev.id)) : []
  }, [ghostLoaded, windowSpan, ghostCrowded, ghostComparison])
  const ghostBars = useMemo(
    () =>
      ghostCrowded || ghostMissing
        ? periodBars(ghostCrowded ? ghostLoaded : NONE_LOADED, ghostMissing, windowSpan, viewMs / innerWidth)
        : [],
    [ghostCrowded, ghostLoaded, ghostMissing, windowSpan, viewMs, innerWidth]
  )

  // The links drawn: those of the marks. Among bars, only the ripple being traced.
  const linksInView = useMemo(() => {
    const found: Array<{ link: TimelineLink; x1: number; x2: number }> = []
    for (const link of drawableLinks) {
      if (crowded && !ripple.links.has(link.id)) continue
      const cause = eventInstants.get(link.causeId)
      const effect = eventInstants.get(link.effectId)
      if (!cause || !effect) continue
      const x1 = xScale(cause)
      const x2 = xScale(effect)
      if (Math.max(x1, x2) < -40 || Math.min(x1, x2) > innerWidth + 40) continue
      found.push({ link, x1, x2 })
    }
    return found
  }, [drawableLinks, crowded, ripple, eventInstants, xScale, innerWidth])

  // Y position of an arc row's bar, from the layout's arc top.
  const { arcTop, arcPitch } = layout
  const yScale = useCallback((level: number) => arcRowY(level, arcTop, arcPitch), [arcTop, arcPitch])

  // A mark's radius at rest. On a narrow canvas the marks sit close, so the
  // whole reach scale shrinks rather than letting the large marks overlap.
  const markScale = innerWidth < 640 ? 0.7 : 1
  const markBaseRadius = useCallback(
    (id: string) => (hasLinks ? reachRadius(reach.get(id) ?? 0, maxReach) * markScale : 6 * markScale),
    [hasLinks, reach, maxReach, markScale]
  )

  // ── Keyboard model: one tab stop, arrow keys between marks ───────────────
  // Where bars are drawn, the track's lane is what is on the canvas, bars and
  // marks; else every event, in view or not.
  const arcRows = useMemo(() => arcLanes(arcHierarchy), [arcHierarchy])
  const wholeTrack = useMemo(() => eventLane(events), [events])
  const navModel = useMemo(
    () => navModelOf(arcRows, bars.length > 0 ? eventLane(visibleEvents, bars.map((bar) => ({ ...bar, end: bar.end - 1n }))) : wholeTrack),
    [arcRows, wholeTrack, visibleEvents, bars]
  )
  const eventsById = useMemo(() => new Map(events.map(ev => [ev.id, ev])), [events])
  const arcsById = useMemo(() => new Map(arcHierarchy.map(arc => [arc.id, arc])), [arcHierarchy])

  // The rows under the track, where the causal links hang: a label may take
  // one when the rows above are full, but never over a link's curve (a link is
  // structure, a label can go elsewhere). Without links there is no band under
  // the track, so no rows. Each row's blocked spans are where some link's
  // curve passes through the row's height.
  const labelBelowRows = useMemo(() => {
    const band = layout.linkBand
    if (!band) return undefined
    // A row's text runs from about its ascent above the baseline to a descender below it, measured from the band's top (the stem's end).
    const bands = TIMELINE_BELOW_ROW_OFFSETS.map((offset): [number, number] => [
      offset - EVENT_STEM_LENGTH - LABEL_FONT_SIZE,
      offset - EVENT_STEM_LENGTH + 4,
    ])
    const blocked = linkSpansInBands(linksInView, band.height, innerWidth, bands)
    return TIMELINE_BELOW_ROW_OFFSETS.map((offset, index) => ({ offset, blocked: blocked[index] ?? [] }))
  }, [layout.linkBand, linksInView, innerWidth])

  // Which visible events get a label, and where: where there is room, the
  // rows above the track first, then those under it (see eventLabelLayout.ts).
  // The layout does not depend on the selection, highlight or trace, so
  // selecting an event never moves a label: the selection is shown by styling
  // the label in place (TimelineEvent), and by dimming the rest.
  const eventLabels = useMemo(
    () =>
      layoutEventLabels(
        visibleEvents.map(ev => ({
          id: ev.id,
          x: xOf(ev),
          description: ev.description,
          weight: reach.get(ev.id) ?? 0,
        })),
        innerWidth,
        { ...TIMELINE_LABEL_CONFIG, belowRows: labelBelowRows }
      ),
    [visibleEvents, xOf, innerWidth, reach, labelBelowRows]
  )

  // The selected event's name where the layout had no room for it: on a plate
  // over the marks, in its own layer (so nothing paints over it), inside the
  // plot, in the selection's style. The layout is not run again, so no label
  // moves; the plate goes where it hides least (see pinnedLabel.ts), and a
  // label it would cover by half or more is hidden whole rather than left as a
  // fragment. Highlighted and traced events with no room stay unnamed on the
  // canvas (the inspector lists them, and each mark has a tooltip).
  const fontEpoch = useFontEpoch()
  const pinned = useMemo(() => {
    void fontEpoch
    const selected = selectedEventId ? visibleEvents.find((ev) => ev.id === selectedEventId) : undefined
    if (!selected || eventLabels.has(selected.id)) return null
    const x = xOf(selected)
    if (!(x >= 0 && x <= innerWidth)) return null
    const labels: PlacedLabelBox[] = []
    for (const ev of visibleEvents) {
      const placement = eventLabels.get(ev.id)
      if (!placement) continue
      const markX = xOf(ev)
      const emphasised = highlightedEventIds?.has(ev.id) ?? false
      const labelWidth = measureLabelWidth(placement.text, LABEL_FONT_SIZE, emphasised ? 600 : 400)
      const ink = measureLabelInk(placement.text, LABEL_FONT_SIZE, emphasised ? 600 : 400)
      const anchorX = markX + (placement.dx ?? 0)
      const left = placement.anchor === 'start' ? anchorX : placement.anchor === 'end' ? anchorX - labelWidth : anchorX - labelWidth / 2
      labels.push({
        id: ev.id,
        left,
        right: left + labelWidth,
        top: eventY + placement.offset - LABEL_FONT_SIZE * 0.8,
        bottom: eventY + placement.offset + 3,
        // Where the text's ink really reaches: an accented capital rises past the box's top, and a plate beside it keeps clear of that.
        inkTop: eventY + placement.offset - ink.ascent,
        inkBottom: eventY + placement.offset + ink.descent,
        length: placement.text.length,
        // The traced and highlighted labels, and the point of divergence event's (named by the ghost): the one a branch view turns on.
        protectedLabel:
          emphasised || ripple.causes.has(ev.id) || ripple.effects.has(ev.id) || ev.id === ghost?.divergenceEventId,
        // The hairline a label above the first row hangs from (drawn with the leaders below).
        leader:
          placement.offset < (TIMELINE_LABEL_CONFIG.rowOffsets[0] ?? -20)
            ? { x: markX, top: eventY + placement.offset + 4, bottom: eventY - markBaseRadius(ev.id) - 2 }
            : placement.offset > TIMELINE_BELOW_ROW_OFFSETS[0]
              ? { x: markX, top: eventY + EVENT_STEM_LENGTH, bottom: eventY + placement.offset - LABEL_FONT_SIZE + 1 }
              : undefined,
      })
    }
    // The label rows above the track, a plate-only row above them (the empty band the layout leaves under the arcs),
    // then under it (two rows where links hang there, one in the room a link-less track keeps). Below 1024px the
    // inspector's sheet is docked over the bottom of the page, so the rows above are tried alone first.
    const links: PlateLink[] = linksInView.map(({ link, x1, x2 }) => ({ id: link.id, x1, x2, traced: ripple.links.has(link.id) }))
    // A narrow arc bar is not to be mistaken for the plate's label: a bar narrower than a plate is an obstacle (to the first pass).
    const softObstacles: PlacedLabelBox[] = []
    for (const arc of visibleArcs) {
      const left = xScale(toInstant(arc.start_time))
      const right = xScale(toInstant(arc.end_time))
      if (right - left >= NARROW_ARC_PX) continue
      const top = yScale(arc.renderLevel)
      softObstacles.push({ id: `arc:${arc.id}`, left, right, top, // One px past the bar's foot: a plate that only touches the foot (the plate-only row's top is exactly there) reads as the bar's label.
        bottom: top + ARC_BAR_HEIGHT + 1, length: 0, protectedLabel: true, obstacle: true })
    }
    // The divergence band's diamond and label, and each branch mark's: landmarks a plate is not to cover (the
    // plate may reach into the band only where they are not).
    const bandObstacles: PlacedLabelBox[] = []
    {
      const midY = DIVERGENCE_BAND_HEIGHT / 2
      const landmark = (id: string, cx: number, label: string | null, labelBefore: boolean, weight: number) => {
        bandObstacles.push({ id: `band:${id}:diamond`, left: cx - 7, right: cx + 7, top: midY - 7, bottom: midY + 7, length: 0, protectedLabel: true, obstacle: true })
        if (!label) return
        const width = measureLabelWidth(label, LABEL_FONT_SIZE, weight)
        const left = labelBefore ? cx - 10 - width : cx + 10
        bandObstacles.push({ id: `band:${id}:label`, left, right: left + width, top: midY + 4 - LABEL_FONT_SIZE * 0.8, bottom: midY + 7, length: 0, protectedLabel: true, obstacle: true })
      }
      if (divergence) {
        const cx = xScale(divergence)
        landmark('divergence', cx, `Diverges ${formatHistoricalTimestamp(divergence)}`, cx > innerWidth * 0.6, 600)
      }
      for (const mark of branchMarks ?? []) {
        const cx = xScale(mark.date)
        landmark(mark.id, cx, mark.label, cx > innerWidth * 0.7, 400)
      }
    }
    // The full name if a plate fits; else the shorter forms the layout uses.
    const measurePlateText = (text: string) => {
      const ink = measureLabelInk(text, LABEL_FONT_SIZE, 600)
      // The same name at smaller sizes (11px and 10px: whole pixels, as the browser draws half-pixel sizes as the next whole one), for a plate that cannot hold the ink at the usual one: the plate-only row's,
      // a row where the plate's growth would cover the ink above it, or a plate shortened at the bottom (see pinnedLabel.ts).
      const sizes: PlateSize[] = []
      for (let fontSize = LABEL_FONT_SIZE - 1; fontSize >= PLATE_MIN_FONT_SIZE; fontSize -= 1) {
        sizes.push({ fontSize, width: measureLabelWidth(text, fontSize, 600), ink: measureLabelInk(text, fontSize, 600) })
      }
      return { text, width: measureLabelWidth(text, LABEL_FONT_SIZE, 600), ink, sizes }
    }
    const plateTexts = [PRIORITY_LABEL_MAX_CHARS, 24, 18, 14].map((chars) => measurePlateText(truncateLabel(selected.description, chars)))
    const found = planSelectionPlate({
      x,
      selectedId: selected.id,
      markY: eventY,
      innerWidth,
      aboveRows: TIMELINE_LABEL_CONFIG.rowOffsets,
      // Only a row whose whole plate lies in the plot, under the arc band and the divergence band's labels.
      plateOnlyRows: PLATE_ONLY_ROWS.filter((row) => eventY + row - PLATE_ONLY_ASCENT >= layout.plateTopLimit),
      belowRows: layout.linkBand ? TIMELINE_BELOW_ROW_OFFSETS : [24],
      linkBandHeight: layout.linkBand ? layout.linkBand.height : null,
      stemLength: EVENT_STEM_LENGTH,
      labels: [...labels, ...bandObstacles],
      softObstacles,
      marks: visibleEvents.map((other) => ({ id: other.id, x: xOf(other) })),
      links,
      texts: plateTexts,
      // Shorter still, measured the same way, for where no clear spot takes the ordinary forms (see selectionPlate.ts).
      shortTexts: shortenedPlateTexts(selected.description, measurePlateText, plateTexts.map((form) => form.text)),
      preferAbove: typeof window !== 'undefined' && window.innerWidth < DOCKED_SHEET_BELOW_PX,
    })
    return found ? { id: selected.id, x, text: found.text, plan: found.plan } : null
    // fontEpoch: widths are measured again once the fonts have loaded.
  }, [eventLabels, visibleEvents, selectedEventId, highlightedEventIds, ripple, xScale, innerWidth, eventY, markBaseRadius, layout.linkBand, layout.plateTopLimit, visibleArcs, yScale, linksInView, xOf, ghost?.divergenceEventId, divergence, branchMarks, fontEpoch])

  // The labels drawn: the layout's, less any the selection's plate hides whole.
  const shownLabels = useMemo(() => {
    if (!pinned || pinned.plan.hidden.length === 0) return eventLabels
    const hidden = new Set(pinned.plan.hidden)
    return new Map([...eventLabels].filter(([id]) => !hidden.has(id)))
  }, [eventLabels, pinned])

  // The event a drag or a key is moving, until its new date is drawn.
  const movedEventRef = useRef<{ id: string; from: string } | null>(null)

  // A mark deleted (or moved) under a still pointer gives no mouseleave, so its
  // tooltip stayed, describing what was no longer there. It is drawn only while
  // its mark is where it was, and dropped with it.
  const hoveredDrawn = (() => {
    if (!hovered) return false
    if (hovered.kind === 'event') return eventsById.get(hovered.event.id)?.timestamp === hovered.event.timestamp
    if (hovered.kind === 'period') return bars.some((bar) => bar.key === hovered.bar.key)
    const arc = arcsById.get(hovered.arc.id)
    return arc !== undefined && arc.start_time === hovered.arc.start_time && arc.end_time === hovered.arc.end_time
  })()
  useEffect(() => {
    if (hovered && !hoveredDrawn) setHovered(null)
  }, [hovered, hoveredDrawn])

  // The mark that last had focus; the tab stop follows it.
  const [activeMarkKey, setActiveMarkKey] = useState<MarkKey | null>(null)

  // Exactly one mounted mark is tabbable. It is the last-focused mark while it
  // is still drawn; otherwise the selected event, then the earliest event in
  // view, then the first arc in view. With no marks the canvas itself is the
  // tab stop.
  const tabStopKey = useMemo((): MarkKey | null => {
    const mounted = new Set<MarkKey>()
    for (const ev of visibleEvents) mounted.add(eventMarkKey(ev.id))
    for (const arc of visibleArcs) mounted.add(arcMarkKey(arc.id))
    for (const bar of bars) mounted.add(bar.key)
    if (activeMarkKey && mounted.has(activeMarkKey)) return activeMarkKey
    if (selectedEventId && mounted.has(eventMarkKey(selectedEventId))) return eventMarkKey(selectedEventId)
    // Both are in time order (an event with no readable date has no place).
    const firstEvent = visibleEvents.find((ev) => {
      const x = xOf(ev)
      return x >= 0 && x <= innerWidth
    })
    const firstBar = bars.find((bar) => bar.x + bar.width > 0 && bar.x <= innerWidth)
    if (firstBar && (!firstEvent || firstBar.x <= xOf(firstEvent))) return firstBar.key
    if (firstEvent) return eventMarkKey(firstEvent.id)
    const firstArc = visibleArcs.find(arc => {
      const x1 = xScale(toInstant(arc.start_time))
      const x2 = xScale(toInstant(arc.end_time))
      return x2 >= 0 && x1 <= innerWidth
    })
    if (firstArc) return arcMarkKey(firstArc.id)
    const anyMounted = mounted.values().next()
    return anyMounted.done ? null : anyMounted.value
  }, [activeMarkKey, selectedEventId, visibleEvents, visibleArcs, bars, xScale, xOf, innerWidth])

  // Memoized scale wrappers for PressureIndicators to prevent re-renders
  const timeScaleWrapper = useCallback((d: Date) => xScale(d), [xScale])
  const yScaleWrapper = useCallback((level: number) => yScale(level), [yScale])

  // A pixel stands for days or centuries, so what is put down by hand lands on
  // a round date of the units the zoom can tell apart (snapToView.ts), in the
  // calendar the axis is in, not on the millisecond the pixel works out to.
  const calendarRef = useRef(worldCalendar)
  calendarRef.current = worldCalendar
  const viewStep = useCallback(() => {
    const [d0, d1] = xScaleRef.current.domain()
    return stepOfView(msApart(d0, d1), innerWidthRef.current, calendarRef.current)
  }, [])

  // A double-click's date, as round as a drag's.
  const handlePointCreate = useCallback((raw: Date) => {
    const picked = pickMoment(raw, viewStep(), calendarRef.current)
    onEventCreateRef.current?.(picked.date, picked.precision)
  }, [viewStep])

  // Use custom hook for stable event handlers
  const { handleEventClick, handleArcClick, handleSvgDoubleClick } = useTimelineEventHandlers({
    onEventSelect,
    onArcSelect,
    onEventCreate: onEventCreate ? handlePointCreate : undefined,
    xScale,
    margin,
    innerWidth
  })

  /** When a bar was last opened: the zoom may have put something else under the pointer since. */
  const barOpenedAtRef = useRef(0)

  // Double-click on the BACKGROUND (not on a mark) creates an event, prefilled
  // with the timestamp under the pointer.
  const handleSvgDoubleClickGuarded = useCallback((e: React.MouseEvent<SVGSVGElement>) => {
    const target = e.target
    if (target instanceof Element && target.closest('[data-timeline-mark], [data-timeline-period]')) return
    if (Date.now() - barOpenedAtRef.current < BAR_CLICK_ECHO_MS) return
    handleSvgDoubleClick(e)
  }, [handleSvgDoubleClick])

  // When the keyboard opened a mark's menu (Shift+F10 / the menu key), the
  // browser may still deliver its own contextmenu event for the same press;
  // that one is swallowed so the menu does not open twice.
  const keyboardMenuAtRef = useRef(0)

  // Context menu handler for events
  const handleEventContextMenu = useCallback((evt: React.MouseEvent, ev: Event) => {
    evt.preventDefault()
    if (Date.now() - keyboardMenuAtRef.current < KEYBOARD_MENU_ECHO_MS) return
    // The hover tooltip would sit on top of the menu it opened.
    setHovered(null)
    if (onEventContextMenu) {
      // Use the new context menu callback
      onEventContextMenu(ev, { x: evt.clientX, y: evt.clientY })
    } else {
      // Fall back to event arc assignment modal
      setEventAssignmentModal({ isOpen: true, event: ev, position: { x: evt.pageX, y: evt.pageY } })
    }
  }, [onEventContextMenu])

  // Context menu handler for arcs
  const handleArcContextMenu = useCallback((evt: React.MouseEvent, arc: Arc) => {
    evt.preventDefault()
    if (Date.now() - keyboardMenuAtRef.current < KEYBOARD_MENU_ECHO_MS) return
    setHovered(null)
    if (onArcContextMenu) {
      onArcContextMenu(arc, { x: evt.clientX, y: evt.clientY })
    }
  }, [onArcContextMenu])

  // Expand/collapse an arc. Reading from a ref keeps the callback stable so
  // every memoized TimelineArc does not re-render on each Timeline render.
  const handleArcToggle = useCallback((arc: ArcWithUIState) => {
    const willExpand = !expandedArcIdsRef.current.has(arc.id)
    setExpandedArcIds(prev => {
      const next = new Set(prev)
      if (willExpand) {
        next.add(arc.id)
      } else {
        next.delete(arc.id)
      }
      return next
    })
    if (willExpand) {
      onArcExpandRef.current?.(arc)
    } else {
      onArcCollapseRef.current?.(arc)
    }
  }, [])

  // An arc selected from outside: highlight it, and open the arcs above it,
  // once (when it is first among the arcs drawn), so collapsing its parent
  // afterwards is the user's to do.
  const revealedArcIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (selectedArcId === undefined) return
    if (selectedArcId === null) {
      revealedArcIdRef.current = null
      setSelectedArcIds(prev => (prev.size === 0 ? prev : new Set()))
      return
    }
    if (revealedArcIdRef.current === selectedArcId) return
    const byId = new Map(arcs.map(a => [a.id, a]))
    if (!byId.has(selectedArcId)) return
    revealedArcIdRef.current = selectedArcId
    const above: string[] = []
    let parentId = byId.get(selectedArcId)?.parent_arc_id ?? null
    while (parentId && byId.has(parentId) && !above.includes(parentId)) {
      above.push(parentId)
      parentId = byId.get(parentId)?.parent_arc_id ?? null
    }
    setExpandedArcIds(prev => (above.every(id => prev.has(id)) ? prev : new Set([...prev, ...above])))
    setSelectedArcIds(prev => (prev.size === 1 && prev.has(selectedArcId) ? prev : new Set([selectedArcId])))
  }, [selectedArcId, arcs])

  // The bar with its name, which are one target (35 px tall); a dot.
  useNearTap(svgRef, '.arc-main, .event-hit-area', '[data-timeline-mark], [data-pressure-id]')

  // Arc selection also feeds the selectedElements set consumed by
  // processArcsWithUIState (the arc highlight), not just the outward callback.
  const handleArcClickWithSelection = useCallback((arc: ArcWithUIState) => {
    setSelectedArcIds(prev => (prev.size === 1 && prev.has(arc.id) ? prev : new Set([arc.id])))
    handleArcClick(arc)
  }, [handleArcClick])

  const handleEventHoverEnter = useCallback((event: Event, position: { x: number; y: number }) => {
    setHovered({ kind: 'event', event, x: position.x, y: position.y })
  }, [])

  const handleArcHoverEnter = useCallback((arc: ArcWithUIState, position: { x: number; y: number }) => {
    setHovered({ kind: 'arc', arc, x: position.x, y: position.y })
  }, [])

  const handleHoverLeave = useCallback(() => {
    setHovered(null)
  }, [])

  // Convert a viewport clientX into the plot's inner-SVG x (px from the left
  // edge of the time scale's range). Mirrors the double-click handler's
  // coordinate conversion so both paths use d3's invert.
  const clientXToInnerX = useCallback((clientX: number): number | null => {
    const svg = svgRef.current
    if (!svg) return null
    if (typeof svg.getScreenCTM !== 'function' || typeof svg.createSVGPoint !== 'function') return null
    const ctm = svg.getScreenCTM()
    if (!ctm) return null
    const point = svg.createSVGPoint()
    point.x = clientX
    point.y = 0
    const local = point.matrixTransform(ctm.inverse())
    return local.x - marginLeftRef.current
  }, [])

  // A resize grabs an edge, so the edge simply follows the pointer.
  const clientXToDate = useCallback((clientX: number): Date | null => {
    const scale = xScaleRef.current
    const innerX = clientXToInnerX(clientX)
    if (!scale || innerX === null) return null
    return scale.invert(clampInnerX(innerX, innerWidthRef.current))
  }, [clientXToInnerX])

  // A retime preserves the grab offset: the mark keeps its distance from the
  // pointer that started the gesture, instead of snapping its start to the
  // cursor. The new time is the original time advanced by the pointer's own
  // travel, converted through the same scale, at the nearest round date: no
  // finer than what is known of the event's own (one dated to a year moves by
  // years), and its own again where the pointer has not gone half a unit.
  const draggedTime = useCallback(
    (event: Event, startClientX: number, clientX: number): PickedMoment | null => {
      const scale = xScaleRef.current
      const startInnerX = clientXToInnerX(startClientX)
      const currentInnerX = clientXToInnerX(clientX)
      if (!scale || startInnerX === null || currentInnerX === null) return null
      const originInnerX = scale(toInstant(event.timestamp))
      const nextInnerX = originInnerX + (currentInnerX - startInnerX)
      const from = toInstant(event.timestamp)
      const raw = scale.invert(clampInnerX(nextInnerX, innerWidthRef.current))
      const known = datePrecisionOf(event.metadata)
      const step = atLeast(viewStep(), known)
      if (withinHalfStep(from, raw, step, calendarRef.current)) return { date: from, precision: known }
      return pickMoment(raw, step, calendarRef.current, {
        refused: (date) => Boolean(getEventDragViolationRef.current?.(event, date)),
      })
    },
    [clientXToInnerX, viewStep]
  )

  // The bounds an edge dragged to `clientX` gives an arc.
  const draggedBounds = useCallback(
    (arc: Arc, edge: ArcResizeEdge, clientX: number): { start: Date; end: Date } | null => {
      const raw = clientXToDate(clientX)
      if (!raw) return null
      const step = viewStep()
      const from = toInstant(edge === 'start' ? arc.start_time : arc.end_time)
      const picked = withinHalfStep(from, raw, step, calendarRef.current)
        ? from
        : pickMoment(raw, step, calendarRef.current, {
            end: edge === 'end',
            refused: (date) => {
              const bounds = resizedBounds(arc, edge, date)
              return compareInstants(bounds.start, bounds.end) >= 0 || Boolean(getArcResizeViolationRef.current?.(arc, bounds))
            },
          }).date
      return resizedBounds(arc, edge, picked)
    },
    [clientXToDate, viewStep]
  )

  // A mousedown only becomes a drag once the pointer travels past a threshold,
  // so a plain click never fires the drag/resize callbacks. `source` is the
  // element the gesture started on; its mark gets the transient drag highlight.
  // While dragging, a ghost preview shows where the mark would land (updated at
  // most once per animation frame), and Escape abandons the gesture unsaved.
  //
  // `touch` is a finger that a hold has already picked the mark up with
  // (see beginTouchHold): the gesture follows that pointer's events instead of
  // the mouse's, keeps d3 from panning under it, ends without saving if a
  // second finger comes down, and, lifted without moving, opens the mark's
  // actions as a right-click does.
  const beginDrag = useCallback((
    drag: TimelineDrag,
    startClientX: number,
    source: Element | null,
    touch?: { pointerId: number; clientY: number }
  ) => {
    // One gesture at a time: a pen sends both a pointerdown and a mousedown,
    // and only one of them may move the mark.
    dragCleanupRef.current?.()
    let moved = false
    let lastClientX = startClientX
    let frame: number | null = null
    let cleanup = () => {}

    const mark = source?.closest('[data-timeline-mark]') ?? source
    const restoreMark = highlightDraggedMark(mark)

    const computePreview = (clientX: number): DragPreview | null => {
      const scale = xScaleRef.current
      if (drag.type === 'event') {
        const moved = draggedTime(drag.event, startClientX, clientX)
        if (!moved) return null
        const timestamp = moved.date
        return {
          kind: 'event',
          event: drag.event,
          x: scale(timestamp),
          timestamp,
          precision: moved.precision,
          violation: getEventDragViolationRef.current?.(drag.event, timestamp) ?? null,
        }
      }
      const bounds = draggedBounds(drag.arc, drag.edge, clientX)
      if (!bounds) return null
      return {
        kind: 'arc-resize',
        arc: drag.arc,
        edge: drag.edge,
        x1: scale(bounds.start),
        x2: scale(bounds.end),
        y: drag.y,
        bounds,
        violation: getArcResizeViolationRef.current?.(drag.arc, bounds) ?? null,
      }
    }

    const flushPreview = () => {
      frame = null
      setDragPreview(computePreview(lastClientX))
    }

    const track = (clientX: number) => {
      // Not to be moved here (the browser's key may only read, say).
      if (!(drag.type === 'event' ? onEventDragRef : onArcResizeRef).current) return
      if (!moved && Math.abs(clientX - startClientX) < DRAG_THRESHOLD_PX) return
      moved = true
      lastClientX = clientX
      if (typeof window.requestAnimationFrame !== 'function') {
        flushPreview()
      } else if (frame === null) {
        frame = window.requestAnimationFrame(flushPreview)
      }
    }

    const commit = (clientX: number) => {
      if (drag.type === 'event') {
        const moved = draggedTime(drag.event, startClientX, clientX)
        if (!moved) return
        // Move away and back lands on the original timestamp; that write would
        // change nothing, so it is skipped rather than sent to the API.
        if (compareInstants(moved.date, toInstant(drag.event.timestamp)) === 0) return
        movedEventRef.current = { id: drag.event.id, from: drag.event.timestamp }
        onEventDragRef.current?.(drag.event, moved.date, moved.precision)
        return
      }
      const bounds = draggedBounds(drag.arc, drag.edge, clientX)
      if (!bounds) return
      if (
        compareInstants(bounds.start, toInstant(drag.arc.start_time)) === 0 &&
        compareInstants(bounds.end, toInstant(drag.arc.end_time)) === 0
      ) return
      onArcResizeRef.current?.(drag.arc, bounds)
    }

    const handleMouseMove = (native: MouseEvent) => {
      // The button is no longer held: its mouseup was lost (released outside
      // the window, or over another app after Alt+Tab). Cancel, or the next
      // unrelated click anywhere would commit the drag.
      if ((native.buttons & 1) === 0) {
        cleanup()
        return
      }
      track(native.clientX)
    }

    const handleMouseUp = (native: MouseEvent) => {
      const wasMoved = moved
      cleanup()
      if (wasMoved) commit(native.clientX)
    }

    const handlePointerMove = (native: PointerEvent) => {
      if (native.pointerId === touch?.pointerId) track(native.clientX)
    }

    const handlePointerUp = (native: PointerEvent) => {
      if (native.pointerId !== touch?.pointerId) return
      const wasMoved = moved
      fingerDown = false
      cleanup()
      if (wasMoved) {
        commit(native.clientX)
        return
      }
      // Held and lifted where it was: the mark's actions, as a right-click
      // (or a long press anywhere else) would open them.
      swallowClickAt(native.clientX, native.clientY)
      source?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: startClientX, clientY: touch.clientY })
      )
    }

    // The browser took the pointer over (a system gesture), or a second
    // finger came down to pinch: either way this is no longer a drag.
    const handlePointerCancel = (native: PointerEvent) => {
      if (native.pointerId !== touch?.pointerId) return
      // The browser has the finger now, and tells d3 so (touchcancel).
      fingerDown = false
      cleanup()
    }
    const handleOtherPointerDown = (native: PointerEvent) => {
      if (native.pointerId !== touch?.pointerId) cleanup()
    }

    // d3-zoom took the touch when it began (so that a pan or pinch can start
    // on a mark). While the mark is held its moves are the drag's, not a pan:
    // stop them on the way down, before they reach the canvas. The browser's
    // own long-press menu is held back too. Where the finger is now is kept,
    // to hand it back to d3 if the hold lets go with the finger still down.
    let fingerDown = true
    let heldTouch: TouchPoint | null = null
    const blockTouchMove = (native: TouchEvent) => {
      if (native.cancelable) native.preventDefault()
      native.stopPropagation()
      const finger = native.touches?.[0]
      if (finger) heldTouch = { identifier: finger.identifier, clientX: finger.clientX, clientY: finger.clientY }
    }
    const blockContextMenu = (native: MouseEvent) => {
      native.preventDefault()
      native.stopPropagation()
    }

    // Capture phase, so the toolbar's document-level Escape (clear selection)
    // does not also fire for the key that only meant "cancel this drag".
    const handleKeyDown = (native: KeyboardEvent) => {
      if (native.key !== 'Escape') return
      native.preventDefault()
      native.stopPropagation()
      cleanup()
    }

    // Leaving the window (Alt+Tab mid-drag) loses the mouseup: cancel then too.
    const handleBlur = () => cleanup()

    cleanup = () => {
      if (touch) {
        window.removeEventListener('pointermove', handlePointerMove)
        window.removeEventListener('pointerup', handlePointerUp)
        window.removeEventListener('pointercancel', handlePointerCancel)
        window.removeEventListener('pointerdown', handleOtherPointerDown, true)
        window.removeEventListener('touchmove', blockTouchMove, true)
        window.removeEventListener('contextmenu', blockContextMenu, true)
      } else {
        window.removeEventListener('mousemove', handleMouseMove)
        window.removeEventListener('mouseup', handleMouseUp)
      }
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('blur', handleBlur)
      if (frame !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(frame)
      }
      frame = null
      dragCleanupRef.current = null
      setDragPreview(null)
      restoreMark()
      // Let go with the finger still down (a second finger, Escape): d3 takes
      // it from where it is now, not from where the hold began.
      if (touch && fingerDown && heldTouch && svgRef.current) restartTouch(svgRef.current, heldTouch)
    }

    if (touch) {
      window.addEventListener('pointermove', handlePointerMove)
      window.addEventListener('pointerup', handlePointerUp)
      window.addEventListener('pointercancel', handlePointerCancel)
      window.addEventListener('pointerdown', handleOtherPointerDown, true)
      window.addEventListener('touchmove', blockTouchMove, { capture: true, passive: false })
      window.addEventListener('contextmenu', blockContextMenu, true)
    } else {
      window.addEventListener('mousemove', handleMouseMove)
      window.addEventListener('mouseup', handleMouseUp)
    }
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('blur', handleBlur)
    dragCleanupRef.current = cleanup
  }, [draggedBounds, draggedTime])

  // A finger on a mark: held still for TOUCH_HOLD_MS it picks the mark up
  // (beginDrag in touch mode); moved sooner, lifted sooner or joined by a
  // second finger, it lets go, and d3-zoom (which the zoom filter let take the
  // touch) pans or pinches as from anywhere else on the canvas. A mouse or a
  // pen never comes this way: it drags on mousedown, as before.
  const beginTouchHold = useCallback((drag: TimelineDrag, native: React.PointerEvent) => {
    // A finger only: a pen, like a mouse, drags at once (its mousedown).
    if (native.pointerType !== 'touch' || native.isPrimary === false) return
    const { pointerId, clientX: startX, clientY: startY } = native
    const source = native.currentTarget
    let timer: ReturnType<typeof setTimeout> | null = null

    const handleMove = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return
      if (Math.hypot(event.clientX - startX, event.clientY - startY) > TOUCH_SLOP_PX) release()
    }
    const handleEnd = (event: PointerEvent) => {
      if (event.pointerId === pointerId) release()
    }
    const handleOtherDown = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) release()
    }
    // A browser whose long press came first: take it as the hold.
    const handleContextMenu = (event: MouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
      arm()
    }
    function release() {
      if (timer !== null) clearTimeout(timer)
      timer = null
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleEnd)
      window.removeEventListener('pointercancel', handleEnd)
      window.removeEventListener('pointerdown', handleOtherDown, true)
      window.removeEventListener('contextmenu', handleContextMenu, true)
      if (dragCleanupRef.current === release) dragCleanupRef.current = null
    }
    function arm() {
      release()
      beginDrag(drag, startX, source, { pointerId, clientY: startY })
    }

    dragCleanupRef.current?.()
    window.addEventListener('pointermove', handleMove)
    window.addEventListener('pointerup', handleEnd)
    window.addEventListener('pointercancel', handleEnd)
    window.addEventListener('pointerdown', handleOtherDown, true)
    window.addEventListener('contextmenu', handleContextMenu, true)
    timer = setTimeout(arm, TOUCH_HOLD_MS)
    dragCleanupRef.current = release
  }, [beginDrag])

  // Shift+drag across empty plot space draws the span of a new arc; on
  // release the parent opens the arc form with both dates filled in. Escape,
  // a lost button or leaving the window abandons it, as a drag does.
  const beginRangeSelect = useCallback((startClientX: number) => {
    dragCleanupRef.current?.()
    const startDate = clientXToDate(startClientX)
    if (!startDate) return
    let moved = false
    let lastClientX = startClientX
    let frame: number | null = null
    let cleanup = () => {}

    const spanTo = (clientX: number) => {
      const scale = xScaleRef.current
      const other = clientXToDate(clientX)
      if (!other) return null
      const [from, to] = compareInstants(other, startDate) < 0 ? [other, startDate] : [startDate, other]
      const calendar = calendarRef.current
      const start = pickMoment(from, viewStep(), calendar).date
      // Drawn within one unit, the span ends in a finer one.
      const end = pickMoment(to, viewStep(), calendar, { end: true, refused: (date) => compareInstants(date, start) <= 0 }).date
      return { x1: scale(start), x2: scale(end), start, end }
    }
    const flush = () => {
      frame = null
      setRangePreview(spanTo(lastClientX))
    }
    const handleMouseMove = (native: MouseEvent) => {
      if ((native.buttons & 1) === 0) {
        cleanup()
        return
      }
      if (!moved && Math.abs(native.clientX - startClientX) < DRAG_THRESHOLD_PX) return
      moved = true
      lastClientX = native.clientX
      if (typeof window.requestAnimationFrame !== 'function') flush()
      else if (frame === null) frame = window.requestAnimationFrame(flush)
    }
    const handleMouseUp = (native: MouseEvent) => {
      const wasMoved = moved
      cleanup()
      if (!wasMoved) return
      const span = spanTo(native.clientX)
      if (span && compareInstants(span.start, span.end) < 0) onArcCreateRef.current?.({ start: span.start, end: span.end })
    }
    const handleKeyDown = (native: KeyboardEvent) => {
      if (native.key !== 'Escape') return
      native.preventDefault()
      native.stopPropagation()
      cleanup()
    }
    const handleBlur = () => cleanup()
    cleanup = () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('blur', handleBlur)
      if (frame !== null && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frame)
      frame = null
      dragCleanupRef.current = null
      setRangePreview(null)
    }
    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('blur', handleBlur)
    dragCleanupRef.current = cleanup
  }, [clientXToDate, viewStep])

  const handleSvgMouseDown = useCallback((native: React.MouseEvent<SVGSVGElement>) => {
    if (!native.shiftKey || native.button !== 0 || !onArcCreateRef.current) return
    const target = native.target
    if (target instanceof Element && target.closest('[data-timeline-mark]')) return
    // Only on the plot: not in the margins or on the axis below it.
    const innerX = clientXToInnerX(native.clientX)
    if (innerX === null || innerX < 0 || innerX > innerWidthRef.current) return
    native.preventDefault()
    beginRangeSelect(native.clientX)
  }, [beginRangeSelect, clientXToInnerX])

  const handleEventDragStart = useCallback((event: Event, native: React.MouseEvent) => {
    if (native.button !== 0) return
    beginDrag({ type: 'event', event }, native.clientX, native.currentTarget)
  }, [beginDrag])

  const handleArcResizeStart = useCallback((arc: ArcWithUIState, edge: ArcResizeEdge, native: React.MouseEvent) => {
    if (native.button !== 0) return
    beginDrag({ type: 'arc-resize', arc, edge, y: yScale(arc.renderLevel) }, native.clientX, native.currentTarget)
  }, [beginDrag, yScale])

  const handleEventTouchStart = useCallback((event: Event, native: React.PointerEvent) => {
    beginTouchHold({ type: 'event', event }, native)
  }, [beginTouchHold])

  const handleArcResizeTouchStart = useCallback((arc: ArcWithUIState, edge: ArcResizeEdge, native: React.PointerEvent) => {
    beginTouchHold({ type: 'arc-resize', arc, edge, y: yScale(arc.renderLevel) }, native)
  }, [beginTouchHold, yScale])

  // Clear any in-flight window listeners if Timeline unmounts mid-gesture.
  useEffect(() => () => {
    dragCleanupRef.current?.()
  }, [])

  const handleEventAssignment = useCallback(async (eventId: string, arcId: string | null) => {
    const ev = events.find(e => e.id === eventId)
    const arc = arcId ? arcs.find(a => a.id === arcId) : null
    if (ev && arc && onEventAssignToArc) await onEventAssignToArc(ev, arc)
    setEventAssignmentModal({ isOpen: false, event: null, position: null })
  }, [events, arcs, onEventAssignToArc])

  const handleEventAssignmentCancel = useCallback(() => {
    setEventAssignmentModal({ isOpen: false, event: null, position: null })
  }, [])

  // Reset zoom handler
  const handleResetZoom = useCallback(() => {
    setVisibleTimeRange(originalExtent)
    if (svgRef.current && zoomRef.current) {
      zoomToWhole(svgRef.current, zoomRef.current)
    }
  }, [originalExtent])

  // Set up zoom and pan behavior
  useEffect(() => {
    if (!svgRef.current) return

    const svg = d3.select(svgRef.current)

    // Create base scale from original extent (prevents zoom compounding).
    // d3 measures the pointer in the SVG's pixels, so the base scale lays the
    // extent where the plot is in the SVG, and the extents d3 keeps the view
    // inside are the plot's: a wheel or a pinch then zooms about the time
    // under the pointer, and a pan stops at the extent's ends (#128).
    const plotLeft = marginLeft
    const plotRight = marginLeft + innerWidth
    // Held in a ref: d3 hands the rest of a gesture already under way (a
    // wheel's last 150 ms, a drag, a pinch) to the listener of the behaviour
    // it began with, which must read today's extent, not the one it closed over.
    const baseTimeScale = instantScale()
      .domain([originalExtent.start, originalExtent.end])
      .range([plotLeft, plotRight])
    zoomBaseScaleRef.current = baseTimeScale

    const zoom = d3.zoom<SVGSVGElement, unknown>()
      .scaleExtent([MIN_ZOOM, maxZoom])
      .translateExtent([[plotLeft, 0], [plotRight, svgHeight]])
      .extent([[plotLeft, 0], [plotRight, svgHeight]])
      .on('zoom', (event) => {
        // A transform set to match the view already shown (see setZoomQuietly).
        if (quietZoomRef.current) return
        const { transform } = event
        zoomScaleRef.current = transform.k
        // Every zoom but the narrow canvas's own opening one is the user's,
        // unless it lands exactly on the whole extent again, as an extent
        // change does: Fit to View, '0', or keyboard '+'/'-' steps that land
        // back on 1x. The wheel does not stop at 1x (it overshoots, to 0.5x
        // at the most), and a view zoomed out past the whole is the user's own.
        userZoomedRef.current = !openingZoomRef.current && !(transform.k === 1 && transform.x === 0)

        // Calculate new domain from the ORIGINAL scale
        const shown = rangeShown(transform, zoomBaseScaleRef.current ?? baseTimeScale)
        setVisibleTimeRange(shown)
        onTimeRangeChangeRef.current?.(shown, { atMaxZoom: atMaxZoom(transform.k) })
      })

    // Keep a mouse pan from starting on a timeline mark: otherwise d3 calls
    // stopImmediatePropagation on mousedown and React never sees the gesture.
    // Wheel-zoom over a mark is still allowed, and so is a touch: a finger
    // that lands on a mark pans or pinches like one anywhere else, unless it
    // is held still long enough to pick the mark up (beginTouchHold), which
    // React hears through the pointerdown that comes before the touchstart.
    // `.filter` is public d3 API and every d3 test double registers it, so
    // this is a direct call: an optional call would silently run a different
    // interaction model in a suite whose mock omitted it.
    zoom.filter((event: MouseEvent) => {
      const onMark =
        event.target instanceof Element && event.target.closest('[data-timeline-mark]') !== null
      if (onMark && event.type !== 'wheel' && event.type !== 'touchstart') return false
      // Shift+drag on the plot draws a new arc's span (see beginRangeSelect),
      // when the parent takes one; it does not pan.
      if (event.type === 'mousedown' && event.shiftKey && onArcCreateRef.current) return false
      return (!event.ctrlKey || event.type === 'wheel') && !event.button
    })

    zoomRef.current = zoom
    svg.call(zoom)
    const stopPageScroll = svgRef.current ? scrollPageOnSteepSwipe(svgRef.current) : () => {}
    // Double-click is reserved for event creation, so drop d3's double-click zoom.
    svg.on('dblclick.zoom', null)

    // A phone fitted the whole history into ~300px: nineteen marks in 230px,
    // overlapping, too close to tap. On a phone or a touch screen open zoomed
    // in to about a touch target per event, once per history; panning reaches
    // the rest and Fit to View still shows it all. A desktop opens on the
    // whole extent however narrow its panels leave the canvas, because a
    // mouse needs no touch targets (#142). A branch opens on its point of
    // divergence, a third of the way in, because that is where it differs from
    // the history it came from; anything else opens at the start.
    const openingKey = `${viewKey ?? ''}|${divergenceTime ?? ''}`
    // A history left at some view opens there again, not at its start.
    if (openedRef.current === null && recalledRef.current?.view) openedRef.current = openingKey
    // Not before the canvas is measured: once applied (or found not to
    // apply) for a history, it is not tried again at the real width.
    if (widthMeasured && opensZoomedForTouch() && openedRef.current !== openingKey) {
      openedRef.current = openingKey
      const k = Math.min(maxZoom, (domainEventCount * TOUCH_SPACING_PX) / innerWidth)
      // Not over a view the user zoomed or panned to: one the extent change
      // kept, or one zoomed on a wide canvas that a resize has made narrow.
      // Nor for a history too full for marks on any canvas, which opens whole:
      // its bars are wide enough to tap.
      if (k > 1.2 && !fullOnAnyCanvas && !viewKeptRef.current && !userZoomedRef.current) {
        let tx = 0
        const divergenceAt = divergenceTime !== null ? instantOfAxisTime(divergenceTime) : null
        if (divergenceAt) {
          const base = instantScale().domain([originalExtent.start, originalExtent.end]).range([0, innerWidth])
          const wanted = -base(divergenceAt) * k + innerWidth / 3
          tx = Math.min(0, Math.max(innerWidth - innerWidth * k, wanted))
        }
        openingZoomRef.current = true
        try {
          svg.call(zoom.transform, zoomTransformAt(tx, k, marginLeft))
        } finally {
          openingZoomRef.current = false
        }
      }
    }

    return () => {
      svg.on('.zoom', null)
      stopPageScroll()
    }
  }, [originalExtent, innerWidth, marginLeft, svgHeight, domainEventCount, divergenceTime, widthMeasured, maxZoom, viewKey, fullOnAnyCanvas])

  // The stretch d3's transform shows now. It is ahead of `visibleTimeRange`
  // inside a commit that changed the extent: the effects above have set it.
  const viewNow = (): TimeRange => {
    const whole = { start: originalExtent.start, end: originalExtent.end }
    const transform = svgRef.current ? (d3.zoomTransform(svgRef.current) as d3.ZoomTransform | undefined) : undefined
    if (!transform || !(innerWidth > 0)) return whole
    const base = instantScale().domain([whole.start, whole.end]).range([marginLeft, marginLeft + innerWidth])
    const { start, end } = rangeShown(transform, base)
    return start && end ? { start, end } : whole
  }

  const showRangeRef = useRef<(range: TimeRange, animate?: boolean) => void>(() => {})
  const showRange = (range: TimeRange, animate = false) => {
    const zoom = zoomRef.current
    const view = viewOf(range, originalExtent, innerWidth, maxZoomRef.current)
    if (!svgRef.current || !zoom || !view) return
    const transform = view.k === 1 ? d3.zoomIdentity : zoomTransformAt(view.x, view.k, marginLeft)
    if (animate) glideTo(svgRef.current, zoom, transform)
    else d3.select(svgRef.current).call(zoom.transform, transform)
  }
  showRangeRef.current = showRange

  // Filters: every match is in view when they change, whatever was zoomed to
  // before (a phone's opening zoom showed an empty chart over "1 event"), and
  // the view from before them comes back when they are cleared.
  const shownFilterRef = useRef<{ view: string | undefined; filter: string } | null>(null)
  const beforeFiltersRef = useRef<TimeRange | null>(null)
  useEffect(() => {
    if (!widthMeasured) return
    if (shownFilterRef.current === null || shownFilterRef.current.view !== viewKey) {
      shownFilterRef.current = { view: viewKey, filter: recalledRef.current?.view?.filterKey ?? '' }
      beforeFiltersRef.current = recalledRef.current?.view?.beforeFilters ?? null
    }
    const was = shownFilterRef.current.filter
    if (was === filterKey) return
    shownFilterRef.current.filter = filterKey
    if (was === '') {
      // As it was last drawn, before the matches replaced the events; null for the whole.
      const drawn = visibleTimeRangeRef.current
      beforeFiltersRef.current = drawn && !wholeInViewRef.current ? drawn : null
    }
    if (filterKey === '') {
      showRange(beforeFiltersRef.current ?? originalExtent)
      beforeFiltersRef.current = null
      return
    }
    const view = viewNow()
    const hidden = events.some((ev) => {
      const at = toInstant(ev.timestamp)
      return compareInstants(at, view.start) < 0 || compareInstants(at, view.end) > 0
    })
    const matches = hidden ? paddedExtent(events, [], worldCalendar) : null
    if (matches) showRange(matches)
    // Only a change of the filters moves the view; the events are the matches it came with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, viewKey, widthMeasured])

  // Keep the selected event on screen, and the one just moved. Selecting one
  // from the inspector, a list or the keyboard, saving a new one or giving one
  // another date could leave it outside the zoomed window; the window pans to
  // centre it, keeping the zoom level. Once per selection and date: panning
  // away afterwards is the user's choice. A new event is selected before the
  // read that brings it, so this waits for it.
  const revealedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!widthMeasured) return
    const reveal = (id: string): string | null => {
      const ev = events.find((candidate) => candidate.id === id)
      if (!ev) return null
      const key = `${ev.id}|${ev.timestamp}`
      const t = toInstant(ev.timestamp)
      const view = viewNow()
      if (axisOf(t) === null || (compareInstants(t, view.start) >= 0 && compareInstants(t, view.end) <= 0)) return key
      const half = msApart(view.start, view.end) / 2
      showRange({ start: addInstantMs(t, -half), end: addInstantMs(t, half) }, true)
      return key
    }
    if (!selectedEventId) revealedRef.current = null
    else {
      const ev = events.find((candidate) => candidate.id === selectedEventId)
      if (ev && revealedRef.current !== `${ev.id}|${ev.timestamp}`) revealedRef.current = reveal(selectedEventId)
    }
    const moved = movedEventRef.current
    if (moved && moved.id !== selectedEventId) {
      const ev = events.find((candidate) => candidate.id === moved.id)
      if (ev && ev.timestamp !== moved.from) {
        movedEventRef.current = null
        reveal(moved.id)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedEventId, events, widthMeasured])

  // Zoom to one event and its nearest neighbour (the event's own menu).
  const zoomedToRef = useRef<number | null>(null)
  useEffect(() => {
    if (!zoomTo || zoomedToRef.current === zoomTo.token) return
    const ev = events.find((candidate) => candidate.id === zoomTo.eventId)
    if (!ev) return
    zoomedToRef.current = zoomTo.token
    const range = rangeAroundEvent(ev, events, worldCalendar)
    if (range) showRange(range, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoomTo, events])

  // What is shown is kept for the next time this history's timeline opens. Not
  // before its opening zoom: a phone's first draw is the whole history.
  useEffect(() => {
    if (!visibleTimeRange) return
    wholeInViewRef.current = nearlySameRange(originalExtent, visibleTimeRange)
    if (viewKey === undefined || !widthMeasured) return
    if (opensZoomedForTouch() && openedRef.current === null) return
    rememberTimelineView(viewKey, { range: wholeInViewRef.current ? null : visibleTimeRange, filterKey, beforeFilters: beforeFiltersRef.current })
  }, [visibleTimeRange, originalExtent, viewKey, filterKey, widthMeasured])

  // Pan/zoom keys of the canvas (arrow keys and PageUp/PageDown pan, +/-
  // zoom, 0 resets). Returns whether the key was one of them.
  // `focus` is the inner-SVG x of a focused mark to zoom around (canvas keys
  // zoom around the plot's centre, the centre of d3's extent).
  const handleViewportKey = useCallback((event: React.KeyboardEvent<SVGSVGElement>, focusX?: number): boolean => {
    const zoom = zoomRef.current
    if (!svgRef.current || !zoom) return false

    const svg = d3.select(svgRef.current)
    // translateBy moves in the zoomed space, k screen pixels to the unit:
    // divided by k, a step is the same distance on screen at any zoom.
    const k = zoomScaleRef.current > 0 ? zoomScaleRef.current : 1
    const panStep = 60 / k
    const pageStep = 240 / k
    const zoomAt = (factor: number) => {
      if (focusX === undefined) {
        svg.call(zoom.scaleBy, factor)
      } else {
        svg.call(zoom.scaleBy, factor, [marginLeftRef.current + focusX, 0])
      }
    }

    switch (event.key) {
      case 'ArrowLeft':
        svg.call(zoom.translateBy, panStep, 0)
        break
      case 'ArrowRight':
        svg.call(zoom.translateBy, -panStep, 0)
        break
      case 'PageUp':
        svg.call(zoom.translateBy, pageStep, 0)
        break
      case 'PageDown':
        svg.call(zoom.translateBy, -pageStep, 0)
        break
      case '+':
      case '=':
        zoomAt(1.25)
        break
      case '-':
      case '_':
        zoomAt(0.8)
        break
      case '0':
        handleResetZoom()
        break
      default:
        return false
    }
    event.preventDefault()
    return true
  }, [handleResetZoom])

  // Focus that waits for a mark to mount: moving to a mark outside the render
  // window pans the view first, and the mark only exists after that render.
  // A request that has not resolved after a couple of renders is dropped, so
  // a mark that never mounts cannot pull focus away later.
  const pendingFocusRef = useRef<{ key: MarkKey; attempts: number } | null>(null)
  const focusPendingMark = useCallback((): boolean => {
    const pending = pendingFocusRef.current
    const svg = svgRef.current
    if (!pending || !svg) return false
    for (const el of svg.querySelectorAll('[data-mark-key]')) {
      if (el.getAttribute('data-mark-key') === pending.key && el instanceof SVGElement) {
        pendingFocusRef.current = null
        el.focus()
        return true
      }
    }
    pending.attempts += 1
    if (pending.attempts > 2) pendingFocusRef.current = null
    return false
  }, [])
  // Whether keyboard focus is inside the canvas. A focused mark that a
  // pointer pan or zoom culls from the window is removed from the DOM, and
  // browsers drop focus to <body> without a blur; focus then returns to the
  // canvas instead of leaving the timeline.
  // A bar that opened into others or into marks, or a mark that joined a bar,
  // hands its focus to what is drawn at its time.
  const focusWithinRef = useRef(false)
  /** The time of the mark that has focus, or that focus was asked for. */
  const focusTimeRef = useRef<AxisTime | null>(null)
  useEffect(() => {
    if (focusPendingMark()) return
    const active = document.activeElement
    if (focusWithinRef.current && (active === null || active === document.body)) {
      // A bar opened to the pixel starts at the view's edge, give or take the
      // scale's rounding: a pixel out is in.
      const asked = focusTimeRef.current
      const pixel = (viewSpan.end - viewSpan.start) / BigInt(Math.max(1, Math.round(innerWidth))) + 1n
      const at = asked === null || asked < viewSpan.start - pixel || asked > viewSpan.end + pixel
        ? null
        : asked < viewSpan.start ? viewSpan.start : asked > viewSpan.end ? viewSpan.end : asked
      const track = navModel.lanes[navModel.lanes.length - 1]
      const heir = at !== null && track ? nearestItem(track, at, viewSpan) : null
      const found = heir ? svgRef.current?.querySelector(`[data-mark-key="${CSS.escape(heir)}"]`) : null
      if (found instanceof SVGElement) found.focus({ preventScroll: true })
      else svgRef.current?.focus({ preventScroll: true })
    }
  })

  // Zoom to a bar's stretch of time. From the keyboard at once, focus going to
  // the first thing in it; a pointer glides there and leaves focus be.
  const openBar = useCallback((bar: PeriodBar, byPointer: boolean) => {
    const start = instantOfAxisTime(bar.start)
    const end = instantOfAxisTime(bar.end)
    if (!start || !end) return
    setHovered(null)
    if (byPointer) {
      barOpenedAtRef.current = Date.now()
      focusWithinRef.current = false
      if (document.activeElement instanceof SVGElement) document.activeElement.blur()
    }
    const [d0, d1] = xScaleRef.current.domain()
    const inView = msApart(d0, d1)
    // A bar about as wide as the view: closer in on its middle, or it would open onto itself.
    const middle = addInstantMs(start, msApart(start, end) / 2)
    const range = msApart(start, end) > inView / 2
      ? { start: addInstantMs(middle, -inView / 8), end: addInstantMs(middle, inView / 8) }
      : { start, end }
    // Where the view will begin: the first bar may start before the history does.
    if (!byPointer) focusTimeRef.current = toAxisTime(compareInstants(range.start, d0) < 0 ? d0 : range.start)
    showRangeRef.current(range, byPointer)
  }, [])

  const handleBarHoverEnter = useCallback((bar: PeriodBar, position: { x: number; y: number }) => {
    setHovered({ kind: 'period', bar, x: position.x, y: position.y })
  }, [])

  const [, setFocusRequest] = useState(0)
  // Pan to a moment (when it is out of view), and give focus to what is drawn there.
  const focusTime = useCallback((at: AxisTime) => {
    const date = instantOfAxisTime(at)
    const svg = svgRef.current
    if (!date || !svg) return
    focusTimeRef.current = at
    const [d0, d1] = xScaleRef.current.domain()
    if (compareInstants(date, d0) < 0 || compareInstants(date, d1) > 0) {
      const half = msApart(d0, d1) / 2
      showRangeRef.current({ start: addInstantMs(date, -half), end: addInstantMs(date, half) })
    }
    // The effect above finds it once it is drawn.
    setFocusRequest((n) => n + 1)
    if (document.activeElement instanceof SVGElement) document.activeElement.blur()
    focusWithinRef.current = true
  }, [])

  // Move keyboard focus to a mark, panning it into view first when it is off
  // screen (or not mounted at all) so focus is never invisible.
  const focusMark = useCallback((key: MarkKey) => {
    setActiveMarkKey(key)
    pendingFocusRef.current = { key, attempts: 0 }
    const span = markSpan(navModel, key)
    const svg = svgRef.current
    const zoom = zoomRef.current
    if (span && svg && zoom) {
      const scale = xScaleRef.current
      const iw = innerWidthRef.current
      const x1 = scale(instantOfAxisTime(span.start) ?? new Date(NaN))
      const x2 = scale(instantOfAxisTime(span.end) ?? new Date(NaN))
      if (x2 < 0 || x1 > iw) {
        // translateBy works in untransformed units, so a screen shift of dx is
        // dx / k, where k is how far the view is zoomed in from the extent.
        const [d0, d1] = scale.domain() as [Date, Date]
        const visibleSpan = msApart(d0, d1)
        const fullSpan = msApart(originalExtent.start, originalExtent.end)
        const k = visibleSpan > 0 ? fullSpan / visibleSpan : 1
        // Centre an event (or a short arc); a long arc brings its start in.
        const target = x2 - x1 > iw * 0.8 ? x1 - iw * 0.1 : (x1 + x2) / 2 - iw / 2
        d3.select(svg).call(zoom.translateBy, -target / k, 0)
      }
    }
    focusPendingMark()
  }, [navModel, originalExtent, focusPendingMark])

  // The step a keyboard retime/resize moves by, from what is on screen. Kept
  // while the keys stay on one mark and the view is not zoomed: moving the
  // first or last event changes the extent, and with it the years on screen,
  // and "right, left" is to end where it began.
  const heldStepRef = useRef<{ key: MarkKey; zoom: number; step: TimeStep } | null>(null)
  const keyboardStep = useCallback((key: MarkKey) => {
    const zoom = zoomScaleRef.current
    const held = heldStepRef.current
    if (held && held.key === key && held.zoom === zoom) return held.step
    const [d0, d1] = xScaleRef.current.domain() as [Date, Date]
    const step = keyboardTimeStep(msApart(d0, d1))
    heldStepRef.current = { key, zoom, step }
    return step
  }, [])

  // Open a mark's context menu from the keyboard, anchored under the mark.
  const openMarkMenu = useCallback((key: MarkKey, element: Element) => {
    const parsed = parseMarkKey(key)
    if (!parsed) return
    keyboardMenuAtRef.current = Date.now()
    const rect = element.getBoundingClientRect()
    const position = { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.bottom) }
    if (parsed.kind === 'event') {
      const ev = eventsById.get(parsed.id)
      if (!ev) return
      if (onEventContextMenu) {
        onEventContextMenu(ev, position)
      } else {
        setEventAssignmentModal({
          isOpen: true,
          event: ev,
          position: { x: position.x + window.scrollX, y: position.y + window.scrollY },
        })
      }
      return
    }
    const arc = arcsById.get(parsed.id)
    if (arc) onArcContextMenu?.(arc, position)
  }, [eventsById, arcsById, onEventContextMenu, onArcContextMenu])

  // Retime an event, or move an arc, by whole keyboard steps. Both go through
  // the same callbacks as a drag, so validation and undo apply unchanged.
  const moveMarkInTime = useCallback((key: MarkKey, direction: -1 | 1) => {
    const parsed = parseMarkKey(key)
    if (!parsed) return
    const step = keyboardStep(key)
    if (parsed.kind === 'event') {
      const ev = eventsById.get(parsed.id)
      if (!ev) return
      movedEventRef.current = { id: ev.id, from: ev.timestamp }
      onEventDragRef.current?.(ev, offsetByStep(toInstant(ev.timestamp), step, direction), finerPrecision(datePrecisionOf(ev.metadata), step.unit))
      return
    }
    const arc = arcsById.get(parsed.id)
    if (!arc) return
    // The arc moves whole (see movedArcBounds), by exact axis arithmetic.
    const bounds = movedArcBounds(arc.start_time, arc.end_time, step, direction)
    if (bounds) onArcResizeRef.current?.(arc, bounds)
  }, [eventsById, arcsById, keyboardStep])

  // Move one edge of an arc by a keyboard step; the edge never crosses the other.
  const resizeArcEdge = useCallback((arcId: string, edge: ArcResizeEdge, direction: -1 | 1) => {
    const arc = arcsById.get(arcId)
    if (!arc) return
    const moved = offsetByStep(toInstant(edge === 'start' ? arc.start_time : arc.end_time), keyboardStep(arcMarkKey(arcId)), direction)
    onArcResizeRef.current?.(arc, resizedBounds(arc, edge, moved))
  }, [arcsById, keyboardStep])

  // Where the history has its next event past a moment, loaded or not.
  const eventBeyond = useCallback((at: AxisTime, way: 'prev' | 'next'): AxisTime | null => {
    const found: AxisTime[] = []
    const place = way === 'next' ? countBefore(loaded.times, at + 1n) : countBefore(loaded.times, at) - 1
    if (loaded.times[place] !== undefined) found.push(loaded.times[place])
    if (wholeMissing) {
      for (const n of wholeMissing.places) {
        const middle = wholeMissing.origin + wholeMissing.width * BigInt(n) + wholeMissing.width / 2n
        if (way === 'next' ? middle > at : middle < at) found.push(middle)
      }
    }
    return found.reduce<AxisTime | null>((best, t) => (best === null || (way === 'next' ? t < best : t > best) ? t : best), null)
  }, [loaded, wholeMissing])
  const goToEnd = useCallback((end: 'first' | 'last') => {
    // The ends of the history are loaded (its overview holds them).
    const at = end === 'first' ? loaded.times[0] : loaded.times[loaded.times.length - 1]
    if (at !== undefined) focusTime(at)
  }, [loaded, focusTime])

  // Keys on a focused mark. Enter/Space (select) and Shift+Enter (expand an
  // arc) are answered by the mark itself; everything else lands here.
  const handleMarkKey = useCallback((event: React.KeyboardEvent<SVGSVGElement>, key: MarkKey, element: Element) => {
    const isArc = key.startsWith('arc:')
    const move = (to: NavMove) => {
      const range = xScaleRef.current.domain() as [Date, Date]
      const onTrack = navModel.index.get(key)?.lane === navModel.lanes.length - 1
      // Among bars the lane is only what is drawn: its ends, and what lies past them, are looked up.
      if (bars.length > 0 && onTrack && (to === 'first' || to === 'last')) {
        goToEnd(to)
        return
      }
      const next = navigate(navModel, key, to, { start: range[0], end: range[1] })
      if (next) focusMark(next)
      else if (bars.length > 0 && onTrack && (to === 'prev' || to === 'next')) {
        const span = markSpan(navModel, key)
        const beyond = span && eventBeyond(to === 'next' ? span.end : span.start, to)
        if (beyond) focusTime(beyond)
      }
    }

    if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
      event.preventDefault()
      openMarkMenu(key, element)
      return
    }

    if (event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault()
      moveMarkInTime(key, event.key === 'ArrowLeft' ? -1 : 1)
      return
    }

    // [ moves the start edge, ] the end edge: bare keys grow the arc outward,
    // Shift shrinks it inward. Matched by physical key so Shift+[ (which
    // types "{" on many layouts) still reads as the start edge.
    const bracket =
      event.code === 'BracketLeft' || event.key === '[' || event.key === '{'
        ? 'start'
        : event.code === 'BracketRight' || event.key === ']' || event.key === '}'
          ? 'end'
          : null
    if (bracket) {
      if (!isArc) return
      event.preventDefault()
      const outward = bracket === 'start' ? -1 : 1
      resizeArcEdge(key.slice('arc:'.length), bracket, (event.shiftKey ? -outward : outward) as -1 | 1)
      return
    }

    // Zoom before the Shift bail-out: '+' is Shift+'=' on many layouts.
    if (MARK_ZOOM_KEYS.has(event.key)) {
      const span = markSpan(navModel, key)
      const scale = xScaleRef.current
      const x = span ? scale(instantOfAxisTime((span.start + span.end) / 2n) ?? new Date(NaN)) : undefined
      handleViewportKey(event, x !== undefined ? clampInnerX(x, innerWidthRef.current) : undefined)
      return
    }

    if (event.shiftKey) return

    switch (event.key) {
      case 'ArrowLeft':
        event.preventDefault()
        move('prev')
        return
      case 'ArrowRight':
        event.preventDefault()
        move('next')
        return
      case 'ArrowUp':
        event.preventDefault()
        move('up')
        return
      case 'ArrowDown':
        event.preventDefault()
        move('down')
        return
      case 'Home':
        event.preventDefault()
        move('first')
        return
      case 'End':
        event.preventDefault()
        move('last')
        return
      case 'Escape':
        // With an event selected, Escape clears it first (the view's
        // document-level handler does that), focus staying on the mark: the
        // legend promises "Esc clears", and moving focus instead made it take
        // two presses. With nothing selected, Escape steps back to the canvas,
        // where the arrow keys pan; stopped so nothing else acts on it.
        if (selectedEventIdRef.current) return
        event.preventDefault()
        event.stopPropagation()
        svgRef.current?.focus()
        return
    }
  }, [navModel, bars, focusMark, focusTime, eventBeyond, goToEnd, openMarkMenu, moveMarkInTime, resizeArcEdge, handleViewportKey])

  // One keydown handler for the whole canvas: keys on a mark navigate or act
  // on it; keys on the canvas itself pan and zoom, and Enter/Home/End step
  // into the marks. Ctrl/Cmd/Alt combinations belong to the browser and the
  // app (view switching is Alt+1/2/3), so they are never handled here.
  const handleKeyDown = useCallback((event: React.KeyboardEvent<SVGSVGElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const target = event.target
    const mark = target instanceof Element ? target.closest('[data-mark-key]') : null
    const markKey = mark?.getAttribute('data-mark-key')
    if (mark && markKey) {
      handleMarkKey(event, markKey, mark)
      return
    }
    if (target !== svgRef.current) return

    if (event.key === 'Enter' || event.key === ' ') {
      if (tabStopKey) {
        event.preventDefault()
        focusMark(tabStopKey)
      }
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      if (bars.length > 0) {
        event.preventDefault()
        goToEnd(event.key === 'Home' ? 'first' : 'last')
        return
      }
      const track = navModel.lanes[navModel.lanes.length - 1]
      const item = event.key === 'Home' ? track?.[0] : track?.[track.length - 1]
      if (item) {
        event.preventDefault()
        focusMark(item.key)
      }
      return
    }
    handleViewportKey(event)
  }, [handleMarkKey, handleViewportKey, focusMark, goToEnd, bars, tabStopKey, navModel])

  const handleBlur = useCallback((event: React.FocusEvent<SVGSVGElement>) => {
    const next = event.relatedTarget
    if (!(next instanceof Node && svgRef.current?.contains(next))) focusWithinRef.current = false
  }, [])

  // Remember which mark has focus, so it stays the tab stop.
  const handleFocusCapture = useCallback((event: React.FocusEvent<SVGSVGElement>) => {
    focusWithinRef.current = true
    const target = event.target
    const key = target instanceof Element ? target.closest('[data-mark-key]')?.getAttribute('data-mark-key') : null
    focusTimeRef.current = null
    if (!key) return
    setActiveMarkKey(key)
    const span = markSpan(navModel, key)
    if (span && !key.startsWith('arc:')) focusTimeRef.current = key.startsWith(periodKeyPrefix) ? span.start : (span.start + span.end) / 2n
  }, [navModel])

  const instructionsId = useId()
  // Per-instance clip id: two timelines on one page must not share one.
  const clipId = `timeline-clip-${instructionsId.replace(/:/g, '')}`
  const ghostLabel = ghost?.label
  const canvasLabel = useMemo(() => {
    const total = periods?.whole.total ?? 0
    const held = total > events.length ? `${total} events (${events.length} loaded)` : `${events.length} events`
    const base = `Timeline with ${held} and ${arcs.length} arcs${drawnAs === 'bars' ? ', drawn as bars that count the events of each stretch of time' : ''}`
    if (ghostLabel === undefined || !ghostEvents) return base
    const divergenceAt = divergenceTime !== null ? instantOfAxisTime(divergenceTime) : null
    const diverges = divergenceAt ? `, diverging ${formatHistoricalTimestamp(divergenceAt)}` : ''
    return `${base}. Branch of ${ghostLabel}${diverges}; the original's ${ghostCounts?.total ?? ghostEvents.length} events are drawn faintly beneath for comparison`
  }, [events.length, periods, drawnAs, arcs.length, ghostLabel, ghostEvents, ghostCounts, divergenceTime])

  return (
    <div ref={containerRef} className={`timeline-container relative ${className}`}>
      {/* Read by assistive tech when the canvas takes focus. */}
      <p id={`${instructionsId}-keys`} className="sr-only">
        Arrow keys pan the timeline, plus and minus zoom, 0 resets. Tab or Enter moves into the marks. On a
        mark: left and right arrows step through its lane in time order, up and down move between arc rows and
        the event track, Home and End jump to the ends of the lane, Enter selects, Shift with left or right
        arrow moves the mark in time, Shift+F10 opens its actions, and Escape returns to the canvas. On an arc,
        Shift+Enter expands or collapses its sub-arcs, left bracket moves its start and right bracket its end
        outward, and with Shift inward. Where there are too many events to draw one by one, or some are not
        loaded, a bar stands for a stretch of time and says how many events it holds: Enter zooms in on it.
      </p>
      {/* A composite widget, not an image: role="img" made the marks
          presentational. The canvas is focusable for pan/zoom (Escape from a
          mark returns here); the one tab stop is a mark (roving tabindex),
          and the canvas only takes Tab itself when there are no marks. */}
      <svg
        ref={svgRef}
        width={width}
        height={svgHeight}
        role="application"
        aria-roledescription="timeline"
        data-timeline-canvas=""
        tabIndex={tabStopKey ? -1 : 0}
        aria-label={canvasLabel}
        aria-describedby={`${instructionsId}-keys`}
        onKeyDown={handleKeyDown}
        onFocus={handleFocusCapture}
        onBlur={handleBlur}
        onDoubleClick={handleSvgDoubleClickGuarded}
        onMouseDown={handleSvgMouseDown}
        // Chrome colours are theme tokens so the canvas follows html.dark. No
        // inline outline: the global :focus-visible ring (index.css) marks
        // keyboard focus on the canvas itself. A finger's gestures on the
        // canvas are the timeline's (d3 pans and pinches, a hold drags), but
        // for a swipe up or down, which scrolls the page (pageScroll.ts), so
        // the browser keeps its callout and text selection out.
        style={{ border: '1px solid var(--border-subtle)', borderRadius: 4, background: 'var(--surface-card)', touchAction: CANVAS_TOUCH_ACTION, WebkitTouchCallout: 'none', WebkitUserSelect: 'none', userSelect: 'none' }}
      >
        {/* Clip path to constrain content to inner area */}
        <defs>
          <clipPath id={clipId}>
            {/* With no arcs and no band the plate may rise into the top margin (layout.plateTopLimit < 0); otherwise the clip is the plot. */}
            <rect x={0} y={clipTop} width={innerWidth} height={axisY - clipTop} />
          </clipPath>
        </defs>
        <g transform={`translate(${margin.left},${margin.top})`}>
          {/* Background */}
          <rect
            x={0}
            y={0}
            width={innerWidth}
            height={axisY}
            style={{ fill: 'var(--surface-card)' }}
          />

          {/* Clipped content area - prevents elements from escaping when zooming */}
          <g clipPath={`url(#${clipId})`}>
            {/* After the split: the branch's own history, washed in the
                divergence amber so "before" and "after" read at a glance. */}
            {divergence && (() => {
              const x = Math.max(0, xScale(divergence))
              if (x >= innerWidth) return null
              return (
                <rect
                  className="timeline-after-divergence"
                  data-testid="timeline-after-divergence"
                  x={x}
                  y={0}
                  width={innerWidth - x}
                  height={axisY}
                  style={{ fill: 'var(--accent-divergence)', fillOpacity: 'var(--divergence-wash)' }}
                  pointerEvents="none"
                  aria-hidden="true"
                />
              )
            })()}

            {/* Point of divergence: a permanent landmark, the full height of the plot. */}
            {divergence && (() => {
              const x = xScale(divergence)
              if (x < -40 || x > innerWidth + 40) return null
              const diamondY = DIVERGENCE_BAND_HEIGHT / 2
              const anchorEnd = x > innerWidth * 0.6
              return (
                <g className="timeline-divergence" data-testid="timeline-divergence" aria-hidden="true" pointerEvents="none">
                  <line
                    x1={x}
                    x2={x}
                    y1={diamondY}
                    y2={axisY}
                    style={{ stroke: 'var(--accent-divergence)' }}
                    strokeWidth={1.5}
                    strokeDasharray="5 4"
                  />
                  <path
                    d={`M ${x} ${diamondY - 6} L ${x + 6} ${diamondY} L ${x} ${diamondY + 6} L ${x - 6} ${diamondY} Z`}
                    style={{ fill: 'var(--accent-divergence)', stroke: 'var(--surface-card)' }}
                    strokeWidth={1.5}
                  />
                  {/* Ink, not amber: amber text at 12px fails contrast on the card. */}
                  <text
                    x={anchorEnd ? x - 10 : x + 10}
                    y={diamondY + 4}
                    textAnchor={anchorEnd ? 'end' : 'start'}
                    fontSize={LABEL_FONT_SIZE}
                    fontWeight={600}
                    style={{ fill: 'var(--text-primary)' }}
                  >
                    Diverges {formatHistoricalTimestamp(divergence)}
                  </text>
                </g>
              )
            })()}

            {/* Where this history's branches split off (see the branchMarks prop).
                The marks are named in the legend below the canvas, which is
                also where they can be opened, so here they are decoration. */}
            {branchMarks && branchMarks.length > 0 && (() => {
              const diamondY = DIVERGENCE_BAND_HEIGHT / 2
              const taken: Array<[number, number]> = []
              return (
                <g className="timeline-branch-marks" data-testid="timeline-branch-marks" aria-hidden="true" pointerEvents="none">
                  {[...branchMarks]
                    .sort((a, b) => compareInstants(a.date, b.date))
                    .map((mark) => {
                      const x = xScale(mark.date)
                      if (x < -10 || x > innerWidth + 10) return null
                      const anchorEnd = x > innerWidth * 0.7
                      const textWidth = mark.label.length * LABEL_FONT_SIZE * 0.56
                      const left = anchorEnd ? x - 10 - textWidth : x + 10
                      const clear = !taken.some(([l, r]) => left < r + 8 && left + textWidth + 8 > l)
                      if (clear) taken.push([left, left + textWidth])
                      return (
                        <g key={mark.id} className="timeline-branch-mark">
                          <line
                            x1={x}
                            x2={x}
                            y1={diamondY + 6}
                            y2={eventY}
                            style={{ stroke: 'var(--accent-divergence)' }}
                            strokeOpacity={0.45}
                            strokeWidth={1}
                            strokeDasharray="1 3"
                          />
                          <path
                            d={`M ${x} ${diamondY - 5} L ${x + 5} ${diamondY} L ${x} ${diamondY + 5} L ${x - 5} ${diamondY} Z`}
                            style={{ fill: 'var(--surface-card)', stroke: 'var(--accent-divergence)' }}
                            strokeWidth={1.75}
                          />
                          {clear && (
                            <text
                              x={anchorEnd ? x - 10 : x + 10}
                              y={diamondY + 4}
                              textAnchor={anchorEnd ? 'end' : 'start'}
                              fontSize={LABEL_FONT_SIZE}
                              style={{ fill: 'var(--text-secondary)' }}
                            >
                              {mark.label}
                            </text>
                          )}
                        </g>
                      )
                    })}
                </g>
              )
            })()}

            {/* Event line (baseline where events appear) */}
            <line
              x1={0}
              y1={eventY}
              x2={innerWidth}
              y2={eventY}
              style={{ stroke: 'var(--border-subtle)' }}
              strokeWidth={1}
              strokeDasharray="4,4"
            />

            {/* The branch's baseline, ghosted beneath the active track: same time
                scale, no interaction. Its marks are hidden from assistive tech;
                the canvas label summarises the comparison instead. */}
            {ghost && layout.ghostY !== null && (
              <g className="timeline-ghost-lane" data-testid="timeline-ghost-lane" pointerEvents="none">
                <line
                  x1={0}
                  x2={innerWidth}
                  y1={layout.ghostY}
                  y2={layout.ghostY}
                  style={{ stroke: 'var(--accent-baseline)' }}
                  strokeOpacity={0.35}
                  strokeWidth={1}
                  strokeDasharray="2 4"
                />
                <text
                  x={4}
                  y={layout.ghostY - 10}
                  fontSize={LABEL_FONT_SIZE}
                  style={{ fill: 'var(--accent-baseline)', stroke: 'var(--surface-card)' }}
                  strokeWidth={3}
                  strokeLinejoin="round"
                  paintOrder="stroke"
                >
                  Original: {ghost.label}
                </text>
                <g aria-hidden="true" className="opacity-50 [.high-contrast_&]:opacity-90">
                  {/* Too many for a mark each, or not loaded: a band, as strong as the stretch is full. */}
                  {(() => {
                    const most = ghostBars.reduce((max, bar) => Math.max(max, bar.count), 0)
                    return ghostBars.map((bar) => (
                      <rect
                        key={bar.key}
                        className="timeline-ghost-period"
                        data-count={bar.count}
                        x={xScale(instantOfAxisTime(bar.start) ?? currentRange.start) + 0.5}
                        y={(layout.ghostY ?? 0) - 4}
                        width={Math.max(1, Number(bar.end - bar.start) / (viewMs / innerWidth) - 1)}
                        height={8}
                        style={{ fill: 'var(--accent-baseline)' }}
                        fillOpacity={0.3 + (0.7 * bar.count) / most}
                      />
                    ))
                  })()}
                  {visibleGhostEvents.map(ev => {
                    const dropped = ghostComparison?.dropped.has(ev.id) ?? false
                    return (
                      <circle
                        key={ev.id}
                        className="timeline-ghost-event"
                        data-ghost-event-id={ev.id}
                        data-dropped={dropped ? 'true' : undefined}
                        cx={xScale(toInstant(ev.timestamp))}
                        cy={layout.ghostY ?? 0}
                        r={4}
                        // Hollow: a baseline event the branch no longer has.
                        style={
                          dropped
                            ? { fill: 'var(--surface-card)', stroke: 'var(--accent-baseline)' }
                            : { fill: 'var(--accent-baseline)', stroke: 'none' }
                        }
                        strokeWidth={1.5}
                      />
                    )
                  })}
                </g>
              </g>
            )}

            {/* Stretches of time counted instead of drawn event by event, in the
                band the links hang in (timelineDensity.ts). Under the links: a
                traced ripple is drawn over them. */}
            {layout.linkBand && bars.length > 0 && (
              <TimelinePeriodBars
                bars={bars}
                hollow={!crowded}
                floor={layout.linkBand.top + layout.linkBand.height}
                height={layout.linkBand.height}
                tabStopKey={tabStopKey}
                onOpen={openBar}
                onHoverEnter={handleBarHoverEnter}
                onHoverLeave={handleHoverLeave}
              />
            )}

            {/* Causal links, in the band under the stems (timelineLinks.ts).
                Decorative to assistive tech: the inspector lists the causes
                and effects of the selection in words. */}
            {layout.linkBand && hasLinks && (
              <g className="timeline-links" data-testid="timeline-links" aria-hidden="true" pointerEvents="none">
                {linksInView.map(({ link, x1, x2 }) => {
                  const role = ripple.links.get(link.id)
                  const onRipple = role !== undefined
                  // At rest a link is coloured by its type, as in the causal
                  // graph; a trace recolours it by its role in the ripple.
                  const stroke = !isTracing
                    ? `var(--link-${link.type})`
                    : role === 'cause'
                      ? 'var(--text-primary)'
                      : onRipple
                        ? 'var(--accent-selected)'
                        : 'var(--text-muted)'
                  const opacity = !isTracing
                    ? restingLinkOpacity(reach.get(link.causeId) ?? 0, maxReach)
                    : role === 'cause'
                      ? 0.85
                      : typeof role === 'number'
                        ? RIPPLE_OPACITY[role - 1] ?? RIPPLE_OPACITY[RIPPLE_OPACITY.length - 1]
                        : 0.08
                  return (
                    <path
                      key={link.id}
                      className="timeline-link"
                      data-link-id={link.id}
                      data-ripple={role === undefined ? undefined : String(role)}
                      d={linkPath(x1, x2, layout.linkBand!.top, layout.linkBand!.height, innerWidth)}
                      fill="none"
                      style={{ stroke }}
                      strokeOpacity={opacity}
                      strokeWidth={linkStrokeWidth(link.weight)}
                      strokeDasharray={LINK_DASH[link.type]}
                      strokeLinecap="round"
                    />
                  )
                })}
              </g>
            )}

            {/* Arcs - using memoized TimelineArc component */}
            {visibleArcs.map(arc => {
              const x1 = xScale(toInstant(arc.start_time))
              const x2 = xScale(toInstant(arc.end_time))
              const y = yScale(arc.renderLevel)
              const w = Math.max(0, x2 - x1)
              return (
                <TimelineArc
                  key={arc.id}
                  arc={arc}
                  x={x1}
                  y={y}
                  width={w}
                  onClick={handleArcClickWithSelection}
                  onContextMenu={handleArcContextMenu}
                  onToggleExpand={handleArcToggle}
                  onResizeStart={handleArcResizeStart}
                  onResizeTouchStart={handleArcResizeTouchStart}
                  isFresh={fresh.arc[arc.id] !== undefined}
                  isTabStop={tabStopKey === arcMarkKey(arc.id)}
                  onHoverEnter={handleArcHoverEnter}
                  onHoverLeave={handleHoverLeave}
                />
              )
            })}

            {/* Label leaders: a hairline from each label above the first row
                down to its mark. One layer under every mark and label, so a
                label's halo knocks out any leader that passes behind it. */}
            <g className="timeline-label-leaders" aria-hidden="true" pointerEvents="none">
              {/* The selection's plate hangs from its mark by a leader in the accent,
                  beneath every label (they carry a card-coloured halo, so it passes
                  behind them legibly). */}
              {pinned && (
                <line
                  className="event-label-plate-leader"
                  data-pinned-leader-for={pinned.id}
                  x1={pinned.x}
                  x2={pinned.x}
                  y1={pinned.plan.offset < 0 ? eventY + pinned.plan.offset + pinned.plan.descent : eventY + markBaseRadius(pinned.id) + 4}
                  y2={pinned.plan.offset < 0 ? eventY - markBaseRadius(pinned.id) - 4 : Math.max(eventY + markBaseRadius(pinned.id) + 4, eventY + pinned.plan.offset - pinned.plan.ascent)}
                  stroke="var(--accent-selected)"
                  strokeWidth={1.75}
                />
              )}
              {visibleEvents.map(ev => {
                const placement = shownLabels.get(ev.id)
                const firstRow = TIMELINE_LABEL_CONFIG.rowOffsets[0] ?? -20
                if (!placement) return null
                const x = xOf(ev)
                const dimmed =
                  isTracing && ev.id !== selectedEventId && !ripple.causes.has(ev.id) && !ripple.effects.has(ev.id)
                // Beside its mark (a linked one's title clears the link): a dash from the mark's line to the text.
                if (placement.beside) {
                  const side = placement.anchor === 'start' ? 1 : -1
                  const dx = placement.dx ?? side * BESIDE_PX
                  return (
                    <line
                      key={ev.id}
                      className="event-label-leader"
                      data-leader-for={ev.id}
                      x1={x + side}
                      x2={x + dx - side}
                      y1={eventY + placement.offset - 4}
                      y2={eventY + placement.offset - 4}
                      stroke="var(--text-muted)"
                      strokeOpacity={dimmed ? 0.3 : 1}
                      strokeWidth={1}
                    />
                  )
                }
                // Below the track, past the first row: from the stem's end down to the label.
                const firstBelow = TIMELINE_BELOW_ROW_OFFSETS[0]
                if (placement.offset > firstBelow) {
                  return (
                    <line
                      key={ev.id}
                      className="event-label-leader"
                      data-leader-for={ev.id}
                      x1={x}
                      x2={x}
                      y1={eventY + EVENT_STEM_LENGTH}
                      y2={eventY + placement.offset - LABEL_FONT_SIZE + 1}
                      stroke="var(--text-muted)"
                      strokeOpacity={dimmed ? 0.3 : 0.45}
                      strokeWidth={1}
                    />
                  )
                }
                if (placement.offset >= firstRow) return null
                const base = markBaseRadius(ev.id)
                const radius =
                  base + ((highlightedEventIds?.has(ev.id) ?? false) ? 3 : selectedEventId === ev.id ? 2 : 0)
                return (
                  <line
                    key={ev.id}
                    className="event-label-leader"
                    data-leader-for={ev.id}
                    x1={x}
                    x2={x}
                    y1={eventY + placement.offset + 4}
                    y2={eventY - radius - 2}
                    stroke="var(--text-muted)"
                    strokeOpacity={dimmed ? 0.3 : 0.45}
                    strokeWidth={1}
                  />
                )
              })}
            </g>

            {/* Events - using memoized TimelineEvent component */}
            {visibleEvents.map(ev => {
              const x = xOf(ev)
              return (
                <TimelineEvent
                  key={ev.id}
                  event={ev}
                  x={x}
                  y={eventY}
                  isHighlighted={highlightedEventIds?.has(ev.id) ?? false}
                  isSelected={selectedEventId === ev.id}
                  isFresh={fresh.event[ev.id] !== undefined}
                  isTraced={isTracing && (ripple.causes.has(ev.id) || ripple.effects.has(ev.id))}
                  isDimmed={
                    isTracing &&
                    ev.id !== selectedEventId &&
                    !ripple.causes.has(ev.id) &&
                    !ripple.effects.has(ev.id)
                  }
                  isBranchOwn={branchOwnIds?.has(ev.id) ?? false}
                  reach={reach.get(ev.id) ?? 0}
                  baseRadius={markBaseRadius(ev.id)}
                  isTabStop={tabStopKey === eventMarkKey(ev.id)}
                  // No room for its title: null (the mark keeps its tooltip and
                  // name; the selection and highlights are named in the pinned layer).
                  label={shownLabels.get(ev.id) ?? null}
                  onClick={handleEventClick}
                  onContextMenu={handleEventContextMenu}
                  onDragStart={handleEventDragStart}
                  onTouchDragStart={handleEventTouchStart}
                  onHoverEnter={handleEventHoverEnter}
                  onHoverLeave={handleHoverLeave}
                />
              )
            })}

            {/* The selection's name pinned over the rest (see `pinned`).
                Decorative: the mark carries its own accessible name. */}
            {pinned && (
              <g className="timeline-pinned-labels" aria-hidden="true" pointerEvents="none">
                <g data-pinned-label-for={pinned.id}>
                  <rect
                    className="event-label-plate"
                    x={pinned.plan.left - PLATE_PAD}
                    y={eventY + pinned.plan.offset - pinned.plan.ascent}
                    width={pinned.plan.right - pinned.plan.left + 2 * PLATE_PAD}
                    height={pinned.plan.ascent + pinned.plan.descent}
                    rx={3}
                    style={{ fill: 'var(--surface-card)', stroke: 'var(--accent-selected)' }}
                    strokeWidth={1}
                  />
                  <text
                    className="event-label event-label-pinned"
                    x={pinned.plan.anchor === 'start' ? pinned.plan.left : pinned.plan.anchor === 'end' ? pinned.plan.right : pinned.x}
                    y={eventY + pinned.plan.offset - (pinned.plan.lift ?? 0)}
                    textAnchor={pinned.plan.anchor}
                    fontSize={pinned.plan.fontSize ?? LABEL_FONT_SIZE}
                    fontWeight={600}
                    style={{ fill: 'var(--accent-selected)' }}
                  >
                    {pinned.text}
                  </text>
                </g>
              </g>
            )}

            {/* Pressure indicators */}
            {showPressureIndicators && visiblePressures.length > 0 && (
              <PressureIndicators
                pressures={visiblePressures}
                arcs={visibleArcs}
                timeScale={timeScaleWrapper}
                yScale={yScaleWrapper}
                arcLevelMap={arcLevelMap}
                touch={pressureTouch}
                plotWidth={innerWidth}
                svgRef={svgRef as React.RefObject<SVGSVGElement>}
                onPressureClick={onPressureSelect}
                onPressureHover={onPressureHover}
                showTooltips={true}
              />
            )}

            {/* A new arc's span, while Shift+drag draws it */}
            {rangePreview && (
              <g className="timeline-range-preview" data-testid="timeline-range-preview" pointerEvents="none">
                <rect
                  x={rangePreview.x1}
                  y={0}
                  width={Math.max(0, rangePreview.x2 - rangePreview.x1)}
                  height={axisY}
                  style={{ fill: 'var(--accent-selected)', stroke: 'var(--accent-selected)' }}
                  fillOpacity={0.12}
                  strokeWidth={1}
                  strokeDasharray="4 3"
                />
              </g>
            )}

            {/* Drag preview ghost: where the mark would land on release */}
            {dragPreview && (
              <g
                className="timeline-drag-preview"
                data-testid="timeline-drag-preview"
                data-invalid={dragPreview.violation ? 'true' : undefined}
                pointerEvents="none"
              >
                {(() => {
                  const stroke = dragPreview.violation ? '#dc2626' : 'var(--accent-selected)'
                  if (dragPreview.kind === 'event') {
                    return (
                      <>
                        <line
                          x1={dragPreview.x}
                          x2={dragPreview.x}
                          y1={0}
                          y2={axisY}
                          style={{ stroke }}
                          strokeWidth={1}
                          strokeDasharray="3 3"
                        />
                        <circle
                          cx={dragPreview.x}
                          cy={eventY}
                          r={8}
                          fill="none"
                          style={{ stroke }}
                          strokeWidth={2}
                          strokeDasharray="3 2"
                        />
                      </>
                    )
                  }
                  const edgeX = dragPreview.edge === 'start' ? dragPreview.x1 : dragPreview.x2
                  return (
                    <>
                      <line
                        x1={edgeX}
                        x2={edgeX}
                        y1={0}
                        y2={axisY}
                        style={{ stroke }}
                        strokeWidth={1}
                        strokeDasharray="3 3"
                      />
                      <rect
                        x={dragPreview.x1}
                        y={dragPreview.y}
                        width={Math.max(0, dragPreview.x2 - dragPreview.x1)}
                        height={ARC_BAR_HEIGHT}
                        rx={3}
                        fill="none"
                        style={{ stroke }}
                        strokeWidth={2}
                        strokeDasharray="4 2"
                      />
                    </>
                  )
                })()}
              </g>
            )}
          </g>

          {/* Time axis */}
          <g transform={`translate(0,${axisY})`}>
            <line x1={0} y1={0} x2={innerWidth} y2={0} style={{ stroke: 'var(--text-muted)' }} strokeWidth={1} />
            {axisTickMarks.map(({ x, label, anchor, dx, bare }, i) => (
              <g key={i} transform={`translate(${x},0)`}>
                <line y1={0} y2={6} style={{ stroke: 'var(--text-muted)' }} strokeWidth={1} />
                {!bare && <text
                  x={dx}
                  y={20}
                  textAnchor={anchor}
                  fontSize={LABEL_FONT_SIZE}
                  className="font-mono-code axis-tick"
                  style={{ fill: 'var(--text-muted)' }}
                >
                  {label}
                </text>}
              </g>
            ))}
            {axisCaption && (
              <text
                x={axisCaptionX ?? 0}
                y={35}
                aria-label={axisCaptionFull}
                textAnchor="start"
                fontSize={LABEL_FONT_SIZE}
                className="axis-day-caption"
                style={{ fill: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}
              >
                {axisCaption}
              </text>
            )}
          </g>
        </g>
      </svg>

      {rangePreview && (
        <div
          data-testid="timeline-range-readout"
          className="pointer-events-none absolute z-20 w-max max-w-md -translate-x-1/2 rounded-md border border-line bg-card px-2 py-1 text-xs text-ink shadow-sm"
          style={{
            left: Math.min(Math.max(margin.left + (rangePreview.x1 + rangePreview.x2) / 2, 80), width - 80),
            top: margin.top,
          }}
        >
          <div className="font-mono-code whitespace-nowrap">
            New arc: {formatHistoricalTimestamp(rangePreview.start)} – {formatHistoricalEnd(rangePreview.end)}
          </div>
          <div className="mt-0.5 text-ink-muted">Release to name it · Esc to cancel</div>
        </div>
      )}

      {/* Hover/focus tooltip (Tier 1: React owns the DOM per ADR-001). An
          inverse surface in a fixed colour: the gray scale is inverted under
          html.dark, so bg-gray-900 would turn light there. */}
      {/* Drag preview readout: the date the mark would land on, and the
          guardrail it would hit, before the user lets go. */}
      {dragPreview && (() => {
        const anchorX = dragPreview.kind === 'event'
          ? dragPreview.x
          : dragPreview.edge === 'start' ? dragPreview.x1 : dragPreview.x2
        const anchorY = dragPreview.kind === 'event' ? eventY - 44 : dragPreview.y - 30
        const label = dragPreview.kind === 'event'
          ? formatHistoricalDateAt(dragPreview.timestamp, dragPreview.precision)
          : `${formatHistoricalTimestamp(dragPreview.bounds.start)} – ${formatHistoricalEnd(dragPreview.bounds.end)}`
        return (
          <div
            data-testid="timeline-drag-readout"
            className={`pointer-events-none absolute z-20 w-max max-w-md -translate-x-1/2 rounded-md border px-2 py-1 text-xs shadow-sm ${
              dragPreview.violation
                ? 'border-red-300 bg-red-50 text-red-900 dark:border-red-400/60 dark:bg-red-950 dark:text-red-100'
                : 'border-line bg-card text-ink'
            }`}
            style={{
              left: Math.min(Math.max(margin.left + anchorX, 80), width - 80),
              top: Math.max(0, margin.top + anchorY),
            }}
          >
            <div className="font-mono-code whitespace-nowrap">
              {dragPreview.kind === 'event' ? 'Move to ' : dragPreview.edge === 'start' ? 'Start → ' : 'End → '}
              {label}
            </div>
            {dragPreview.violation ? (
              <div className="mt-0.5 font-medium">{dragPreview.violation}</div>
            ) : (
              <div className="mt-0.5 text-ink-muted">Release to save · Esc to cancel</div>
            )}
          </div>
        )
      })()}

      {hovered && hoveredDrawn && !dragPreview && !rangePreview && (
        <div
          role="tooltip"
          // The same readout as the causal graph's: a card on the theme's
          // surfaces, not a fixed dark slab, so a hover looks the same in
          // every lens and in both themes.
          className="timeline-tooltip pointer-events-none absolute z-10 max-w-xs [overflow-wrap:anywhere] rounded-md border border-line bg-card px-3 py-2 text-xs text-ink shadow-lg"
          style={tooltipPlacement(
            hovered,
            margin,
            width,
            layout.linkBand ? EVENT_STEM_LENGTH + layout.linkBand.height : 0
          )}
        >
          {hovered.kind === 'event' ? (
            <>
              <div className="text-sm font-semibold">{hovered.event.description}</div>
              <div className="mt-0.5 text-ink-secondary">{hovered.event.actor} → {hovered.event.target}</div>
              <div className="font-mono-code text-ink-muted">{formatEventDate(hovered.event)}</div>
            </>
          ) : hovered.kind === 'period' ? (
            <>
              <div className="font-mono-code text-sm font-semibold">{barText(hovered.bar).period}</div>
              <div className="mt-0.5 text-ink-secondary">{barText(hovered.bar).count}</div>
              <div className="mt-0.5 text-ink-muted">Click to zoom in</div>
            </>
          ) : (
            <>
              <div className="text-sm font-semibold">{hovered.arc.name}</div>
              <div className="mt-0.5 font-mono-code text-ink-muted">
                {formatHistoricalTimestamp(hovered.arc.start_time)} – {formatHistoricalEnd(hovered.arc.end_time)}
              </div>
              <div className="tabular-nums">
                {formatDuration(toInstant(hovered.arc.start_time), toInstant(hovered.arc.end_time))}
                {' · '}
                {hovered.arc.eventCount} {hovered.arc.eventCount === 1 ? 'event' : 'events'}
              </div>
            </>
          )}
        </div>
      )}

      {/* No Fit to View chip inside the canvas: the toolbar's Fit to View (and
          F) always does it, and the chip, wherever it went, covered something:
          the arc lane at the top, an axis year at the bottom. */}

      {/* Event Arc Assignment Modal */}
      {eventAssignmentModal.isOpen && eventAssignmentModal.event && (
        <div data-overlay-open className="fixed z-50" style={{ left: eventAssignmentModal.position?.x ?? 0, top: eventAssignmentModal.position?.y ?? 0 }}>
          <EventArcAssignment
            event={eventAssignmentModal.event}
            availableArcs={arcs}
            onAssign={handleEventAssignment}
            onCancel={handleEventAssignmentCancel}
          />
        </div>
      )}
    </div>
  )
})

// Named export for tests, default export for general usage
export { Timeline }
export default Timeline