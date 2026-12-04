import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import * as arb from '../test/arbitraries'
import { MAX_TIME } from '../test/arbitraries'
import * as warb from '../test/worldArbitraries'
import { axisOf, compareInstants } from '../time'
import { daysInMonth } from '../gregorian'
import { addCalendarStep, addCalendarStepIn, calendarIn, dateAt, partLengths, yearBefore, yearBeforeIn } from './index'
import { legacyCalendarSet } from './legacy'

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
        expect(now.part).toBe(was.part)
        expect(now.day).toBe(Math.min(was.day, length))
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

describe('a step of months or years, in the Gregorian calendar', () => {
  it('lands on the same day of the month, cut to the month, at the same time of day', () => {
    expect(addCalendarStep(new Date('2024-01-31T12:00:00.007Z'), null, { unit: 'month', count: 1 }).toISOString()).toBe('2024-02-29T12:00:00.007Z')
    expect(addCalendarStep(new Date('2023-11-15T00:00:00Z'), null, { unit: 'month', count: 3 }).toISOString()).toBe('2024-02-15T00:00:00.000Z')
    expect(addCalendarStep(new Date('2024-02-29T00:00:00Z'), null, { unit: 'year', count: 1 }).toISOString()).toBe('2025-02-28T00:00:00.000Z')
    expect(addCalendarStep(new Date('1871-03-18T00:00:00Z'), null, { unit: 'month', count: -3 }).toISOString()).toBe('1870-12-18T00:00:00.000Z')
  })

  it('takes twelve months where it takes a year, and a negative year back to the year before', () => {
    fc.assert(
      fc.property(arb.instant, (date) => {
        const months = addCalendarStep(date, null, { unit: 'month', count: 12 })
        const year = addCalendarStep(date, null, { unit: 'year', count: 1 })
        fc.pre(!Number.isNaN(months.getTime()) && !Number.isNaN(year.getTime()))
        expect(compareInstants(months, year)).toBe(0)
        expect(compareInstants(year, date)).toBe(1)
        const back = addCalendarStep(date, null, { unit: 'year', count: -1 })
        fc.pre(!Number.isNaN(back.getTime()))
        expect(compareInstants(back, yearBefore(date, null))).toBe(0)
      }),
      arb.runs(3000)
    )
  })

  it('is an invalid Date for an invalid one, or a count that is not whole', () => {
    expect(Number.isNaN(addCalendarStep(new Date(NaN), null, { unit: 'month', count: 1 }).getTime())).toBe(true)
    expect(Number.isNaN(addCalendarStep(new Date(0), null, { unit: 'month', count: 1.5 }).getTime())).toBe(true)
  })
})

describe('a step of months or years, in any world calendar', () => {
  it("moves by the calendar's own months and years, keeping the day where the month has it and the time of day", () => {
    fc.assert(
      fc.property(
        warb.calendarSet,
        fc.integer({ min: -1e13, max: 1e13 }),
        fc.constantFrom<'year' | 'month'>('year', 'month'),
        fc.integer({ min: -30, max: 30 }),
        (set, ms, unit, count) => {
          const calendar = calendarIn(set)
          const position = BigInt(ms)
          const moved = addCalendarStepIn(calendar, position, { unit, count })
          fc.pre(moved !== null && Math.abs(Number(moved)) <= MAX_TIME)
          const was = dateAt(calendar, position)
          const now = dateAt(calendar, moved!)
          expect([now.hour, now.minute, now.second]).toEqual([was.hour, was.minute, was.second])
          expect(now.day).toBe(Math.min(was.day, partLengths(calendar, now.year)[now.part]!))
          if (count > 0) expect(moved! > position).toBe(true)
          if (count < 0) expect(moved! < position).toBe(true)
          const parts = calendar.definition.parts
          if (unit === 'year') {
            expect([now.year, now.part]).toEqual([was.year + count, was.part])
          } else {
            // A month, never a festival period, `count` months on from the month the moment counts from.
            expect(parts[now.part]!.intercalary ?? false).toBe(false)
            const months = parts.flatMap((part, index) => (part.intercalary ? [] : [index]))
            const before = months.filter((index) => index <= was.part).length - 1
            const from = before < 0 ? (was.year - 1) * months.length + months.length - 1 : was.year * months.length + before
            expect(now.year * months.length + months.indexOf(now.part)).toBe(from + count)
          }
        }
      ),
      arb.runs(500)
    )
  })

  it("steps a Date in the set's primary calendar, its own year and not Earth's", () => {
    const set = legacyCalendarSet({ epochYear: 1000, eraLabel: 'AR' })
    const from = new Date('1311-07-04T00:00:00Z')
    const on = addCalendarStep(from, set, { unit: 'year', count: 2 })
    expect(dateAt(calendarIn(set), axisOf(on)!).year).toBe(dateAt(calendarIn(set), axisOf(from)!).year + 2)
  })
})
