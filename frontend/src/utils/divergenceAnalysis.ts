import { Arc, Event, CausalRelationship, GraphCalendar } from '@/types'
import { differencesOf, fieldValue, type MergeRecord } from '@/components/branch/mergeFields'
import { formatEventDate } from '@/utils/historicalTime'
import { getActiveCalendar } from '@/stores/worldCalendarStore'
import { type WorldCalendarSet, compareInstants, sameCalendarSet, toInstant } from '@althistory/calendar'
import { alignDates, isSameDate } from '@/utils/sameDates'

/**
 * The world calendars of the two graphs compared. Each is the graph's own
 * (`null` for none); left out, the open graph's, which is right only when one
 * of the two is the open graph and the other shares its calendar (a branch).
 */
export interface ComparisonCalendars {
  readonly baseline?: GraphCalendar | null
  readonly counterfactual?: GraphCalendar | null
  /**
   * The sets as the graphs store them, for telling whether a date differs, when
   * those above are what the viewer picked to see dates in.
   */
  readonly stored?: { readonly baseline: WorldCalendarSet | null; readonly counterfactual: WorldCalendarSet | null }
}

/** The calendars each side's dates are in, to compare them by. */
function datedIn(calendars: ComparisonCalendars = {}): { a: WorldCalendarSet | null; b: WorldCalendarSet | null } {
  return {
    a: calendars.stored ? calendars.stored.baseline : comparisonCalendar('baseline', calendars),
    b: calendars.stored ? calendars.stored.counterfactual : comparisonCalendar('counterfactual', calendars),
  }
}

/**
 * Where to put the counterfactual's events beside the baseline's, by id, when
 * one graph's new calendar kept its dates as written: its moments are then
 * other dates in the other graph, so each goes where the baseline's calendar
 * writes the date it has. Null when both graphs' moments go together as they are.
 */
export function counterfactualPlaces(
  baselineEvents: readonly Event[],
  counterfactualEvents: readonly Event[],
  calendars?: ComparisonCalendars
): ReadonlyMap<string, string> | null {
  const { a, b } = datedIn(calendars)
  const placed = alignDates(counterfactualEvents, b, baselineEvents, a)
  return placed === counterfactualEvents ? null : new Map(placed.map(({ id, timestamp }) => [id, timestamp]))
}

/** Where a date is among those of both graphs. */
const placeOf = ({ place, timestamp }: { place?: string; timestamp: string }): Date => toInstant(place ?? timestamp)

/**
 * The calendar a date in a comparison is shown in. A date from one side (an
 * event only the branch has, or only the baseline) reads in that graph's
 * calendar. A date both share -- the axis, a shared or modified event --
 * reads in their common calendar, or in stored (Gregorian) years when they
 * have different ones: one world's years must never label the other's dates.
 */
export function comparisonCalendar(
  side: 'baseline' | 'counterfactual' | 'both',
  calendars: ComparisonCalendars = {}
): GraphCalendar | null {
  const baseline = calendars.baseline === undefined ? getActiveCalendar() : calendars.baseline
  const counterfactual = calendars.counterfactual === undefined ? getActiveCalendar() : calendars.counterfactual
  if (side === 'baseline') return baseline
  if (side === 'counterfactual') return counterfactual
  return sameCalendarSet(baseline, counterfactual) ? baseline : null
}

/**
 * The calendar an item's date, or a point of divergence's, is shown in. Where
 * the two graphs are lined up by their dates (it has a `place`), its moment is
 * one of the counterfactual, whose calendar writes the date both mean.
 */
export function calendarOfItem(
  { status, place }: { status: EventComparisonItem['status'] | DivergenceType; place?: string },
  calendars: ComparisonCalendars = {}
): GraphCalendar | null {
  return comparisonCalendar(place === undefined ? comparisonSide(status) : 'counterfactual', calendars)
}

/** Which side an item's date belongs to. */
export function comparisonSide(
  status: EventComparisonItem['status'] | DivergenceType
): 'baseline' | 'counterfactual' | 'both' {
  if (status === 'divergent_added' || status === 'event_added') return 'counterfactual'
  if (status === 'baseline_only' || status === 'event_removed') return 'baseline'
  return 'both'
}

export type DivergenceType = 'event_added' | 'event_modified' | 'event_removed' | 'relationship_changed'

export interface PointOfDivergence {
  readonly timestamp: string
  /** Where it is on the baseline's timeline, when that is not its timestamp (see {@link counterfactualPlaces}). */
  readonly place?: string
  readonly event: Event | null
  readonly type: DivergenceType
  readonly description: string
}

/**
 * The date a point of divergence is shown with: at the precision its event was
 * given at ("1871", "Mar 1871"; in a world, its year or month in the calendar
 * it was given in), and to the day only when the day is known. Without an
 * event, the day of its timestamp.
 */
export function formatDivergenceDate(
  pod: Pick<PointOfDivergence, 'timestamp' | 'event'>,
  calendar?: GraphCalendar | null
): string {
  return formatEventDate({ timestamp: pod.timestamp, metadata: pod.event?.metadata }, undefined, calendar)
}

export interface FieldChange {
  readonly field: string
  readonly baselineValue: unknown
  readonly counterfactualValue: unknown
}

export interface EventComparisonItem {
  readonly id: string
  readonly baselineEvent?: Event
  readonly counterfactualEvent?: Event
  readonly status: 'shared' | 'divergent_added' | 'baseline_only' | 'modified'
  readonly timestamp: string
  /** Where it is on the baseline's timeline, when that is not its timestamp (see {@link counterfactualPlaces}). */
  readonly place?: string
  readonly diffSummary?: string
  readonly changes?: FieldChange[]
}

export interface DivergenceMetrics {
  readonly totalBaselineEvents: number
  readonly totalCounterfactualEvents: number
  readonly sharedEventsCount: number
  readonly divergentEventsCount: number
  readonly baselineOnlyEventsCount: number
  readonly modifiedEventsCount: number
  readonly divergenceRate: number // 0 to 100 percentage
  readonly hasDivergence: boolean
  readonly pointOfDivergence: PointOfDivergence | null
  readonly preDivergenceCount: number
  readonly postDivergenceBaselineCount: number
  readonly postDivergenceCounterfactualCount: number
}

export interface RelationshipComparisonItem {
  readonly id: string
  readonly baselineRel?: CausalRelationship
  readonly counterfactualRel?: CausalRelationship
  readonly status: 'shared' | 'added' | 'removed' | 'weight_changed' | 'modified'
  readonly changes?: FieldChange[]
  readonly causeEventId: string
  readonly effectEventId: string
}

export interface ArcComparisonItem {
  readonly id: string
  readonly baselineArc?: Arc
  readonly counterfactualArc?: Arc
  readonly status: 'shared' | 'added' | 'removed' | 'modified'
  readonly changes?: FieldChange[]
}

const DATES: ReadonlySet<string> = new Set(['timestamp', 'start_time', 'end_time'])

/**
 * Every field two copies of a record differ on, in the order they are shown.
 * A date that each graph's calendar writes the same is no difference.
 */
export function changesBetween(base: object, cf: object, calendars?: ComparisonCalendars): FieldChange[] {
  const [a, b] = [base as MergeRecord, cf as MergeRecord]
  const differ = ({ id }: { id: string }): boolean =>
    !DATES.has(id) || !isSameDate(id as 'timestamp' | 'start_time' | 'end_time', base as Event | Arc, cf as Event | Arc, datedIn(calendars))
  return differencesOf(a, b).filter(differ).map(({ id }) => ({
    field: id,
    baselineValue: fieldValue(a, id),
    counterfactualValue: fieldValue(b, id),
  }))
}

/** What an event says happened. The rest (its arc, its confidence, any notes) is detail. */
const HAPPENING: ReadonlySet<string> = new Set(['description', 'actor', 'target', 'timestamp'])

function getEventChanges(base: Event, cf: Event, calendars?: ComparisonCalendars): FieldChange[] {
  // Most events are the same in both, so the fields are read apart only when something differs.
  const same =
    base.description === cf.description &&
    base.actor === cf.actor &&
    base.target === cf.target &&
    compareInstants(toInstant(base.timestamp), toInstant(cf.timestamp)) === 0 &&
    JSON.stringify(base.metadata ?? {}) === JSON.stringify(cf.metadata ?? {})
  return same ? [] : changesBetween(base, cf, calendars)
}

/** Whether an event is there in both, telling of the same thing at the same time, whatever its details. */
const happensInBoth = (item: EventComparisonItem): boolean =>
  item.status === 'shared' ||
  (item.status === 'modified' && item.changes !== undefined && !item.changes.some(({ field }) => HAPPENING.has(field)))

/**
 * Find the Point of Divergence (PoD): the earliest point in time where the
 * counterfactual timeline deviates from the baseline timeline. An event that
 * differs only in its details (its arc, its confidence) does not split them.
 */
export function findPointOfDivergence(
  items: readonly EventComparisonItem[],
  calendars?: ComparisonCalendars
): PointOfDivergence | null {
  const divergentItems = items.filter(item => !happensInBoth(item))

  if (divergentItems.length === 0) {
    return null
  }

  // Sort divergent items chronologically to pinpoint the earliest deviation
  const sorted = [...divergentItems].sort((a, b) => compareInstants(placeOf(a), placeOf(b)))

  const earliest = sorted[0]
  if (!earliest) {
    return null
  }
  const timestamp = earliest.timestamp
  const placed = earliest.place === undefined ? {} : { place: earliest.place }

  if (earliest.status === 'divergent_added') {
    const event = earliest.counterfactualEvent ?? null
    return {
      timestamp,
      ...placed,
      event,
      type: 'event_added',
      description: event
        ? `First new counterfactual event: "${event.description}" (${formatDivergenceDate({ timestamp, event }, comparisonCalendar('counterfactual', calendars))})`
        : `New event introduced at ${formatDivergenceDate({ timestamp, event }, comparisonCalendar('counterfactual', calendars))}`,
    }
  }

  if (earliest.status === 'modified') {
    const event = earliest.counterfactualEvent ?? earliest.baselineEvent ?? null
    const changesDesc = earliest.changes?.map(c => c.field).filter(field => HAPPENING.has(field)).join(', ') ?? 'attributes'
    return {
      timestamp,
      ...placed,
      event,
      type: 'event_modified',
      description: `Altered event (${changesDesc}): "${event?.description ?? earliest.id}"`,
    }
  }

  // Baseline only (event was deleted / prevented in counterfactual)
  const event = earliest.baselineEvent ?? null
  return {
    timestamp,
    event,
    type: 'event_removed',
    description: event
      ? `Prevented/omitted event: "${event.description}" (${formatDivergenceDate({ timestamp, event }, comparisonCalendar('baseline', calendars))})`
      : `Event prevented at ${formatDivergenceDate({ timestamp, event }, comparisonCalendar('baseline', calendars))}`,
  }
}

/**
 * Compare baseline and counterfactual event sets to produce a unified diff,
 * divergence metrics, and identify the Point of Divergence.
 */
export function analyzeEventDivergence(
  baselineEvents: readonly Event[],
  counterfactualEvents: readonly Event[],
  /** Each graph's world calendar: a date it writes the same is no change, and the descriptions write dates in it. */
  calendars?: ComparisonCalendars
): { items: EventComparisonItem[]; metrics: DivergenceMetrics } {
  const baselineMap = new Map<string, Event>()
  baselineEvents.forEach(e => baselineMap.set(e.id, e))

  const cfMap = new Map<string, Event>()
  counterfactualEvents.forEach(e => cfMap.set(e.id, e))

  const items: EventComparisonItem[] = []
  let sharedCount = 0
  let divergentCount = 0
  let baselineOnlyCount = 0
  let modifiedCount = 0
  const places = counterfactualPlaces(baselineEvents, counterfactualEvents, calendars)
  const placed = ({ id }: Event) => (places?.has(id) ? { place: places.get(id)! } : {})

  // 1. Process counterfactual events
  counterfactualEvents.forEach(cfEvent => {
    const baseEvent = baselineMap.get(cfEvent.id)

    if (!baseEvent) {
      // Event unique to counterfactual branch
      divergentCount++
      items.push({
        id: cfEvent.id,
        counterfactualEvent: cfEvent,
        status: 'divergent_added',
        timestamp: cfEvent.timestamp,
        ...placed(cfEvent),
        diffSummary: `Added in counterfactual: "${cfEvent.description}"`,
      })
    } else {
      // Event exists in both: check for attribute modifications
      const changes = getEventChanges(baseEvent, cfEvent, calendars)
      if (changes.length > 0) {
        modifiedCount++
        items.push({
          id: cfEvent.id,
          baselineEvent: baseEvent,
          counterfactualEvent: cfEvent,
          status: 'modified',
          timestamp: cfEvent.timestamp,
          ...placed(cfEvent),
          diffSummary: `Modified fields: ${changes.map(c => c.field).join(', ')}`,
          changes,
        })
      } else {
        sharedCount++
        items.push({
          id: cfEvent.id,
          baselineEvent: baseEvent,
          counterfactualEvent: cfEvent,
          status: 'shared',
          timestamp: cfEvent.timestamp,
          ...placed(cfEvent),
          diffSummary: 'Identical across both timelines',
        })
      }
    }
  })

  // 2. Identify baseline events absent from counterfactual
  baselineEvents.forEach(baseEvent => {
    if (!cfMap.has(baseEvent.id)) {
      baselineOnlyCount++
      items.push({
        id: baseEvent.id,
        baselineEvent: baseEvent,
        status: 'baseline_only',
        timestamp: baseEvent.timestamp,
        diffSummary: `Absent from counterfactual: "${baseEvent.description}"`,
      })
    }
  })

  // Sort items chronologically
  items.sort((a, b) => compareInstants(placeOf(a), placeOf(b)))

  // Find Point of Divergence
  const pointOfDivergence = findPointOfDivergence(items, calendars)
  const hasDivergence = pointOfDivergence !== null

  // Pre-divergence vs post-divergence counts
  let preDivergenceCount = 0
  let postDivergenceBaselineCount = 0
  let postDivergenceCounterfactualCount = 0

  if (pointOfDivergence) {
    const podTime = placeOf(pointOfDivergence)
    baselineEvents.forEach(e => {
      if (compareInstants(toInstant(e.timestamp), podTime) < 0) {
        preDivergenceCount++
      } else {
        postDivergenceBaselineCount++
      }
    })
    counterfactualEvents.forEach(e => {
      if (compareInstants(placeOf({ ...placed(e), timestamp: e.timestamp }), podTime) >= 0) {
        postDivergenceCounterfactualCount++
      }
    })
  } else {
    preDivergenceCount = sharedCount
  }

  const totalCf = counterfactualEvents.length
  const divergenceRate = totalCf > 0 ? ((divergentCount + modifiedCount) / totalCf) * 100 : 0

  const metrics: DivergenceMetrics = {
    totalBaselineEvents: baselineEvents.length,
    totalCounterfactualEvents: counterfactualEvents.length,
    sharedEventsCount: sharedCount,
    divergentEventsCount: divergentCount,
    baselineOnlyEventsCount: baselineOnlyCount,
    modifiedEventsCount: modifiedCount,
    divergenceRate: Math.round(divergenceRate * 10) / 10,
    hasDivergence,
    pointOfDivergence,
    preDivergenceCount,
    postDivergenceBaselineCount,
    postDivergenceCounterfactualCount,
  }

  return { items, metrics }
}

/**
 * Compare baseline and counterfactual causal relationships.
 */
export function analyzeRelationshipDivergence(
  baselineRels: readonly CausalRelationship[],
  counterfactualRels: readonly CausalRelationship[]
): RelationshipComparisonItem[] {
  const baseMap = new Map<string, CausalRelationship>()
  baselineRels.forEach(r => baseMap.set(r.id, r))

  const cfMap = new Map<string, CausalRelationship>()
  counterfactualRels.forEach(r => cfMap.set(r.id, r))

  const results: RelationshipComparisonItem[] = []

  counterfactualRels.forEach(cfRel => {
    const baseRel = baseMap.get(cfRel.id)
    if (!baseRel) {
      results.push({
        id: cfRel.id,
        counterfactualRel: cfRel,
        status: 'added',
        causeEventId: cfRel.cause_event_id,
        effectEventId: cfRel.effect_event_id,
      })
    } else {
      const weightDiff = Math.abs(baseRel.weight - cfRel.weight) > 0.001
      const changes = changesBetween(baseRel, cfRel).filter(({ field }) => field !== 'weight' || weightDiff)
      results.push({
        id: cfRel.id,
        baselineRel: baseRel,
        counterfactualRel: cfRel,
        status: weightDiff ? 'weight_changed' : changes.length > 0 ? 'modified' : 'shared',
        ...(changes.length > 0 ? { changes } : {}),
        causeEventId: cfRel.cause_event_id,
        effectEventId: cfRel.effect_event_id,
      })
    }
  })

  baselineRels.forEach(baseRel => {
    if (!cfMap.has(baseRel.id)) {
      results.push({
        id: baseRel.id,
        baselineRel: baseRel,
        status: 'removed',
        causeEventId: baseRel.cause_event_id,
        effectEventId: baseRel.effect_event_id,
      })
    }
  })

  return results
}

/** Compare the arcs of the two graphs. */
export function analyzeArcDivergence(
  baselineArcs: readonly Arc[],
  counterfactualArcs: readonly Arc[],
  /** Each graph's world calendar: a date it writes the same is no change. */
  calendars?: ComparisonCalendars
): ArcComparisonItem[] {
  const baseline = new Map(baselineArcs.map(arc => [arc.id, arc]))
  const branch = new Set(counterfactualArcs.map(arc => arc.id))
  return [
    ...counterfactualArcs.map((arc): ArcComparisonItem => {
      const was = baseline.get(arc.id)
      if (!was) return { id: arc.id, counterfactualArc: arc, status: 'added' }
      const changes = changesBetween(was, arc, calendars)
      return changes.length > 0
        ? { id: arc.id, baselineArc: was, counterfactualArc: arc, status: 'modified', changes }
        : { id: arc.id, baselineArc: was, counterfactualArc: arc, status: 'shared' }
    }),
    ...baselineArcs
      .filter(arc => !branch.has(arc.id))
      .map((arc): ArcComparisonItem => ({ id: arc.id, baselineArc: arc, status: 'removed' })),
  ]
}
