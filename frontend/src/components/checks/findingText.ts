/**
 * What each finding of the check is said to be, in the words of a person
 * reading a history. The server sends what it found and what it is about
 * (`timeline/src/services/historyCheck.ts`); its own messages name ids.
 */

import { calendarSpan, toInstant } from '@althistory/calendar'
import type { GraphCalendar } from '@/types'
import type { FindingItem, FindingLevel, FindingRef, HistoryCheck } from '@/types/historyCheck'
import { formatEventDate, formatHistoricalDate, formatHistoricalRange, historicalYear } from '@/utils/historicalTime'
import { countNoun, joinList } from '@/components/branch/branchUi'

export interface FindingWords {
  /** The group's heading; its count follows it. */
  title: string
  /** What it means, and what to do about it. */
  about: string
  /** What each event or arc of an item is in it, when that is not plain. */
  roles?: readonly string[]
  /** What one item says, besides naming its events and arcs. */
  says?: (item: FindingItem, calendar: GraphCalendar | null) => string
  /** The events named are the bounds of its stretch of time, so the dates are not said again. */
  bounded?: boolean
}

export const LEVELS: readonly { level: FindingLevel; title: string; about: string }[] = [
  { level: 'problem', title: 'Problems', about: 'These contradict each other, or point at something that isn’t there.' },
  { level: 'thin', title: 'Thin places', about: 'Nothing here is wrong. Something may be missing.' },
  { level: 'idea', title: 'Ideas', about: 'Suggestions, found by date alone.' },
]

const FIELD_NAMES: Record<string, string> = {
  description: 'description',
  actor: 'actor',
  target: 'target',
  timestamp: 'date',
  name: 'name',
  start_time: 'start',
  end_time: 'end',
}

/** "It has no actor or target." */
function missingFields({ details }: FindingItem): string {
  const fields = Array.isArray(details?.fields) ? details.fields : []
  const names = fields.map((field) => FIELD_NAMES[String(field)]).filter((name) => name !== undefined)
  return names.length > 0 ? `It has no usable ${joinList(names)}.` : 'Part of its record can’t be read.'
}

const WORDS: Record<string, FindingWords> = {
  causal_loop: {
    title: 'Loops of causes',
    about: 'Each event is given as a cause of the next, and the last as a cause of the first. Remove one of the links.',
    says: ({ entities, count, details }) => {
      const inLoops = typeof details?.eventsInLoops === 'number' ? details.eventsInLoops : 0
      const length = count ?? entities.length
      return [
        ...(length > entities.length ? [`The first ${entities.length} of ${countNoun(length, 'event')} in the loop:`] : []),
        ...(inLoops > length ? [`This is the shortest loop here; ${countNoun(inLoops, 'event')} are tied up in it and others.`] : []),
      ].join(' ')
    },
  },
  causal_order: {
    title: 'Causes that come after their effects',
    about: 'Correct one of the dates, or remove the link.',
    roles: ['Cause', 'Effect'],
  },
  event_within_arc: {
    title: 'Events dated outside their arc',
    about: 'Correct the date, change the arc’s start or end, or take the event out of the arc.',
    roles: ['Event', 'Arc'],
  },
  event_arc_missing: {
    title: 'Events in an arc that isn’t there',
    about: 'The arc was deleted. Put the event in another arc, or in none.',
  },
  event_fields: { title: 'Incomplete events', about: 'Edit the event and fill in what is missing.', says: missingFields },
  arc_fields: { title: 'Incomplete arcs', about: 'Edit the arc and fill in what is missing.', says: missingFields },
  arc_order: { title: 'Arcs that end before they start', about: 'Edit the arc and correct its dates.' },
  arc_parent_missing: {
    title: 'Arcs inside an arc that isn’t there',
    about: 'The arc around it was deleted. Edit the arc and give it another, or none.',
  },
  arc_within_parent: {
    title: 'Arcs that run past the arc they are in',
    about: 'Change the dates of either, or move the arc out.',
    roles: ['Arc', 'Inside'],
  },
  arc_parent_cycle: {
    title: 'Arcs inside themselves',
    about: 'Following the arcs around it leads back to the arc itself. Edit it and give it another parent.',
    roles: ['Arc', 'Inside'],
  },
  arc_level: {
    title: 'Arcs at the wrong level',
    about: 'The level recorded for the arc doesn’t fit the arc it is in. An export corrects it.',
    roles: ['Arc', 'Inside'],
  },
  link_event_missing: {
    title: 'Links with an end missing',
    about: 'The link joins an event that isn’t in this history. The views don’t draw it, and an export leaves it out.',
  },
  link_graph_missing: { title: 'Links into a graph that isn’t there', about: 'The other graph was deleted. An export leaves the link out.' },
  link_self: { title: 'Events linked to themselves', about: 'An event can’t be its own cause. Remove the link.' },
  link_type: { title: 'Links of an unknown kind', about: 'Edit the link and choose its type.', roles: ['Cause', 'Effect'] },
  link_fields: { title: 'Links whose details can’t be read', about: 'An export has the link without them. The app doesn’t use them.' },
  link_score: {
    title: 'Links with a weight or confidence out of range',
    about: 'Both go from 0 to 1. Edit the link.',
    roles: ['Cause', 'Effect'],
  },
  id_shared: {
    title: 'Records that share an id',
    about: 'Two records were stored under one id, so an export leaves one of them out.',
  },
  pressure_type: { title: 'Stored pressures of an unknown kind', about: 'An export leaves them out. The app doesn’t use them.' },
  pressure_reference: {
    title: 'Stored pressures that point at something missing',
    about: 'An export leaves them out. The app doesn’t use them.',
  },
  reference_malformed: {
    title: 'Broken references to another graph',
    about: 'The reference doesn’t say what it refers to, so an export leaves it out.',
  },

  long_gap: {
    title: 'Long silences',
    about: 'Nothing happens for far longer than is usual in this history.',
    roles: ['Before', 'After'],
    says: ({ start, end }, calendar) => (start && end ? `Nothing for ${spanText(start, end, calendar)}.` : ''),
    bounded: true,
  },
  no_links: {
    title: 'No causes or effects',
    about: 'Draw Link (D) in the Causal Graph view joins a cause to its effect.',
    says: ({ count }) => `None of the ${countNoun(count ?? 0, 'event')} is linked to another.`,
  },
  event_unlinked: { title: 'Events with no cause and no effect', about: 'Nothing leads to them and nothing follows from them.' },
  no_arcs: {
    title: 'No arcs',
    about: 'An arc is a named period that groups events. Shift+drag across the timeline, or use Create Arc.',
    says: ({ count }) => `The ${countNoun(count ?? 0, 'event')} aren’t grouped into periods.`,
  },
  event_without_arc: {
    title: 'Events in no arc',
    about: 'Where an arc runs over the event’s date, it is named.',
    roles: ['Event', 'Could be in'],
  },
  arc_empty: { title: 'Arcs with no event in them', about: 'Put events in them, or delete them.' },
  arc_uneven: {
    title: 'Arcs with a long empty stretch',
    about: 'Half of the arc or more passes without an event, more than chance would leave.',
  },

  arc_same_span: {
    title: 'Arcs over the very same time',
    about: 'They may be one period entered twice.',
  },
  new_arc: {
    title: 'Periods that could be arcs',
    about: 'These events lie close together and are in no arc.',
    says: ({ entities, count }) =>
      count !== undefined && count > entities.length ? `The first ${entities.length} of ${countNoun(count, 'event')}:` : '',
  },
}

/** The words for a kind of finding; the server's own for one this app doesn't know. */
export function wordsFor(kind: string): FindingWords {
  return WORDS[kind] ?? { title: 'Other findings', about: '', says: ({ message }) => message }
}

/** What was not checked for want of events, or an empty text. */
export function notJudgedText({ notJudged }: Pick<HistoryCheck, 'notJudged'>): string {
  const about = notJudged.flatMap(({ kind, count = 1 }) => {
    if (kind === 'long_gap') return ['whether a silence is long']
    if (kind === 'arc_uneven') return [`whether ${count === 1 ? 'an arc has' : `${count.toLocaleString()} arcs have`} a long empty stretch`]
    return []
  })
  return about.length === 0 ? '' : `There are too few events to say ${joinList(about)}.`
}

/** How long a stretch is, in the calendar's own years, months or days. */
export function spanText(start: string, end: string, calendar: GraphCalendar | null): string {
  const span = calendarSpan(toInstant(start), toInstant(end), calendar)
  if (!span) return ''
  if (span.years > 0) return `${span.years.toLocaleString()} ${span.years === 1 ? 'year' : 'years'}`
  if (span.months > 0) return countNoun(span.months, 'month')
  return span.days > 0 ? countNoun(span.days, 'day') : 'less than a day'
}

/** What one item says: its own words, and the stretch of time it is about. */
export function itemText(kind: string, item: FindingItem, calendar: GraphCalendar | null): string {
  const words = wordsFor(kind)
  const said = words.says?.(item, calendar) ?? ''
  const { start, end } = item
  if (!start || !end || words.bounded) return said
  // Over many years the day is no help, and is often no more than the year's first.
  const years = calendarSpan(toInstant(start), toInstant(end), calendar)?.years ?? 0
  const date = (value: string) => (years >= 10 ? historicalYear(value, calendar) : formatHistoricalDate(value, undefined, calendar))
  return [`${date(start)} to ${date(end)} (${spanText(start, end, calendar)}).`, said].filter(Boolean).join(' ')
}

/** An event's date, or an arc's start and end. */
export function refDate(ref: FindingRef, calendar: GraphCalendar | null): string {
  if (ref.type === 'arc') {
    return ref.start_time && ref.end_time ? formatHistoricalRange(ref.start_time, ref.end_time, undefined, calendar) : ''
  }
  return ref.timestamp ? formatEventDate({ timestamp: ref.timestamp, metadata: ref.metadata }, undefined, calendar) : ''
}

/** How a reference is named: never by its id, which means nothing to a person. */
export function refName(ref: FindingRef): string {
  if (ref.name) return ref.name
  if (ref.missing) return ref.type === 'arc' ? 'An arc that was deleted' : 'An event that was deleted'
  return ref.type === 'arc' ? 'An arc with no name' : 'An event with no description'
}

