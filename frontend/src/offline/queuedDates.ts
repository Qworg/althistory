/**
 * The dates of a queued write whose graph has other calendars now than when
 * the write was made (`X-Graph-Calendar`, `services/graphCalendar.ts`).
 *
 * The queue stores instants. The same instant is another date in another
 * calendar, so the person says what the write should keep: its dates as they
 * were written, or its place on the timeline.
 */

import {
  type WorldCalendarSet,
  dateCalendarOf,
  datePrecisionOf,
  isoOfAxisTime,
  sameCalendarSet,
  sameDateIn,
  shownMoment,
  toInstant,
  toAxisTime,
  withDatePrecision,
} from '@althistory/calendar'
import type { QueuedMutation } from './mutationQueue'
import { describeChange } from './queuedChange'

const FIELDS = ['timestamp', 'start_time', 'end_time'] as const

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined

/** The write with the dates it was given, at the moments that have them in `to`; or why one cannot be kept. */
export function withDatesIn<T extends Partial<Pick<QueuedMutation, 'body' | 'metadataPatch' | 'calendar'>>>(
  mutation: T,
  to: WorldCalendarSet | null
): { ok: true; mutation: T } | { ok: false; reason: string } {
  const from = mutation.calendar
  const body = record(mutation.body)
  if (from === undefined || !body || sameCalendarSet(from, to)) return { ok: true, mutation: { ...mutation, calendar: to } }
  const metadata = record(body.metadata) ?? mutation.metadataPatch?.set
  const change = 'url' in mutation ? describeChange(mutation as unknown as QueuedMutation) : 'The change'
  const moved: Record<string, unknown> = {}
  let known = metadata
  for (const field of FIELDS) {
    const at = typeof body[field] === 'string' ? toAxisTime(toInstant(body[field])) : null
    if (at === null) continue
    const moment =
      field === 'timestamp'
        ? { at, precision: datePrecisionOf(metadata), calendar: dateCalendarOf(metadata) }
        : { at, end: field === 'end_time' }
    const written = shownMoment(moment, from)
    if (!from || !to) {
      return {
        ok: false,
        reason: from
          ? `${change} is dated ${written}, and the graph no longer has a world calendar`
          : `${change} is dated ${written}, and the graph now has a calendar of its own`,
      }
    }
    const there = sameDateIn(moment, from, to)
    if (!there.ok) return { ok: false, reason: `${change} is dated ${written}: ${there.reason}` }
    moved[field] = isoOfAxisTime(there.at)
    if (field === 'timestamp' && moment.calendar !== undefined && moment.calendar !== there.calendar) {
      known = withDatePrecision(metadata, { precision: moment.precision ?? 'day', calendar: there.calendar })
    }
  }
  const next: T = { ...mutation, calendar: to, body: { ...body, ...moved } }
  if (known !== metadata && known) {
    if (record(body.metadata)) next.body = { ...(next.body as object), metadata: known }
    else if (next.metadataPatch) next.metadataPatch = { ...next.metadataPatch, set: known }
  }
  return { ok: true, mutation: next }
}

/** The write as it is, read with `to`: it keeps its place on the timeline. */
export const withPlaceIn = (mutation: QueuedMutation, to: WorldCalendarSet | null): QueuedMutation => ({ ...mutation, calendar: to })
