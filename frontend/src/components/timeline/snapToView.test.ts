import { describe, expect, it } from 'vitest'
import { atLeast, pickMoment, stepOfView, withinHalfStep } from './snapToView'

const DAY = 86_400_000
const raw = new Date('1853-04-21T01:13:45.366Z')

// #179: a drag stored "1853-04-21T01:13:45.366Z" in a view of a century.
describe('a date picked by hand', () => {
  it('is as fine as the view can tell apart', () => {
    const inView = (days: number) => {
      const step = stepOfView(days * DAY, 728, null)
      const { date, precision } = pickMoment(raw, step, null)
      return `${date.toISOString()} ${precision}`
    }
    expect(inView(36525)).toBe('1853-01-01T00:00:00.000Z year')
    expect(inView(3650)).toBe('1853-05-01T00:00:00.000Z month')
    expect(inView(200)).toBe('1853-04-21T00:00:00.000Z day')
    expect(inView(4)).toBe('1853-04-21T01:00:00.000Z day')
  })

  it('is no finer than what is known of the event', () => {
    expect(atLeast({ unit: 'day', count: 1 }, 'year')).toEqual({ unit: 'year', count: 1 })
    expect(atLeast({ unit: 'year', count: 10 }, 'month')).toEqual({ unit: 'year', count: 10 })
    expect(atLeast({ unit: 'hour', count: 1 }, 'day')).toEqual({ unit: 'hour', count: 1 })
  })

  it('goes to a finer unit where a rule refuses the round one, and to the first where all are refused', () => {
    const year = { unit: 'year', count: 1 } as const
    const from = new Date('1853-02-01T00:00:00.000Z')
    expect(pickMoment(raw, year, null, { refused: (date) => date < from })).toEqual({ date: new Date('1853-05-01T00:00:00.000Z'), precision: 'month' })
    expect(pickMoment(raw, year, null, { refused: () => true }).date.toISOString()).toBe('1853-01-01T00:00:00.000Z')
  })

  it('ends a span with the unit it closes', () => {
    expect(pickMoment(raw, { unit: 'year', count: 1 }, null, { end: true }).date.toISOString()).toBe('1852-12-31T23:59:59.999Z')
  })

  it('knows a move too small to mean one', () => {
    const step = { unit: 'year', count: 1 } as const
    expect(withinHalfStep(raw, new Date(raw.getTime() + 100 * DAY), step, null)).toBe(true)
    expect(withinHalfStep(raw, new Date(raw.getTime() + 200 * DAY), step, null)).toBe(false)
  })
})
