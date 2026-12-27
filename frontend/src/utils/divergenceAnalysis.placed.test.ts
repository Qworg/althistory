import { describe, expect, it } from 'vitest'
import { type WorldCalendarSet, readWorldTimestamp } from '@althistory/calendar'
import type { Event } from '@/types'
import { analyzeEventDivergence, calendarOfItem, counterfactualPlaces } from './divergenceAnalysis'

const world = (dayLength: number): WorldCalendarSet => ({
  version: 2,
  dayLength,
  primary: 'vael',
  calendars: [{ id: 'vael', name: 'the Reckoning', parts: ['Lowtide', 'Greywater', 'Thaw'].map((name) => ({ name, days: 30 })), epoch: 0, eras: [{ label: 'AR', from: 1 }] }],
})
const LONG = world(108_000)
const SHORT = world(86_400)
const event = (id: string, set: WorldCalendarSet, date: string): Event =>
  ({ id, description: id, actor: 'a', target: 'b', timestamp: readWorldTimestamp(set, date)!.iso, created_at: '', updated_at: '', metadata: {} }) as Event

/** A branch given another calendar, its dates kept as written: each of its moments is another one (#177, L1). */
describe('the order of two graphs whose calendars differ', () => {
  const calendars = { baseline: LONG, counterfactual: SHORT }
  const baseline = [event('rise', LONG, 'Thaw 4, 100 AR'), event('flood', LONG, 'Thaw 4, 110 AR'), event('fall', LONG, 'Thaw 4, 120 AR')]
  const branch = [event('rise', SHORT, 'Thaw 4, 100 AR'), event('flood', SHORT, 'Thaw 4, 110 AR'), event('fire', SHORT, 'Thaw 4, 115 AR')]

  it('puts the branch’s events where the baseline writes their dates', () => {
    expect(counterfactualPlaces(baseline, branch, calendars)?.get('fire')).toBe(event('fire', LONG, 'Thaw 4, 115 AR').timestamp)
    expect(counterfactualPlaces(baseline, branch, { baseline: LONG, counterfactual: LONG })).toBeNull()
  })

  it('lists them, and finds where the graphs part, by those places', () => {
    // By their own moments the branch's fire (115 short years) comes before the baseline's rise in year 100.
    const { items, metrics } = analyzeEventDivergence(baseline, branch, calendars)
    expect(items.map(({ id }) => id)).toEqual(['rise', 'flood', 'fire', 'fall'])
    expect(metrics.pointOfDivergence).toMatchObject({ timestamp: event('fire', SHORT, 'Thaw 4, 115 AR').timestamp })
    // A date both have is written by the calendar its moment is of, not in stored years.
    expect(calendarOfItem(items[0]!, calendars)).toEqual(SHORT)
    expect(calendarOfItem(items[3]!, calendars)).toEqual(LONG)
    expect(calendarOfItem({ status: 'shared' }, calendars)).toBeNull()
  })
})
