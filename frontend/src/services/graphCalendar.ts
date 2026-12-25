/**
 * What calendars the dates of a write were read with.
 *
 * The app sends a date as an instant, read from what a person sees or types in
 * the calendars it has for the graph. When the graph's calendars have changed
 * since (in another tab, by an agent, while this device was offline), that
 * instant can be another date, so every write that may carry one says which
 * calendars it means (`X-Graph-Calendar`) and the server refuses it when they
 * are not the graph's (409 `CALENDAR_CHANGED`).
 */

import { type WorldCalendarSet, calendarStamp } from '@althistory/calendar'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'

export const CALENDAR_HEADER = 'X-Graph-Calendar'
export const CALENDAR_CHANGED = 'CALENDAR_CHANGED'

/** The calendars the app has for a graph (null: none, plain Gregorian dates), or undefined when it is not the open one. */
export function calendarsReadFor(graphId: string | null | undefined): WorldCalendarSet | null | undefined {
  const { owner, set } = useWorldCalendarStore.getState()
  return graphId && owner === graphId ? set : undefined
}

let last: { set: WorldCalendarSet; stamp: string } | null = null

/** The stamp of a set the store holds: worked out once for each. */
export function stampOf(set: WorldCalendarSet | null): string {
  if (!set) return calendarStamp(null)
  if (last?.set !== set) last = { set, stamp: calendarStamp(set) }
  return last.stamp
}

/** Whether a request may write a date into a graph. */
export function mayWriteDates(method: string | undefined, url: string | undefined): boolean {
  return /^(post|put|patch)$/i.test(method ?? '') && /^\/(events|arcs|batch|generate\/expand)(\/|\?|$)/.test(url ?? '')
}

const DATE_FIELDS = ['timestamp', 'start_time', 'end_time'] as const

/** Whether a write's body gives a date. */
export function givesDate(body: unknown): boolean {
  return typeof body === 'object' && body !== null && DATE_FIELDS.some((field) => (body as Record<string, unknown>)[field] != null)
}

const listeners = new Set<(graphId: string) => void>()

/** Hear that the server refused a write because a graph's calendars are not those this app has. */
export function onCalendarOutdated(listener: (graphId: string) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function announceCalendarOutdated(graphId: string): void {
  for (const listener of listeners) listener(graphId)
}
