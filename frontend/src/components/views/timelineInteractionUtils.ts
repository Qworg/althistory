import type { Arc, CausalRelationship, Event } from '@/types'
import { type AxisTime, compareInstants, toAxisTime, toInstant } from '@althistory/calendar'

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

/**
 * The ids of every arc under `arcId`: its children, their children, and so on.
 * A stored cycle cannot loop: each arc is visited once.
 */
export function descendantArcIds(arcId: string, arcs: readonly Arc[]): Set<string> {
  const childrenOf = new Map<string, string[]>()
  for (const arc of arcs) {
    if (!arc.parent_arc_id) continue
    const siblings = childrenOf.get(arc.parent_arc_id)
    if (siblings) siblings.push(arc.id)
    else childrenOf.set(arc.parent_arc_id, [arc.id])
  }
  const found = new Set<string>()
  const queue = [...(childrenOf.get(arcId) ?? [])]
  while (queue.length > 0) {
    const id = queue.shift()!
    if (found.has(id) || id === arcId) continue
    found.add(id)
    queue.push(...(childrenOf.get(id) ?? []))
  }
  return found
}

/**
 * The arcs that could be the parent of an arc, by structure alone: every arc
 * but the arc itself and its own descendants (a parent there would make a
 * loop). `arcId` is null for an arc not made yet. The server refuses the same.
 */
export function possibleParentArcs(arcId: string | null, arcs: readonly Arc[]): Arc[] {
  if (!arcId) return [...arcs]
  const below = descendantArcIds(arcId, arcs)
  return arcs.filter((arc) => arc.id !== arcId && !below.has(arc.id))
}

/** Whether `parent`'s window holds the whole of `span`, both edges included. */
export function arcSpanContains(parent: Arc, span: { start: Date; end: Date }): boolean {
  return windowContains(parent.start_time, parent.end_time, span.start, span.end)
}

/**
 * Why `parentId` cannot be the parent of the arc `arcId` (null for a new arc)
 * spanning `span`, or null when it can (or when no parent is named).
 *
 * The rule a drag keeps (an arc lies within its parent), and the server's:
 * the parent is another arc of the graph, not one of the arc's own
 * descendants, and its span holds the arc's.
 */
export function parentArcRefusal(
  arcId: string | null,
  parentId: string | null | undefined,
  span: { start: Date; end: Date },
  arcs: readonly Arc[]
): string | null {
  if (!parentId) return null
  if (parentId === arcId) return 'an arc cannot be its own parent'
  const parent = arcs.find((arc) => arc.id === parentId)
  if (!parent) return 'the chosen parent is no longer an arc of this graph'
  if (arcId && descendantArcIds(arcId, arcs).has(parentId)) {
    return `"${parent.name}" is one of this arc's own sub-arcs`
  }
  if (!arcSpanContains(parent, span)) return `it would extend outside its parent arc "${parent.name}"`
  return null
}

/**
 * The links a move would newly put out of order: a cause after its effect,
 * which the server refuses. A link already out of order is not the move's doing.
 */
export function findCauseOrderViolations(
  event: Event,
  newTimestamp: Date,
  relationships: readonly CausalRelationship[],
  events: readonly Event[]
): Array<{ role: 'cause' | 'effect'; other: Event }> {
  const touching = relationships.filter((link) => link.cause_event_id === event.id || link.effect_event_id === event.id)
  if (touching.length === 0) return []
  const byId = new Map(events.map((other) => [other.id, other]))
  const before = toInstant(event.timestamp)
  const found = new Map<string, { role: 'cause' | 'effect'; other: Event }>()
  for (const link of touching) {
    // `role` is what the other event is to the one moved.
    const role = link.effect_event_id === event.id ? 'cause' : 'effect'
    const other = byId.get(role === 'cause' ? link.cause_event_id : link.effect_event_id)
    if (!other || other.id === event.id) continue
    const at = toInstant(other.timestamp)
    const inverted = (moment: Date) => (role === 'cause' ? compareInstants(at, moment) > 0 : compareInstants(moment, at) > 0)
    if (inverted(newTimestamp) && !inverted(before)) found.set(`${role}:${other.id}`, { role, other })
  }
  return [...found.values()]
}
