/**
 * How many events lie where, for a timeline too full to draw them one by one
 * (#171).
 *
 * Above a few hundred events in view a mark each is a solid band of ink, and
 * drawing it took most of a second a frame. The timeline then draws bars:
 * the time in view cut into stretches of one length, each as tall as the
 * number of events in it. Zoomed in, the bars turn into marks. In a history
 * larger than what is loaded, a stretch with events that are not here gets
 * its bar at any zoom, so it never looks empty.
 *
 * A bar's stretch is cut from a grid laid out in time, not on the screen:
 * panning moves the bars and never recounts them into others. The grid is the
 * server's own (its periods, in twos, fours, eights as the view widens)
 * where the server's counts say what is not loaded, and one of whole powers
 * of two of milliseconds where everything is loaded. Edges are exact axis
 * times, so a history beyond a Date's range is counted as any other; the
 * calendar only names a stretch (`stretchText`).
 *
 * Nothing here touches the DOM, and nothing is per event once a history is
 * read: a frame costs a binary search for each edge drawn.
 */
import { type AxisTime, instantOfAxisTime, MAX_AXIS_MS, MIN_AXIS_MS, toAxisTime } from '@althistory/calendar'
import type { Event } from '@/types'
import type { EventPeriods } from '@/services/api'
import { formatHistoricalEnd, formatHistoricalTimestamp, historicalYear } from '@/utils/historicalTime'

/** A stretch of time, by its exact ends. */
export interface Span {
  start: AxisTime
  end: AxisTime
}

/** The narrowest bar (px): wide enough to point at. A bar is at most about twice this, or one period of the server's. */
export const MIN_BAR_PX = 24
/** More than this many events in view are drawn as bars, on a wide canvas. */
export const CROWDED_EVENTS = 300
/** The same on the narrowest. */
const CROWDED_EVENTS_NARROW = 120
/** With a text search: what was looked for is drawn as marks for longer. */
export const CROWDED_MATCHES = 600
/** Bars turn back into marks this far below the limit, so a small move at it does not flicker. */
const STAYS_CROWDED = 0.8

/** How many events in view the canvas draws as marks before it draws bars. */
export function crowdedAbove(innerWidth: number, searched: boolean, wasCrowded: boolean): number {
  const limit = searched
    ? CROWDED_MATCHES
    : Math.round(Math.min(CROWDED_EVENTS, Math.max(CROWDED_EVENTS_NARROW, innerWidth / 3)))
  return wasCrowded ? limit * STAYS_CROWDED : limit
}

// ── Events by time ─────────────────────────────────────────────────────────

/** Events in time order, each date read once; those with no readable date apart. */
export interface EventsByTime {
  events: Event[]
  times: AxisTime[]
  undated: Event[]
}

export function eventsByTime(events: readonly Event[]): EventsByTime {
  const dated: Array<{ event: Event; at: AxisTime }> = []
  const undated: Event[] = []
  let ordered = true
  for (const event of events) {
    const at = toAxisTime(event.timestamp)
    if (at === null) {
      undated.push(event)
      continue
    }
    if (dated.length > 0 && at < dated[dated.length - 1]!.at) ordered = false
    dated.push({ event, at })
  }
  if (!ordered) dated.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
  return { events: dated.map((d) => d.event), times: dated.map((d) => d.at), undated }
}

/** How many of `times` (in order) are before `at`. */
export function countBefore(times: readonly AxisTime[], at: AxisTime): number {
  let low = 0
  let high = times.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (times[middle]! < at) low = middle + 1
    else high = middle
  }
  return low
}

/** The events from `start` to `end`, both included, and those with no date (they are drawn wherever the view is, as before). */
export function eventsWithin(index: EventsByTime, { start, end }: Span): Event[] {
  const found = index.events.slice(countBefore(index.times, start), countBefore(index.times, end + 1n))
  return index.undated.length > 0 ? [...found, ...index.undated] : found
}

// ── What is not loaded ─────────────────────────────────────────────────────

/** Periods of one length laid out from `origin`, and in each that has any, how many events are not loaded. */
export interface MissingEvents {
  origin: AxisTime
  width: AxisTime
  /** The stretch it speaks for. */
  covers: Span
  /** The periods' places on the grid, in order, and how many events are missing up to and including each. */
  places: number[]
  upTo: number[]
}

/**
 * What the server counts in each period, less what is loaded of it. Inside
 * `loadedWhole` nothing is missing whatever the two say: the counts are read
 * again a moment after a write that the loaded events took at once.
 */
export function missingEvents(
  counts: EventPeriods,
  loaded: EventsByTime,
  loadedWhole: Span | null,
  covers?: Span
): MissingEvents | null {
  const first = counts.periods[0]
  const origin = first ? toAxisTime(first.start) : null
  const next = first ? toAxisTime(first.end) : null
  const last = toAxisTime(counts.last)
  if (!first || origin === null || next === null || last === null || next <= origin) return null
  const width = next - origin
  const places: number[] = []
  const upTo: number[] = []
  let sum = 0
  for (const period of counts.periods) {
    const start = toAxisTime(period.start)
    if (start === null) continue
    const end = start + width
    if (loadedWhole && loadedWhole.start <= start && end <= loadedWhole.end) continue
    const missing = period.count - (countBefore(loaded.times, end) - countBefore(loaded.times, start))
    if (missing <= 0) continue
    sum += missing
    places.push(Number((start - origin) / width))
    upTo.push(sum)
  }
  return { origin, width, covers: covers ?? { start: origin, end: last + 1n }, places, upTo }
}

const floorDiv = (a: AxisTime, b: AxisTime): AxisTime => {
  const q = a / b
  return a % b < 0n ? q - 1n : q
}

/** How many events are missing from the grid's places `from` up to, not including, `to`. */
function missingBetween(missing: MissingEvents, from: number, to: number): number {
  const upTo = (place: number) => {
    let low = 0
    let high = missing.places.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (missing.places[middle]! < place) low = middle + 1
      else high = middle
    }
    return low === 0 ? 0 : missing.upTo[low - 1]!
  }
  return upTo(to) - upTo(from)
}

/** How many events of a stretch are not loaded: those of every period it touches. */
export function missingIn(missing: MissingEvents | null, span: Span): number {
  if (!missing) return 0
  return missingBetween(
    missing,
    Number(floorDiv(span.start - missing.origin, missing.width)),
    Number(floorDiv(span.end - missing.origin, missing.width)) + 1
  )
}

// ── Bars ───────────────────────────────────────────────────────────────────

/** One bar: a stretch of time (its end not included) and the events in it. */
export interface PeriodBar extends Span {
  key: string
  /** Every event of the stretch. */
  count: number
  /** Those of them that are not loaded. */
  missing: number
}

export const periodKeyPrefix = 'period:'

/**
 * The bars that meet `span`, those with no event left out. `msPerPx` is the
 * zoom: the bars are the grid's periods joined in twos until one is
 * {@link MIN_BAR_PX} wide.
 */
export function periodBars(loaded: EventsByTime, missing: MissingEvents | null, span: Span, msPerPx: number): PeriodBar[] {
  if (!(msPerPx > 0) || !Number.isFinite(msPerPx) || span.end < span.start) return []
  const origin = missing?.origin ?? 0n
  const unit = missing?.width ?? 1n
  const wanted = msPerPx * MIN_BAR_PX
  const doublings = Math.max(0, Math.ceil(Math.log2(wanted / Number(unit))))
  const width = unit << BigInt(doublings)
  // Places on the grid may be past a double's whole numbers (a unit of a
  // millisecond, dates of today): they are counted from the first bar drawn.
  const firstBar = floorDiv(span.start - origin, width)
  const lastBar = floorDiv(span.end - origin, width)
  const bars: PeriodBar[] = []
  let before = countBefore(loaded.times, origin + firstBar * width)
  for (let bar = firstBar; bar <= lastBar; bar++) {
    const start = origin + bar * width
    const end = start + width
    const after = countBefore(loaded.times, end)
    const absent = missing ? missingBetween(missing, Number(bar) * 2 ** doublings, Number(bar + 1n) * 2 ** doublings) : 0
    const count = after - before + absent
    before = after
    // The grid goes on past the first and the last moment there is; a bar does not.
    if (count > 0)
      bars.push({
        key: `${periodKeyPrefix}${width}:${start}`,
        start: start < MIN_AXIS_MS ? MIN_AXIS_MS : start,
        end: end > MAX_AXIS_MS ? MAX_AXIS_MS : end,
        count,
        missing: absent,
      })
  }
  return bars
}

/** A bar's height: in step with its count, and never too low to see. */
export function barHeight(count: number, most: number, tallest: number): number {
  return most > 0 ? Math.max(4, (count / most) * tallest) : 0
}

// ── In words ───────────────────────────────────────────────────────────────

/**
 * A bar's stretch as a person reads it, in the calendar shown: by its years
 * when it is a year or longer, by its dates otherwise.
 */
export function stretchText({ start, end }: Span): string {
  const from = instantOfAxisTime(start)
  // The last moment inside it: the end is the next bar's.
  const to = instantOfAxisTime(end - 1n)
  if (!from || !to) return ''
  const years = [historicalYear(from), historicalYear(to)]
  if (years[0] !== years[1]) return `${years[0]} – ${years[1]}`
  const [first, last] = [formatHistoricalTimestamp(from), formatHistoricalEnd(to)]
  return first === last ? first : `${first} – ${last}`
}

/** "1 event", "4,000 events". */
export const eventCount = (count: number): string => `${count.toLocaleString()} ${count === 1 ? 'event' : 'events'}`

/** What a bar says of itself, to a screen reader and in its tooltip. */
export function barText(bar: PeriodBar): { period: string; count: string } {
  return {
    period: stretchText(bar),
    count: bar.missing === bar.count ? `${eventCount(bar.count)}, not loaded yet` : eventCount(bar.count),
  }
}

/** The missing events' counts for the view: the finer ones while they cover it, else the whole history's; none where all of it is loaded. */
export function countsFor(
  view: Span,
  extent: Span,
  whole: MissingEvents | null,
  window: MissingEvents | null,
  loadedWhole: Span | null
): MissingEvents | null {
  if (!whole) return null
  // Past the history's own ends there is nothing to speak for.
  const start = view.start > extent.start ? view.start : extent.start
  const end = view.end < extent.end ? view.end : extent.end
  const covered = (by: Span) => by.start <= start && end <= by.end
  if (loadedWhole && covered(loadedWhole)) return null
  return window && covered(window.covers) ? window : whole
}

