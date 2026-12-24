/**
 * The Gregorian calendar as a world calendar definition, and calendars stored
 * in the earlier form (a relabelled Gregorian calendar) read as calendar sets
 * (docs/specs/world-calendars.md, Req 11, 12).
 */

import { type GraphCalendar, normalizeCalendar, storedCalendar } from '../calendar'
import { daysFromCivil } from '../gregorian'
import { SHORT_MONTHS } from '../years'
import { sameNameKey } from '../text'
import {
  type CalendarDefinition,
  DEFAULT_NOTATION,
  DEFAULT_TIME,
  type WorldCalendarSet,
  calendarDefinitionIssues,
  calendarSetShapeIssues,
  trimCalendarSet,
} from './definition'
import { calendarSetIssues, normalizeCalendarSet } from './check'

const GREGORIAN_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/**
 * The proleptic Gregorian calendar, its year `epochYear` counted as year 1 of
 * the world: the leap rules fall on the stored years a Gregorian calendar
 * leaps in (offset by the epoch), and the epoch is that year's first day on
 * the axis (whose day 0 is 1970-01-01, with days of 86,400 seconds).
 */
export function gregorianDefinition(options: {
  id?: string
  name?: string
  epochYear?: number
  eraLabel?: string
  monthNames?: readonly string[]
}): CalendarDefinition {
  const epochYear = options.epochYear ?? 1
  // A line year Y is the stored year Y + epochYear - 1: it leaps when that does.
  const offset = 1 - epochYear
  const names = options.monthNames ?? SHORT_MONTHS
  return {
    id: options.id ?? 'calendar',
    name: options.name ?? 'Calendar',
    parts: GREGORIAN_DAYS.map((days, index) => ({ name: names[index]!, days })),
    leapRules: [
      { every: 4, offset, part: 1, days: 1 },
      { every: 100, offset, part: 1, days: -1 },
      { every: 400, offset, part: 1, days: 1 },
    ],
    epoch: daysFromCivil(epochYear, 1, 1),
    eras: [{ label: options.eraLabel ?? '', from: 1 }],
  }
}

/** A calendar in the earlier form as a set of one Gregorian-shaped calendar that shows every date as it did. */
export function legacyCalendarSet(calendar: GraphCalendar): WorldCalendarSet {
  return {
    version: 2,
    dayLength: 86_400,
    calendars: [
      gregorianDefinition({
        id: 'calendar',
        name: calendar.name ?? 'Calendar',
        epochYear: calendar.epochYear,
        ...(calendar.eraLabel ? { eraLabel: calendar.eraLabel } : {}),
        ...(calendar.monthNames ? { monthNames: calendar.monthNames } : {}),
      }),
    ],
    primary: 'calendar',
  }
}

/** Whether a stored calendar value is in the current form (a set) rather than the earlier one. */
export function isCalendarSet(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as { version?: unknown }).version === 2
}

/**
 * A graph's stored calendar as a set, keeping what still checks out: a
 * calendar in the earlier form is converted (Req 12); in a set, a calendar
 * that no longer checks out is left out rather than losing the others, and
 * the primary falls back to the first that remains. Null when there is no
 * usable calendar.
 */
export function storedCalendarSet(value: unknown): WorldCalendarSet | null {
  if (!isCalendarSet(value)) {
    const legacy = storedCalendar(value)
    if (!legacy) return null
    // The earlier form allowed era labels and month names a world calendar
    // cannot read back ("1A", "before"): keep the rest of what it says.
    const { eraLabel, monthNames, ...years } = legacy
    const candidates = [legacy, { ...years, ...(monthNames ? { monthNames } : {}) }, { ...years, ...(eraLabel ? { eraLabel } : {}) }, years]
    for (const candidate of candidates) {
      const set = legacyCalendarSet(candidate)
      if (calendarSetShapeIssues(set).length === 0) return set
    }
    return null
  }
  // A stored set is read for display: its shape must check out, but text it
  // would not read back (a rule added after it was stored) does not hide it.
  if (calendarSetShapeIssues(value).length === 0) return trimCalendarSet(value as WorldCalendarSet)
  const record = value as Partial<WorldCalendarSet>
  const dayLength = record.dayLength
  if (typeof dayLength !== 'number' || !Number.isInteger(dayLength) || dayLength < 1) return null
  const calendars = (Array.isArray(record.calendars) ? record.calendars : []).filter(
    (definition, index, all) =>
      calendarDefinitionIssues(definition, 'calendar', dayLength).length === 0 &&
      all.findIndex((other) => (other as CalendarDefinition)?.id === (definition as CalendarDefinition).id) === index
  )
  if (calendars.length === 0) return null
  const primary = calendars.some((definition) => definition.id === record.primary) ? record.primary! : calendars[0]!.id
  const kept = { version: 2 as const, dayLength, calendars: calendars.slice(0, 8), primary }
  return calendarSetShapeIssues(kept).length === 0 ? trimCalendarSet(kept) : null
}

/** A calendar given in either form (a set, or the earlier one), as the set to store; throws on an unusable one. */
export function calendarSetFromInput(value: unknown): WorldCalendarSet {
  if (isCalendarSet(value)) return normalizeCalendarSet(value)
  // The earlier form is checked by its own rules, then by a set's (which
  // refuse an era label a date could not be read back with), each throwing
  // with its messages.
  return normalizeCalendarSet(legacyCalendarSet(normalizeCalendar(value)))
}

/**
 * A set as text that two sets share exactly when they say the same: keys in
 * order, and what is the same as its absence left out (no leap rules, a
 * false flag, a zero offset or first weekday, a default time unit or
 * template).
 */
function canonicalText(set: WorldCalendarSet | null): string {
  return JSON.stringify(set, (key, value: unknown) => {
    if (key === 'leapRules' && Array.isArray(value) && value.length === 0) return undefined
    if ((key === 'intercalary' || key === 'skipsIntercalary') && value === false) return undefined
    if ((key === 'offset' || key === 'epochWeekday') && value === 0) return undefined
    // One unlabelled era from year 1 is what no eras means.
    if (key === 'eras' && Array.isArray(value) && value.length === 1 && value[0]?.label === '' && value[0]?.from === 1) return undefined
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
    let entries = Object.entries(value as Record<string, unknown>)
    if (key === 'time') entries = entries.filter(([unit, count]) => DEFAULT_TIME[unit as keyof typeof DEFAULT_TIME] !== count)
    if (key === 'notation') entries = entries.filter(([form, template]) => DEFAULT_NOTATION[form as keyof typeof DEFAULT_NOTATION] !== template)
    if ((key === 'time' || key === 'notation') && entries.length === 0) return undefined
    return Object.fromEntries(entries.sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)))
  })
}

/** A calendar set as {@link sameCalendarSet} compares it: whatever form it is stored in, one text for one meaning. */
function comparedText(value: unknown): string | undefined {
  // A set is compared as it is (checking it again is the costly part); the earlier form, as the set it stands for.
  if (!isCalendarSet(value)) return canonicalText(storedCalendarSet(value))
  try {
    return canonicalText(trimCalendarSet(value as WorldCalendarSet))
  } catch {
    return canonicalText(value as WorldCalendarSet)
  }
}

/** Two calendars (in either stored form, or none) that say the same of every position. */
export function sameCalendarSet(a: unknown, b: unknown): boolean {
  return comparedText(a) === comparedText(b)
}

/** Every name a year can be written with in a set, and the axis years it counts from: `calendar`, then `from`. */
function eraNames(set: WorldCalendarSet): Map<string, string> {
  const names = new Map<string, string>()
  for (const { id, epoch, eras, beforeEra } of set.calendars) {
    const listed = eras && eras.length > 0 ? eras : [{ label: '', from: 1 }]
    const add = (label: string, from: string): void => void names.set(sameNameKey(label), `${id} ${epoch} ${from}`)
    for (const { label, from } of listed) add(label, String(from))
    add(beforeEra ?? `before ${listed[0]!.label}`, `before ${listed[0]!.from}`)
  }
  return names
}

/**
 * Whether a date of one set still says the same in the other: each has the
 * same calendars, laid out alike on the timeline (the day, the months and leap
 * years, the first year, the hours), and a month or an era both name is the
 * same one. Only names, the notation, the week or the calendar shown first
 * can then differ, so a moment read off a date with one of them is that date
 * in the other. Neither having a calendar is agreeing too.
 */
export function calendarsAgree(a: WorldCalendarSet | null, b: WorldCalendarSet | null): boolean {
  if (a === b) return true
  if (!a || !b || a.dayLength !== b.dayLength || a.calendars.length !== b.calendars.length) return false
  for (const one of a.calendars) {
    const other = b.calendars.find(({ id }) => id === one.id)
    if (!other || other.epoch !== one.epoch || other.parts.length !== one.parts.length) return false
    const layout = ({ parts, leapRules, time }: CalendarDefinition): string =>
      JSON.stringify([
        parts.map(({ days }) => days),
        (leapRules ?? []).map(({ every, offset, part, days }) => [every, offset ?? 0, part, days]),
        { ...DEFAULT_TIME, ...time },
      ])
    if (layout(one) !== layout(other)) return false
    const places = new Map(other.parts.map(({ name }, index) => [sameNameKey(name), index]))
    if (one.parts.some(({ name }, index) => (places.get(sameNameKey(name)) ?? index) !== index)) return false
  }
  const others = eraNames(b)
  return [...eraNames(a)].every(([label, from]) => (others.get(label) ?? from) === from)
}

/**
 * A short name for what a graph's calendars say (`gregorian` for none), the
 * same for two that {@link sameCalendarSet} takes for one. A client sends it
 * with a date it read as a person wrote it, so that the server can tell
 * whether the graph still has the calendars the date was read with.
 */
export function calendarStamp(calendars: unknown): string {
  const text = comparedText(calendars)
  if (text === undefined || text === 'null') return 'gregorian'
  // cyrb53: 53 bits are plenty to tell a graph's calendars from its earlier ones.
  let [low, high] = [0xdeadbeef, 0x41c6ce57]
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    low = Math.imul(low ^ code, 2654435761)
    high = Math.imul(high ^ code, 1597334677)
  }
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909)
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909)
  return (4294967296 * (2097151 & high) + (low >>> 0)).toString(36)
}

/**
 * A calendar from outside (an import) as a new graph takes it: what of it a
 * set can hold, provided its dates read back (the rules every new calendar
 * meets). One of the earlier form whose month names cannot be held (a digit)
 * keeps its year count without them. Null when nothing can be kept.
 */
export function adoptableCalendarSet(value: unknown): WorldCalendarSet | null {
  const set = storedCalendarSet(value)
  if (set && calendarSetIssues(set).length === 0) return set
  if (!isCalendarSet(value) && typeof value === 'object' && value !== null && 'monthNames' in value) {
    const { monthNames: _dropped, ...years } = value as Record<string, unknown>
    const plain = storedCalendarSet(years)
    if (plain && calendarSetIssues(plain).length === 0) return plain
  }
  return null
}
