import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import * as arb from '../test/arbitraries'
import { MAX_TIME } from '../test/arbitraries'
import * as warb from '../test/worldArbitraries'
import { axisOf, compareInstants } from '../time'
import { daysInMonth } from '../gregorian'
import { calendarIn, dateAt, partLengths, yearBefore, yearBeforeIn } from './index'

describe('a year before, in the Gregorian calendar', () => {
  it('is the same month, day and time of day a year earlier, the day cut to the month', () => {
    fc.assert(
      fc.property(arb.instant, (date) => {
        const back = yearBefore(date, null)
        fc.pre(!Number.isNaN(back.getTime()))
        const year = date.getUTCFullYear() - 1
        expect(back.getUTCFullYear()).toBe(year)
        expect(back.getUTCMonth()).toBe(date.getUTCMonth())
        expect(back.getUTCDate()).toBe(Math.min(date.getUTCDate(), daysInMonth(year, date.getUTCMonth() + 1)))
        const msOfDay = (d: Date) => ((d.getTime() % 86_400_000) + 86_400_000) % 86_400_000
        expect(msOfDay(back)).toBe(msOfDay(date))
        expect(compareInstants(back, date)).toBe(-1)
      }),
      arb.runs(3000)
    )
  })

  it('takes the 29th of February back to the 28th', () => {
    expect(yearBefore(new Date('2024-02-29T12:00:00.007Z'), null).toISOString()).toBe('2023-02-28T12:00:00.007Z')
    expect(yearBefore(new Date('1871-03-18T00:00:00Z'), null).toISOString()).toBe('1870-03-18T00:00:00.000Z')
  })

  it('is an invalid Date for an invalid one', () => {
    expect(Number.isNaN(yearBefore(new Date(NaN), null).getTime())).toBe(true)
  })
})

describe('a year before, in any world calendar', () => {
  it('is the year before, in the same month where that month has days, at the same time of day, and earlier', () => {
    fc.assert(
      fc.property(warb.calendarSet, fc.integer({ min: -1e13, max: 1e13 }), (set, ms) => {
        const calendar = calendarIn(set)
        const position = BigInt(ms)
        const back = yearBeforeIn(calendar, position)
        fc.pre(back !== null && Math.abs(Number(back)) <= MAX_TIME)
        const was = dateAt(calendar, position)
        const now = dateAt(calendar, back!)
        expect(now.year).toBe(was.year - 1)
        expect([now.hour, now.minute, now.second]).toEqual([was.hour, was.minute, was.second])
        expect(back! < position).toBe(true)
        const length = partLengths(calendar, was.year - 1)[was.part]!
        if (length > 0) {
          expect(now.part).toBe(was.part)
          expect(now.day).toBe(Math.min(was.day, length))
        }
      }),
      arb.runs(500)
    )
  })

  it('steps a moment of a Date in the set’s primary calendar', () => {
    fc.assert(
      fc.property(warb.calendarSet, arb.instant, (set, date) => {
        const back = yearBefore(date, set)
        fc.pre(!Number.isNaN(back.getTime()))
        const calendar = calendarIn(set)
        expect(dateAt(calendar, axisOf(back)!).year).toBe(dateAt(calendar, axisOf(date)!).year - 1)
      }),
      arb.runs(300)
    )
  })
})
