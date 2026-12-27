/**
 * What calendars the dates of a write were read with.
 *
 * The app sends a date as an instant, read from what a person sees or types in
 * the calendars it has for the graph. When the graph's calendars have changed
 * since (in another tab, by an agent, while this device was offline), that
 * instant can be another date, so every write that may carry one says which
 * calendars it means (`X-Graph-Calendar`) and the server refuses it when they
 * are not the graph's (409 `CALENDAR_CHANGED`).
 *
 * The server says the same of what it answers: a read of a graph's dates names
 * the calendars they are of. One that names others than the screen has is held
 * back (`datesHeldBack`) until the graph was read again and its calendars are
 * taken, so moments of one calendar are never shown in another, whichever read
 * is answered first and whichever fails.
 */

import { CanceledError } from 'axios'
import { type WorldCalendarSet, calendarStamp, calendarsAgree } from '@althistory/calendar'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { isGraphScopedPath } from './activeGraph'

export const CALENDAR_HEADER = 'X-Graph-Calendar'
export const CALENDAR_CHANGED = 'CALENDAR_CHANGED'

/** The calendars the app has for a graph (null: none, plain Gregorian dates), or undefined when it is not the open one. */
export function calendarsReadFor(graphId: string | null | undefined): WorldCalendarSet | null | undefined {
  const { owner, set } = useWorldCalendarStore.getState()
  return graphId && owner === graphId ? set : undefined
}

/** The calendars being taken for the open graph: its dates are read again aside, in these (`useWorldCalendarSync`). */
let taking: { graphId: string; set: WorldCalendarSet | null } | null = null
const takingListeners = new Set<() => void>()

/** Say which calendars the open graph's dates are read again for; the function returned ends it. */
export function takeCalendars(graphId: string, set: WorldCalendarSet | null): () => void {
  const mine = { graphId, set }
  taking = mine
  for (const listener of takingListeners) listener()
  return () => {
    if (taking !== mine) return
    taking = null
    for (const listener of takingListeners) listener()
  }
}

/** The stamp a graph's dates must come with to be shown, or undefined when it is not the open one. */
function stampAwaited(graphId: string): string | undefined {
  if (calendarsReadFor(graphId) === undefined) return undefined
  return stampOf(taking?.graphId === graphId ? taking.set : calendarsReadFor(graphId)!)
}

/** How long a read whose dates are of other calendars waits before it is made again, and at most. */
const FIRST_WAIT_MS = 250
const LAST_WAIT_MS = 30_000

/**
 * Whether an answer's dates are of calendars the app does not have for the
 * graph: `null` when they may be shown. Else the graph is read again, and the
 * promise says, once the app has other calendars or some time has passed,
 * whether the answer may be shown after all (`true`), or is to be asked for
 * again. Rejects when the read is called off.
 */
export function datesHeldBack(graphId: string, stamp: string, tries: number, signal?: AbortSignal): Promise<boolean> | null {
  const awaited = stampAwaited(graphId)
  if (awaited === undefined || awaited === stamp) return null
  return new Promise<boolean>((resolve, reject) => {
    const end = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      takingListeners.delete(look)
      unsubscribe()
    }
    const stop = (): void => {
      end()
      reject(new CanceledError())
    }
    const settle = (): void => {
      end()
      const now = stampAwaited(graphId)
      resolve(now === undefined || now === stamp)
    }
    // Not at once: one calendar is let go and the next taken in the same step.
    const look = (): void => queueMicrotask(() => {
      if (stampAwaited(graphId) !== awaited) settle()
    })
    const timer = setTimeout(settle, Math.min(FIRST_WAIT_MS * 2 ** tries, LAST_WAIT_MS))
    const unsubscribe = useWorldCalendarStore.subscribe(look)
    takingListeners.add(look)
    signal?.addEventListener('abort', stop)
    if (signal?.aborted) stop()
    else announceCalendarOutdated(graphId)
  })
}

let last: { set: WorldCalendarSet; stamp: string } | null = null

/** The stamp of a set the store holds: worked out once for each. */
export function stampOf(set: WorldCalendarSet | null): string {
  if (!set) return calendarStamp(null)
  if (last?.set !== set) last = { set, stamp: calendarStamp(set) }
  return last.stamp
}

/** Whether a request may write a date into a graph, or give one as the range of an export. */
export function mayWriteDates(method: string | undefined, url: string | undefined): boolean {
  return /^(post|put|patch)$/i.test(method ?? '') && /^\/(events|arcs|batch|generate\/expand|export)(\/|\?|$)/.test(url ?? '')
}

const DATE_FIELDS = ['timestamp', 'start_time', 'end_time'] as const

/** Whether a request reads a graph's dates to show them: its records, or a check of them. */
export function readsDates(method: string | undefined, url: string | undefined): boolean {
  return /^get$/i.test(method ?? 'get') && (isGraphScopedPath(url) || /^\/validate\/graph(\?|$)/.test(url ?? ''))
}

/** Whether a write's body gives a date. */
export function givesDate(body: unknown): boolean {
  return typeof body === 'object' && body !== null && DATE_FIELDS.some((field) => (body as Record<string, unknown>)[field] != null)
}

/**
 * A write not sent, because the graph's calendars were taken anew after its
 * dates were read: sent with the new stamp, the server could not tell. In the
 * words of the server's own refusal.
 */
export class CalendarOutdatedError extends Error {
  readonly status = 409
  readonly code = CALENDAR_CHANGED
  constructor() {
    super("The graph's calendar has changed since this date was read, so it could now name another day. Nothing was saved. Check the date and try again.")
    this.name = 'CalendarOutdatedError'
  }
}

/** Whether dates read with `then` (undefined: not known) may be others in the calendars the app has for the graph now. */
export function readWithOthers(graphId: string | null, then: WorldCalendarSet | null | undefined): boolean {
  const now = calendarsReadFor(graphId)
  return then !== undefined && now !== undefined && !calendarsAgree(then, now)
}

const listeners = new Set<(graphId: string) => void>()

/** Hear that the server refused a write, or answered a read, with calendars of a graph that are not those this app has. */
export function onCalendarOutdated(listener: (graphId: string) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function announceCalendarOutdated(graphId: string): void {
  for (const listener of listeners) listener(graphId)
}
