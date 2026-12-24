/**
 * Vertical layout of the timeline canvas, top to bottom.
 *
 * The canvas used to pin the event track to the bottom of whatever height the
 * parent passed, with the arcs stacked from the top, so any height beyond the
 * content became an empty band between the two. Everything is now stacked
 * from the top instead, and the canvas is as tall as what it holds:
 *
 *   [divergence band]   only when a point of divergence is drawn
 *   arc rows            one per render level, each a 12px label over a 16px bar
 *   event label rows    up to three rows of 12px labels (eventLabelLayout.ts)
 *   event track         the marks, with their stems
 *   [link band]         only when the graph has causal links: each link is an
 *                       arc that leaves the cause's stem and lands on the
 *                       effect's, so causality reads along the time axis
 *   [baseline lane]     only when a branch's baseline is ghosted beneath it
 *   time axis           ticks and 12px tick labels in the bottom margin
 *
 * All values are inner-SVG px (from the top of the plot, inside the margin).
 */
import type { Arc } from '@/types'
import { TIMELINE_LABEL_CONFIG } from './eventLabelLayout'
import { calculateArcHierarchy, processArcsWithUIState } from './arcHierarchyUtils'

export interface TimelineMargin {
  top: number
  right: number
  bottom: number
  left: number
}

export const DEFAULT_TIMELINE_MARGIN: TimelineMargin = { top: 16, right: 16, bottom: 40, left: 56 }

/** The actor timeline's default margin: the right holds half of the last tick's label (Wed 05). */
export const DEFAULT_ACTOR_MARGIN: TimelineMargin = { top: 20, right: 26, bottom: 60, left: 80 }

/** The most ticks the main timeline's axis draws: 12px monospace labels need about 96px each. */
export function mainAxisMaxTicks(innerWidth: number): number {
  return Math.min(10, Math.floor(innerWidth / 96))
}

/** The most ticks the actor timeline's axis asks for over a plot of `plotWidth` px (at least 2). */
export function actorAxisMaxTicks(plotWidth: number): number {
  return Math.max(2, Math.floor(Math.abs(plotWidth) / 96))
}

/** Height of an arc bar. */
export const ARC_BAR_HEIGHT = 16

/**
 * Where the primary pointer is a finger the resize handles are this wide (px),
 * with at least half of each outside the bar (see `arcHandles`).
 */
const COARSE_HANDLE_PX = 22
export const COARSE_POINTER =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches

/**
 * An arc's two resize handles: how wide each is, and how much of it lies
 * inside the bar. Two handles must never sit on top of each other: each takes
 * at most a third of the bar, so the middle of the bar stays clickable. When
 * the bar is narrower than the minimum usable handle the handles overhang its
 * ends rather than piling up over it (each edge keeps a real hit area). Where
 * the pointer is a finger each handle is wider, at least half of it outside the
 * bar, so the edge can be caught without covering the bar.
 */
export function arcHandles(width: number): { width: number; inside: number } {
  const handle = COARSE_POINTER ? COARSE_HANDLE_PX : Math.max(3, Math.min(8, width / 3))
  return { width: handle, inside: Math.min(COARSE_POINTER ? COARSE_HANDLE_PX / 2 : handle, width / 3) }
}
/** Pitch of the arc rows: a 12px label above a 16px bar, with clear space between rows. */
export const ARC_LEVEL_HEIGHT = 34
/** Space above the first arc bar, which holds that row's label. */
export const ARC_TOP = 16
/** The band above the arcs that carries the divergence diamond and its label. */
export const DIVERGENCE_BAND_HEIGHT = 24
/** Clear space between the lowest arc bar and the top of the event labels. */
const ARC_TO_LABELS_GAP = 10
/**
 * How deep a pressure's target is for a finger. The arc keeps the upper half of
 * its bar, so the target starts at the bar's middle, and the rows stand that
 * much further apart (it ends above the next row's label).
 */
export const PRESSURE_TOUCH_PX = 44
const PRESSURE_TOUCH_BELOW_BAR = PRESSURE_TOUCH_PX - ARC_BAR_HEIGHT / 2
/** From the event mark's centre up to the top of its highest label row. */
const EVENT_LABEL_CLEARANCE = -Math.min(...TIMELINE_LABEL_CONFIG.rowOffsets) + TIMELINE_LABEL_CONFIG.fontSize
/** Length of the stem drawn below each event mark. */
export const EVENT_STEM_LENGTH = 20
/** From the event mark's centre to the axis when no baseline lane is drawn. */
const EVENT_TO_AXIS = 30
/** From the event mark's centre to the ghosted baseline lane. */
export const GHOST_LANE_OFFSET = 46
/** From the baseline lane to the axis. */
const GHOST_TO_AXIS = 22
/**
 * Depth of the causal-link band under the stems. Deep enough that a link
 * across the whole axis still curves clear of its neighbours, shallow enough
 * that the track, its labels and the axis stay in one glance.
 */
export const LINK_BAND_HEIGHT = 120
/** From the bottom of the link band to the baseline lane or the axis. */
const LINK_BAND_TO_NEXT = 14
/** Room for a short track with no arcs and no labels: the canvas never collapses below this. */
const MIN_INNER_HEIGHT = 96

export interface TimelineLayoutInput {
  /** The deepest arc render level drawn, or -1 when there are no arcs. */
  maxArcLevel: number
  /** Whether a ghosted baseline lane is drawn beneath the event track. */
  hasGhostLane?: boolean
  /** Whether a point of divergence is drawn (it takes a band above the arcs). */
  hasDivergence?: boolean
  /** Whether causal links are drawn (they take a band under the stems). */
  hasLinks?: boolean
  /** Whether the arcs carry pressures a finger must reach (they take room under each arc row). */
  pressureTouch?: boolean
  margin?: TimelineMargin
}

export interface TimelineLayout {
  /** y of the top of the level-0 arc bar. */
  arcTop: number
  /** From one arc row to the next. */
  arcPitch: number
  /** y of the event marks' centres. */
  eventY: number
  /** y of the ghosted baseline lane, or null when there is none. */
  ghostY: number | null
  /** Top and depth of the causal-link band, or null when there is none. */
  linkBand: { top: number; height: number } | null
  /**
   * The highest a plate may reach (its top, in plot y): the clip rect's top at
   * the SVG's top margin (with no arcs and no band there is nothing above the
   * labels, and the plate may rise into the margin), or 0 under a divergence
   * band (whose diamonds and labels are obstacles), or, where arcs are drawn,
   * the foot of the lowest arc bar. A plate whose top is above it would be cut
   * off or cover a landmark.
   */
  plateTopLimit: number
  /** y of the time axis. */
  axisY: number
  /** The plot height the content needs (axisY; the tick labels sit in the bottom margin). */
  innerHeight: number
  /** The full SVG height the content needs, margins included. */
  height: number
}

/** y of the top of the bar for an arc render level. */
export function arcRowY(level: number, arcTop: number, pitch: number = ARC_LEVEL_HEIGHT): number {
  return arcTop + level * pitch
}

export function computeTimelineLayout({
  maxArcLevel,
  hasGhostLane = false,
  hasDivergence = false,
  hasLinks = false,
  pressureTouch = false,
  margin = DEFAULT_TIMELINE_MARGIN,
}: TimelineLayoutInput): TimelineLayout {
  const arcTop = (hasDivergence ? DIVERGENCE_BAND_HEIGHT : 0) + ARC_TOP
  const arcPitch = pressureTouch ? ARC_BAR_HEIGHT + PRESSURE_TOUCH_BELOW_BAR + 14 : ARC_LEVEL_HEIGHT
  const underArcs = pressureTouch ? PRESSURE_TOUCH_BELOW_BAR : ARC_TO_LABELS_GAP
  const arcsBottom =
    maxArcLevel >= 0 ? arcRowY(maxArcLevel, arcTop, arcPitch) + ARC_BAR_HEIGHT + underArcs : arcTop - ARC_TOP
  const eventY = arcsBottom + EVENT_LABEL_CLEARANCE
  const linkBand = hasLinks ? { top: eventY + EVENT_STEM_LENGTH, height: LINK_BAND_HEIGHT } : null
  // What sits under the track: the link band when there is one, else the stems.
  const underTrack = linkBand ? linkBand.top + linkBand.height + LINK_BAND_TO_NEXT : null
  // The lane's 12px label sits above it, so it starts a label's height down.
  const ghostY = hasGhostLane ? (underTrack !== null ? underTrack + 10 : eventY + GHOST_LANE_OFFSET) : null
  const axisY = Math.max(
    MIN_INNER_HEIGHT,
    ghostY !== null ? ghostY + GHOST_TO_AXIS : underTrack ?? eventY + EVENT_TO_AXIS
  )
  return {
    arcTop,
    arcPitch,
    eventY,
    ghostY,
    linkBand,
    plateTopLimit: maxArcLevel >= 0 ? Math.max(0, arcsBottom - underArcs) : hasDivergence ? 0 : -margin.top + 2,
    axisY,
    innerHeight: axisY,
    height: margin.top + axisY + margin.bottom,
  }
}

/**
 * The SVG height the timeline needs for `arcs` as first drawn (every arc
 * collapsed, so only the top-level arcs and their overlap rows count).
 *
 * The parent can pass this as `height`, or omit `height` altogether: Timeline
 * always grows to fit what it draws (expanding an arc adds rows), so this is
 * the height to reserve, not a cap.
 */
export function timelineContentHeight(
  arcs: Arc[],
  options: { ghost?: boolean; divergence?: boolean; links?: boolean; margin?: TimelineMargin } = {}
): number {
  const { maxLevel } =
    arcs.length > 0
      ? calculateArcHierarchy(processArcsWithUIState(arcs, [], new Set(), new Set()))
      : { maxLevel: -1 }
  return computeTimelineLayout({
    maxArcLevel: arcs.length > 0 ? maxLevel : -1,
    hasGhostLane: options.ghost ?? false,
    hasDivergence: options.divergence ?? false,
    hasLinks: options.links ?? false,
    margin: options.margin,
  }).height
}

/** An arc bar narrower than this is an obstacle for a plate (a plate over a sliver arc would read as its label). */
export const NARROW_ARC_PX = 120
/**
 * The row of a plate alone, above the top label row and under the arcs. Its
 * plate (9px above the baseline, 3 below) fills the band the layout keeps there:
 * its top is the lowest arc bar's foot, its bottom clears the top label row's
 * text. Offered only where the whole plate lies in the SVG, clear of the
 * divergence band's diamond and labels (`plateTopLimit`, and obstacles).
 */
export const PLATE_ONLY_ROWS = [-(EVENT_LABEL_CLEARANCE + ARC_TO_LABELS_GAP) + 9] as const
/** Below this viewport width the inspector's sheet is docked over the bottom of the page. */
export const DOCKED_SHEET_BELOW_PX = 1024
