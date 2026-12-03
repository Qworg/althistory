import type { Arc, Event } from '@/types'
import { type AxisTime, toAxisTime } from '@althistory/calendar'

/**
 * Temporal-constraint helpers for direct-manipulation on the timeline.
 *
 * Arc membership is derived purely from time bounds: an event is contained by
 * an arc when its timestamp lies within the arc's `[start_time, end_time]`
 * window (see `processArcsWithUIState`). The helpers here make that same
 * relationship explicit so drag/resize handlers can validate before writing.
 */

/**
 * The exact axis time of a moment, or null when it names none. Past 2^53 ms a
 * getTime() is a rounded double: a drag a second past an arc's end would pass.
 */
function axisOfValue(value: string | Date): AxisTime | null {
  return toAxisTime(value)
}

/** Whether `a <= b`, exactly; false when either names no moment. */
function atOrBefore(a: string | Date, b: string | Date): boolean {
  const x = axisOfValue(a)
  const y = axisOfValue(b)
  return x !== null && y !== null && x <= y
}

/** True when `value` lies inside the inclusive `[start, end]` window. */
export function isWithinBounds(
  value: string | Date,
  start: string | Date,
  end: string | Date
): boolean {
  return atOrBefore(start, value) && atOrBefore(value, end)
}

/** True when the inclusive window `[innerStart, innerEnd]` fits inside `[outerStart, outerEnd]`. */
function windowContains(
  outerStart: string | Date,
  outerEnd: string | Date,
  innerStart: string | Date,
  innerEnd: string | Date
): boolean {
  return atOrBefore(outerStart, innerStart) && atOrBefore(innerEnd, outerEnd)
}

/** Arcs whose window contains the event at its current timestamp. */
export function findContainingArcs(event: Event, arcs: Arc[]): Arc[] {
  return arcs.filter((arc) => isWithinBounds(event.timestamp, arc.start_time, arc.end_time))
}

/**
 * Of the arcs that currently contain the event, the ones the retimed event
 * would fall outside of. An empty result means the move stays inside every
 * containing arc and is therefore valid.
 */
export function findExcludedContainingArcs(
  event: Event,
  newTimestamp: Date,
  arcs: Arc[]
): Arc[] {
  return findContainingArcs(event, arcs).filter(
    (arc) => !isWithinBounds(newTimestamp, arc.start_time, arc.end_time)
  )
}

/**
 * The events `arc` contains: those whose timestamp lies inside its window.
 *
 * The one definition of "contained" every arc edit judges by -- a drag, a
 * resize, and the arc panel's form -- so which path makes a change cannot
 * decide whether it is accepted.
 */
export function findContainedEvents(arc: Arc, events: readonly Event[]): Event[] {
  return events.filter((event) => isWithinBounds(event.timestamp, arc.start_time, arc.end_time))
}

/**
 * Events currently contained by `arc` that would fall outside `newBounds`.
 * A non-empty result means resizing the arc would silently drop events.
 */
export function findExcludedContainedEvents(
  arc: Arc,
  newBounds: { start: Date; end: Date },
  events: readonly Event[]
): Event[] {
  return findContainedEvents(arc, events).filter(
    (event) => !isWithinBounds(event.timestamp, newBounds.start, newBounds.end)
  )
}

/**
 * Direct child arcs of `arc` that currently sit inside it but would fall
 * outside `newBounds`.
 *
 * The hierarchy invariant is that a child arc's window is contained by its
 * parent's (see `processArcsWithUIState` / `calculateArcHierarchy`). A resize
 * that breaks it is the arc-level mirror of shrinking past a contained event,
 * so it is rejected for the same reason: it would silently rewrite the
 * hierarchy with no record of intent. Only children that are inside the arc
 * today are reported, so pre-existing data that already violates the invariant
 * cannot block an unrelated resize.
 */
export function findExcludedChildArcs(
  arc: Arc,
  newBounds: { start: Date; end: Date },
  arcs: Arc[]
): Arc[] {
  return arcs.filter(
    (child) =>
      child.parent_arc_id === arc.id &&
      child.id !== arc.id &&
      windowContains(arc.start_time, arc.end_time, child.start_time, child.end_time) &&
      !windowContains(newBounds.start, newBounds.end, child.start_time, child.end_time)
  )
}

/**
 * The parent arc `arc` currently fits inside but would escape under
 * `newBounds`, if any. `null` means the resize either has no parent or stays
 * within the parent's window.
 */
export function findEscapedParentArc(
  arc: Arc,
  newBounds: { start: Date; end: Date },
  arcs: Arc[]
): Arc | null {
  if (!arc.parent_arc_id) return null
  const parent = arcs.find((candidate) => candidate.id === arc.parent_arc_id)
  if (!parent) return null
  // Same intent as findExcludedChildArcs: only flag a hierarchy edge that is
  // valid today and would be broken by this resize.
  if (!windowContains(parent.start_time, parent.end_time, arc.start_time, arc.end_time)) {
    return null
  }
  return windowContains(parent.start_time, parent.end_time, newBounds.start, newBounds.end)
    ? null
    : parent
}
