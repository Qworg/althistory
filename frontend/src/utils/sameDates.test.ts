import { describe, expect, it } from 'vitest'
import { type WorldCalendarSet, readWorldTimestamp, toAxisTime } from '@althistory/calendar'
import type { Arc, Event } from '@/types'
import { analyzeArcDivergence, analyzeEventDivergence } from './divergenceAnalysis'
import { alignCounts, alignDates } from './sameDates'

/** The same months in days of 30 or of 24 hours: a date names another moment in each. */
const world = (dayLength: number): WorldCalendarSet => ({
  version: 2,
  dayLength,
  primary: 'vael',
  calendars: [
    {
      id: 'vael',
      name: 'the Reckoning',
      parts: ['Lowtide', 'Greywater', 'Thaw'].map((name) => ({ name, days: 30 })),
      epoch: 0,
      eras: [{ label: 'AR', from: 1 }],
    },
  ],
})
const LONG = world(108_000)
const SHORT = world(86_400)

const event = (id: string, set: WorldCalendarSet, date: string): Event => {
  const read = readWorldTimestamp(set, date)!
  const metadata = read.precision === 'day' ? {} : { datePrecision: read.precision, dateCalendar: read.calendar }
  return { id, description: id, actor: 'a', target: 'b', timestamp: read.iso, created_at: '', updated_at: '', metadata }
}
const history = (set: WorldCalendarSet, flood = 'Thaw 4, 312 AR'): Event[] => [
  event('rise', set, 'Lowtide 4, 312 AR'),
  event('flood', set, flood),
  event('census', set, '320 AR'),
]

describe('two graphs with different calendars', () => {
  const calendars = { baseline: LONG, counterfactual: SHORT }

  it('are the same where each writes the same dates (kept as written)', () => {
    const { items, metrics } = analyzeEventDivergence(history(LONG), history(SHORT), calendars)
    expect(items.map(({ status }) => status)).toEqual(['shared', 'shared', 'shared'])
    expect(metrics.pointOfDivergence).toBeNull()
  })

  it('are the same where the moments are (kept in place)', () => {
    expect(analyzeEventDivergence(history(LONG), history(LONG), calendars).metrics.modifiedEventsCount).toBe(0)
  })

  it('differ where a date was changed', () => {
    const { items } = analyzeEventDivergence(history(LONG), history(SHORT, 'Thaw 9, 312 AR'), calendars)
    expect(items.filter(({ status }) => status === 'modified').map(({ id, changes }) => [id, changes?.map(({ field }) => field)])).toEqual([
      ['flood', ['timestamp']],
    ])
  })

  it('compares by the sets as stored, whichever calendar the viewer picked', () => {
    const second = (set: WorldCalendarSet): WorldCalendarSet => ({
      ...set,
      calendars: [...set.calendars, { ...set.calendars[0]!, id: 'court', name: 'the Court', epoch: 7, eras: [{ label: 'YC', from: 1 }] }],
    })
    const stored = { baseline: second(LONG), counterfactual: second(SHORT) }
    const seen = { baseline: { ...stored.baseline, primary: 'court' }, counterfactual: { ...stored.counterfactual, primary: 'court' }, stored }
    expect(analyzeEventDivergence(history(stored.baseline), history(stored.counterfactual), seen).metrics.modifiedEventsCount).toBe(0)
  })

  it('compares the two ends of an arc the same way', () => {
    const arc = (set: WorldCalendarSet, end: string) =>
      ({
        id: 'age',
        name: 'The Age of Salt',
        description: '',
        level: 0,
        start_time: readWorldTimestamp(set, '300 AR')!.iso,
        end_time: readWorldTimestamp(set, end, 'end')!.iso,
      }) as unknown as Arc
    const status = (end: string) => analyzeArcDivergence([arc(LONG, 'Thaw 10, 312 AR')], [arc(SHORT, end)], calendars)[0]
    expect(status('Thaw 10, 312 AR')?.status).toBe('shared')
    expect(status('Thaw 11, 312 AR')?.changes?.map(({ field }) => field)).toEqual(['end_time'])
  })
})

describe('alignDates', () => {
  const times = (events: readonly Event[]) => events.map(({ timestamp }) => timestamp)

  it('places events where the other calendar writes their dates, one with no counterpart too', () => {
    const removed = event('gone', LONG, 'Greywater 2, 315 AR')
    const placed = alignDates([...history(LONG), removed], LONG, history(SHORT), SHORT)
    expect(times(placed)).toEqual(times([...history(SHORT), event('gone', SHORT, 'Greywater 2, 315 AR')]))
  })

  it('leaves them where they are when the moments were kept, or a calendar is missing', () => {
    expect(alignDates(history(LONG), LONG, history(LONG), SHORT)).toEqual(history(LONG))
    expect(alignDates(history(LONG), LONG, history(SHORT), null)).toEqual(history(LONG))
    expect(alignDates(history(LONG), undefined, history(SHORT), SHORT)).toEqual(history(LONG))
  })
})

describe('alignCounts', () => {
  const at = (set: WorldCalendarSet, date: string) => readWorldTimestamp(set, date)!.iso
  /** Ten years from 310 AR in two halves, of which the first event of each is loaded. */
  const DATES = ['Lowtide 1, 310 AR', 'Lowtide 1, 315 AR']
  const loaded = (set: WorldCalendarSet) => DATES.map((date, i) => event(`e${i}`, set, date))
  const counts = {
    total: 12,
    first: at(LONG, DATES[0]!),
    last: at(LONG, 'Thaw 30, 319 AR'),
    periods: [
      { start: at(LONG, DATES[0]!), end: at(LONG, DATES[1]!), count: 5 },
      { start: at(LONG, DATES[1]!), end: at(LONG, 'Lowtide 1, 320 AR'), count: 7 },
    ],
  }

  it('lays the stretches where the other calendar writes their dates', () => {
    const events = loaded(LONG)
    const placed = alignDates(events, LONG, loaded(SHORT), SHORT)
    expect(alignCounts(counts, events, placed, LONG, SHORT)).toEqual({
      total: 12,
      first: at(SHORT, DATES[0]!),
      last: at(SHORT, 'Thaw 30, 319 AR'),
      periods: [
        { start: at(SHORT, DATES[0]!), end: at(SHORT, DATES[1]!), count: 5 },
        { start: at(SHORT, DATES[1]!), end: at(SHORT, 'Lowtide 1, 320 AR'), count: 7 },
      ],
    })
    expect(toAxisTime(at(SHORT, DATES[1]!))).not.toBe(toAxisTime(at(LONG, DATES[1]!)))
  })

  it('leaves them where the events are left', () => {
    const events = loaded(LONG)
    expect(alignCounts(counts, events, alignDates(events, LONG, events, SHORT), LONG, SHORT)).toBe(counts)
  })
})
