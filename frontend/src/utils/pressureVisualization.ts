import { InferredPressure, Arc, Event } from '@/types'
import {
  PressureWithContext,
  PressureIndicatorData,
  PressureTooltipData,
  DEFAULT_PRESSURE_COLORS
} from '@/types/pressure'
import { toAxisTime, toInstant } from '@althistory/calendar'

/**
 * Processes raw pressure data with context for visualization
 */
export function processPressuresWithContext(
  pressures: InferredPressure[],
  arcs: Arc[],
  events: Event[],
  // Retained for call-site arity (the real selection filter is still a backend
  // concern); deliberately no default so it is never "assigned" an unused value.
  _selectedPressures?: Set<string>,
  highlightedPressures: Set<string> = new Set()
): PressureWithContext[] {
  return pressures.map(pressure => {
    // The arcs it acts on, as the backend names them; from an older one, those
    // its period (`time_range`) falls in.
    const actsOn = pressure.affected_arc_ids && new Set(pressure.affected_arc_ids)
    const affectedArcs = actsOn
      ? arcs.filter(arc => actsOn.has(arc.id))
      : pressure.time_range
      ? arcs.filter(arc => {
          // Exact axis times: `new Date(text)` cannot read the expanded-year
          // ISO text the backend writes beyond +-275,760 years.
          const arcStart = toAxisTime(arc.start_time)
          const arcEnd = toAxisTime(arc.end_time)
          const rangeStart = toAxisTime(pressure.time_range!.start)
          const rangeEnd = toAxisTime(pressure.time_range!.end)
          if (arcStart === null || arcEnd === null || rangeStart === null || rangeEnd === null) return false
          return arcStart <= rangeEnd && arcEnd >= rangeStart
        })
      : []

    // The events the inference rests on, by their ids. The backend reports
    // them (`evidence_event_ids`); before that, every event inside every arc
    // counted as evidence for every pressure.
    const evidenceIds = new Set(pressure.evidence_event_ids ?? [])
    const evidenceEvents =
      evidenceIds.size > 0 ? events.filter(event => evidenceIds.has(event.id)) : []

    // Calculate influence strength based on confidence and evidence count
    const influenceStrength = Math.min(
      pressure.confidence_score * (1 + Math.log(evidenceEvents.length + 1) / 10),
      1.0
    )

    // Determine render properties
    const renderColor = DEFAULT_PRESSURE_COLORS[pressure.pressure_type]
    const renderOpacity = calculatePressureOpacity(pressure.confidence_score)

    return {
      ...pressure,
      affectedArcs,
      evidenceEvents,
      influenceStrength,
      isVisible: pressure.confidence_score >= 0.1, // Hide very low confidence pressures
      isHighlighted: highlightedPressures.has(pressure.id),
      renderColor,
      renderOpacity
    }
  })
}

/** What a pressure is, in words: kept or only suggested, and whether it is tentative (Req 4.4). */
export function pressureStatus(pressure: InferredPressure): string {
  if (!isKept(pressure)) return 'Suggested, tentative'
  return pressure.tentative ? 'Kept, tentative' : 'Kept'
}

/** Whether a pressure is a record of the graph; one that is only suggested is tentative. */
export function isKept(pressure: Pick<InferredPressure, 'status'>): boolean {
  return pressure.status === 'kept'
}

/** Whether two pressures are of one kind and rest on the same events: a kept one can hold a suggestion's id and be another. */
export function saysTheSame(
  a: Pick<InferredPressure, 'pressure_type' | 'evidence_event_ids'>,
  b: Pick<InferredPressure, 'pressure_type' | 'evidence_event_ids'>
): boolean {
  const [ofA, ofB] = [new Set(a.evidence_event_ids ?? []), new Set(b.evidence_event_ids ?? [])]
  return a.pressure_type === b.pressure_type && ofA.size === ofB.size && [...ofA].every((id) => ofB.has(id))
}

/**
 * Calculates opacity based on confidence score
 */
export function calculatePressureOpacity(confidenceScore: number): number {
  // Map confidence score (0-1) to opacity range (0.2-0.8)
  const minOpacity = 0.2
  const maxOpacity = 0.8
  return minOpacity + (confidenceScore * (maxOpacity - minOpacity))
}

/**
 * The pressures with each arc they act on as the timeline shows it: an arc
 * folded away in a collapsed one is stood for by the nearest arc around it
 * that is drawn, so its pressure still has a mark. An arc drawn itself stays.
 */
export function pressuresOnDrawnArcs(
  pressures: PressureWithContext[],
  arcs: Arc[],
  drawn: ReadonlyMap<string, unknown>
): PressureWithContext[] {
  if (pressures.every(pressure => pressure.affectedArcs.every(arc => drawn.has(arc.id)))) return pressures
  const byId = new Map(arcs.map(arc => [arc.id, arc]))
  const standIn = (arc: Arc): Arc | undefined => {
    const seen = new Set<string>()
    let at: Arc | undefined = arc
    while (at && !drawn.has(at.id)) {
      if (seen.has(at.id)) return undefined
      seen.add(at.id)
      at = at.parent_arc_id ? byId.get(at.parent_arc_id) : undefined
    }
    return at
  }
  return pressures.map(pressure => ({
    ...pressure,
    affectedArcs: [...new Set(pressure.affectedArcs.map(standIn))].filter(arc => arc !== undefined),
  }))
}

/**
 * Generates pressure indicator render data for D3 visualization
 */
export function generatePressureIndicators(
  pressuresWithContext: PressureWithContext[],
  _arcs: Arc[],
  timeScale: (date: Date) => number,
  yScale: (level: number) => number,
  arcLevelMap: Map<string, number>
): PressureIndicatorData[] {
  const indicators: PressureIndicatorData[] = []

  pressuresWithContext.forEach(pressure => {
    if (!pressure.isVisible) return

    pressure.affectedArcs.forEach(arc => {
      // An arc that is not in the rendered hierarchy (a collapsed child) has
      // no level, and defaulting it to 0 drew its indicator in the root's row
      // -- on top of the root's own indicator.
      const arcLevel = arcLevelMap.get(arc.id)
      if (arcLevel === undefined) return
      const startX = timeScale(toInstant(arc.start_time))
      const endX = timeScale(toInstant(arc.end_time))
      const y = yScale(arcLevel)
      
      // Create indicator positioned on top of the arc
      const indicator: PressureIndicatorData = {
        id: `${pressure.id}-${arc.id}`,
        pressure,
        arc,
        x: startX,
        y: y - 25, // Position above the arc
        width: Math.max(endX - startX, 0),
        height: 4,
        color: pressure.renderColor,
        opacity: pressure.renderOpacity,
        strokeColor: pressure.isHighlighted ? '#ffffff' : 'none',
        strokeWidth: pressure.isHighlighted ? 2 : 0
      }

      indicators.push(indicator)
    })
  })

  return indicators
}

/**
 * Formats pressure tooltip data
 */
export function formatPressureTooltip(
  pressure: PressureWithContext,
  position: { x: number; y: number }
): PressureTooltipData {
  const confidenceLevel = getConfidenceLevel(pressure.confidence_score)
  const formattedConfidence = `${Math.round(pressure.confidence_score * 100)}%`

  return {
    pressure,
    position,
    evidenceCount: pressure.evidenceEvents.length,
    confidenceLevel,
    formattedConfidence
  }
}

/**
 * Categorizes confidence score into levels
 */
export function getConfidenceLevel(confidenceScore: number): 'low' | 'medium' | 'high' {
  if (confidenceScore < 0.3) return 'low'
  if (confidenceScore < 0.7) return 'medium'
  return 'high'
}

/**
 * Formats pressure type for display
 */
export function formatPressureType(pressureType: string): string {
  return pressureType.charAt(0).toUpperCase() + pressureType.slice(1)
}

/**
 * SVG path data (24×24 viewBox, drawn with stroke="currentColor", round caps)
 * for each pressure type, in the app's outline icon set. Shared by React
 * consumers and by string-built tooltips, which can wrap a path in an <svg>.
 */
export const PRESSURE_TYPE_ICON_PATHS = {
  economic:
    'M12 6v12m-3-2.818l.879.659c1.171.879 3.07.879 4.242 0 1.172-.879 1.172-2.303 0-3.182C13.536 12.219 12.768 12 12 12c-.725 0-1.45-.22-2.003-.659-1.106-.879-1.106-2.303 0-3.182s2.9-.879 4.006 0l.415.33M21 12a9 9 0 11-18 0 9 9 0 0118 0z',
  social:
    'M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z',
  environmental:
    'M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9',
  political: 'M3 21h18M4 18h16M6 18v-7m4 7v-7m4 7v-7m4 7v-7M12 3l9 5H3l9-5z',
} as const

/** Path for a pressure type not in the set: a circled question mark. */
export const UNKNOWN_PRESSURE_ICON_PATH =
  'M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z'

/**
 * SVG path data for a pressure type's icon; see PRESSURE_TYPE_ICON_PATHS.
 */
export function getPressureTypeIconPath(pressureType: string): string {
  return Object.prototype.hasOwnProperty.call(PRESSURE_TYPE_ICON_PATHS, pressureType)
    ? PRESSURE_TYPE_ICON_PATHS[pressureType as keyof typeof PRESSURE_TYPE_ICON_PATHS]
    : UNKNOWN_PRESSURE_ICON_PATH
}

/** The least a pressure's bar is drawn, however short its arc. */
const MIN_BAR_WIDTH = 3

/**
 * Lays the pressures of each arc out inside the arc's bar, so that all of them
 * can be seen and clicked: one under another from the bar's lower edge up, the
 * bars made thinner when there are too many. `markX` steps the type marks,
 * which are taller than the bars, sideways so none covers another. `inset` is
 * what each end of the bar leaves free, where the arc's resize handles are.
 */
export function calculatePressurePositions(
  indicators: PressureIndicatorData[],
  { laneHeight = 16, inset = () => 0, targetWidth, plotWidth = Infinity }: {
    laneHeight?: number
    inset?: (arcWidth: number) => number
    targetWidth?: number
    /** Where the plot ends (it starts at 0): what lies outside it cannot be tapped. */
    plotWidth?: number
  } = {}
): Array<PressureIndicatorData & { markX: number; target?: { x: number; width: number }; whole?: { x: number; width: number } }> {
  const onArc = new Map<string, PressureIndicatorData[]>()
  for (const indicator of indicators) onArc.set(indicator.arc.id, [...(onArc.get(indicator.arc.id) ?? []), indicator])
  return [...onArc.values()].flatMap((stack) =>
    stack.map((indicator, index) => {
      const height = Math.min(indicator.height, laneHeight / stack.length)
      const pitch = stack.length > 1 ? Math.min(height + 1, (laneHeight - height) / (stack.length - 1)) : 0
      // Where the handles would leave it nothing, a pressure still shows: a sliver between them.
      const free = Math.max(0, Math.min(inset(indicator.width), (indicator.width - MIN_BAR_WIDTH) / 2))
      const width = Math.max(MIN_BAR_WIDTH, indicator.width - 2 * free)
      const x = indicator.x + (indicator.width - width) / 2
      const placed = { ...indicator, x, width, height, y: indicator.y + indicator.height - height - index * pitch }
      if (targetWidth === undefined) return { ...placed, markX: x + width - 5 - index * 10 }
      // For a finger: what is on screen of the width between the arc's handles,
      // shared out among its pressures, each with its bar and its mark in its
      // own share. A narrow arc's pressures keep their bars and overhang it.
      const [from, to] = [Math.max(x, 0), Math.min(x + width, plotWidth)]
      const [seenX, seenWidth] = to > from ? [from, to - from] : [x, width]
      const all = Math.max(seenWidth, targetWidth)
      const middle = seenX + (seenWidth - all) / 2
      const left = to > from ? Math.max(0, Math.min(middle, plotWidth - all)) : middle
      const share = all / stack.length
      const target = { x: left + (stack.length - 1 - index) * share, width: share }
      // A bar in its share alone would read as a period: `whole` is the arc's width it stands for.
      const shares = stack.length > 1 && seenWidth >= targetWidth
      return {
        ...placed,
        ...(shares ? target : { x: seenX, width: seenWidth }),
        ...(shares ? { whole: { x: seenX, width: seenWidth } } : {}),
        markX: target.x + share / 2,
        target,
      }
    })
  )
}

/**
 * Filters pressures by confidence threshold
 */
export function filterPressuresByConfidence(
  pressures: PressureWithContext[],
  threshold: number
): PressureWithContext[] {
  return pressures.filter(pressure => pressure.confidence_score >= threshold)
}

/**
 * Groups pressures by type
 */
export function groupPressuresByType(
  pressures: PressureWithContext[]
): Record<string, PressureWithContext[]> {
  return pressures.reduce((groups, pressure) => {
    const type = pressure.pressure_type
    if (!groups[type]) {
      groups[type] = []
    }
    groups[type].push(pressure)
    return groups
  }, {} as Record<string, PressureWithContext[]>)
}
