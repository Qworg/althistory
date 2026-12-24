/**
 * A key's expiry is a moment on the clock of the person setting it, not a
 * historical date: the `datetime-local` field gives it without a zone
 * ("2030-01-01T09:00"), and sending that text as it stands let the server read
 * it in its own zone. It is sent as the UTC instant it names here.
 *
 * Read from its numbers (the Date constructor of parts is local time), never
 * by parsing text, which engines read differently.
 */

const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/

/** The ISO 8601 UTC instant a `datetime-local` value names in this browser's zone, or null. */
export function localDateTimeToIso(value: string): string | null {
  const match = LOCAL_DATE_TIME.exec(value)
  if (!match) return null
  const [year, month, day, hour, minute, second = '0'] = match.slice(1).map((part) => part ?? '0')
  const date = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))
  // A day the month does not have ("02-31") would roll into the next month.
  if (
    date.getFullYear() !== Number(year) ||
    date.getMonth() !== Number(month) - 1 ||
    date.getDate() !== Number(day) ||
    Number.isNaN(date.getTime())
  ) {
    return null
  }
  return date.toISOString()
}

/** A `datetime-local` value for an instant, in this browser's zone (for `min`). */
export function localDateTimeValue(epochMs: number): string {
  const date = new Date(epochMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** A moment in a key's life, as a person reads it here. (A server's own instant, not a historical date.) */
export function keyMoment(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}
