import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import * as arb from '../test/arbitraries'
import { MAX_TIME } from '../test/arbitraries'
import * as warb from '../test/worldArbitraries'
import { axisOf, axisTimeOfIso, compareInstants, instantOfAxisTime } from '../time'
import { daysInMonth } from '../gregorian'
import {
  type CompiledCalendar,
  addCalendarStep,
  addCalendarStepIn,
  calendarIn,
  calendarSpan,
  calendarSpanIn,
  compileCalendar,
  elapsedYears,
  elapsedYearsIn,
  dateAt,
  partLengths,
  yearBefore,
  yearBeforeIn,
} from './index'
import { gregorianDefinition, legacyCalendarSet } from './legacy'

const gregorianCalendar = compileCalendar(gregorianDefinition({}), 86_400)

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

describe('a span in a calendar', () => {
  /** The span's defining rule: the most whole months that fit, then the whole days left. */
  function holds(calendar: CompiledCalendar, from: bigint, to: bigint) {
    const span = calendarSpanIn(calendar, from, to)
    expect(span).not.toBeNull()
    const perYear = calendar.definition.parts.filter((part) => !part.intercalary).length
    const { years, months, days } = span!
    expect(years).toBeGreaterThanOrEqual(0)
    expect(months).toBeGreaterThanOrEqual(0)
    expect(months).toBeLessThan(perYear)
    expect(days).toBeGreaterThanOrEqual(0)
    const count = years * perYear + months
    const reached = addCalendarStepIn(calendar, from, { unit: 'month', count })
    expect(reached).not.toBeNull()
    expect(reached! <= to).toBe(true)
    const next = addCalendarStepIn(calendar, from, { unit: 'month', count: count + 1 })
    if (next !== null) expect(next > to).toBe(true)
    const day = BigInt(calendar.dayMs)
    expect(reached! + BigInt(days) * day <= to).toBe(true)
    expect(reached! + BigInt(days + 1) * day > to).toBe(true)
  }

  it('is the most whole months that fit, as years and months, then whole days, in any world calendar', () => {
    fc.assert(
      fc.property(warb.calendarSet, fc.integer({ min: -1e13, max: 1e13 }), fc.integer({ min: 0, max: 1e12 }), (set, ms, apart) => {
        holds(calendarIn(set), BigInt(ms), BigInt(ms) + BigInt(apart))
      }),
      arb.runs(500)
    )
  })

  it('is the same rule in the Gregorian calendar, across the whole axis', () => {
    fc.assert(
      fc.property(arb.axisTime, arb.axisTime, (a, b) => {
        const [from, to] = a <= b ? [a, b] : [b, a]
        holds(gregorianCalendar, from, to)
      }),
      arb.runs(1000)
    )
  })

  it('counts Gregorian years by the calendar, not as 365 days', () => {
    const at = (iso: string) => instantOfAxisTime(axisTimeOfIso(iso)!)!
    expect(calendarSpan(at('2020-01-01T00:00:00.000Z'), at('2024-01-01T00:00:00.000Z'), null)).toEqual({ years: 4, months: 0, days: 0 })
    expect(calendarSpan(at('2024-01-31T00:00:00.000Z'), at('2024-03-01T00:00:00.000Z'), null)).toEqual({ years: 0, months: 1, days: 1 })
    // 365-day years made this "800531y 11m".
    expect(calendarSpan(at('-400000-01-01T00:00:00.000Z'), at('+400000-06-01T00:00:00.000Z'), null)).toEqual({ years: 800000, months: 5, days: 0 })
    expect(calendarSpan(at('1843-11-20T12:00:00.000Z'), at('1843-11-21T11:59:59.000Z'), null)).toEqual({ years: 0, months: 0, days: 0 })
  })

  it('is null when the end is before the start, or a Date is invalid', () => {
    expect(calendarSpan(new Date(1000), new Date(0), null)).toBeNull()
    expect(calendarSpan(new Date(NaN), new Date(0), null)).toBeNull()
  })

  it("counts a world's years in the world's own calendar", () => {
    const set = legacyCalendarSet({ epochYear: 1000, eraLabel: 'AR' })
    expect(calendarSpan(new Date('1311-07-04T00:00:00.000Z'), new Date('1315-07-04T00:00:00.000Z'), set)?.years).toBe(4)
  })
})

describe('years elapsed in a calendar', () => {
  /** Whole years by the year step, and the part of the next one passed. */
  function holds(calendar: CompiledCalendar, from: bigint, to: bigint) {
    const elapsed = elapsedYearsIn(calendar, from, to)
    expect(elapsed).not.toBeNull()
    const { years: whole, fraction } = elapsed!
    expect(Number.isInteger(whole) && whole >= 0).toBe(true)
    const base = addCalendarStepIn(calendar, from, { unit: 'year', count: whole })
    expect(base).not.toBeNull()
    expect(base! <= to).toBe(true)
    const next = addCalendarStepIn(calendar, from, { unit: 'year', count: whole + 1 })
    if (next === null) return
    expect(next > to).toBe(true)
    expect(fraction).toBeGreaterThanOrEqual(0)
    expect(fraction).toBeLessThan(1)
    // The part of the year passed, to within rounding of the quotient.
    expect(Math.abs(fraction - Number(to - base!) / Number(next - base!))).toBeLessThanOrEqual(Number.EPSILON)
  }

  it('is the whole years that fit, and the part of the next one, in any world calendar', () => {
    fc.assert(
      fc.property(warb.calendarSet, fc.integer({ min: -1e13, max: 1e13 }), fc.integer({ min: 0, max: 1e12 }), (set, ms, apart) => {
        holds(calendarIn(set), BigInt(ms), BigInt(ms) + BigInt(apart))
      }),
      arb.runs(500)
    )
  })

  it('is the same rule in the Gregorian calendar, across the whole axis', () => {
    fc.assert(
      fc.property(arb.axisTime, arb.axisTime, (a, b) => {
        const [from, to] = a <= b ? [a, b] : [b, a]
        holds(gregorianCalendar, from, to)
      }),
      arb.runs(1000)
    )
  })

  it('counts calendar years, not 365.25 days', () => {
    const at = (iso: string) => instantOfAxisTime(axisTimeOfIso(iso)!)!
    expect(elapsedYears(at('2020-01-01T00:00:00.000Z'), at('2024-01-01T00:00:00.000Z'), null)).toBe(4)
    expect(elapsedYears(at('2023-01-01T00:00:00.000Z'), at('2023-07-02T12:00:00.000Z'), null)).toBeCloseTo(182.5 / 365, 12)
    expect(elapsedYears(at('-400000-01-01T00:00:00.000Z'), at('+400000-01-01T00:00:00.000Z'), null)).toBe(800000)
    expect(elapsedYears(new Date(1000), new Date(0), null)).toBeNull()
  })
})
