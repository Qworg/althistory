import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import * as arb from '../test/arbitraries'
import * as warb from '../test/worldArbitraries'
import { isoOfAxisTime, axisTimeOfIso } from '../time'
import {
  type SnapStep,
  calendarIn,
  coarserStep,
  dateAt,
  eraOf,
  finerStep,
  meanUnitMs,
  positionOf,
  precisionOfStep,
  primaryCalendar,
  snapStepFor,
  snapToStep,
  spanAroundDate,
} from './index'

const DAY = 86_400_000
const at = (iso: string) => axisTimeOfIso(iso)!
const snapped = (iso: string, step: SnapStep) => isoOfAxisTime(snapToStep(primaryCalendar(null), at(iso), step))
const step = fc.constantFrom<SnapStep>(
  { unit: 'second', count: 1 },
  { unit: 'minute', count: 1 },
  { unit: 'hour', count: 1 },
  { unit: 'day', count: 1 },
  { unit: 'month', count: 1 },
  { unit: 'year', count: 1 },
  { unit: 'year', count: 10 },
  { unit: 'year', count: 1000 }
)

describe('snapping in the Gregorian calendar', () => {
  it('goes to the nearest year, month, day or hour', () => {
    expect(snapped('1853-04-21T01:13:45.366Z', { unit: 'year', count: 1 })).toBe('1853-01-01T00:00:00.000Z')
    expect(snapped('1853-10-21T01:13:45.366Z', { unit: 'year', count: 1 })).toBe('1854-01-01T00:00:00.000Z')
    expect(snapped('1853-04-21T01:13:45.366Z', { unit: 'month', count: 1 })).toBe('1853-05-01T00:00:00.000Z')
    expect(snapped('1853-12-21T01:13:45.366Z', { unit: 'month', count: 1 })).toBe('1854-01-01T00:00:00.000Z')
    expect(snapped('1853-04-21T01:13:45.366Z', { unit: 'day', count: 1 })).toBe('1853-04-21T00:00:00.000Z')
    expect(snapped('1853-04-21T01:13:45.366Z', { unit: 'hour', count: 1 })).toBe('1853-04-21T01:00:00.000Z')
  })

  it('rounds years as they are written, before and after 1 CE', () => {
    expect(snapped('1853-04-21T00:00:00.000Z', { unit: 'year', count: 10 })).toBe('1850-01-01T00:00:00.000Z')
    // 44 BCE is year -43: the nearest ten is 40 BCE, year -39.
    expect(snapped('-000043-03-15T00:00:00.000Z', { unit: 'year', count: 10 })).toBe('-000039-01-01T00:00:00.000Z')
    expect(snapped('0002-03-15T00:00:00.000Z', { unit: 'year', count: 10 })).toBe('0001-01-01T00:00:00.000Z')
  })

  it('picks the finest unit a stretch of time holds', () => {
    const calendar = primaryCalendar(null)
    expect(snapStepFor(calendar, 32 * DAY)).toEqual({ unit: 'year', count: 1 })
    expect(snapStepFor(calendar, 2 * DAY)).toEqual({ unit: 'month', count: 1 })
    expect(snapStepFor(calendar, DAY / 2)).toEqual({ unit: 'day', count: 1 })
    expect(snapStepFor(calendar, 1000 * 366 * DAY)).toEqual({ unit: 'year', count: 10_000 })
  })
})

describe('snapping in any calendar', () => {
  it("stops at the next era's first year instead of rounding past it", () => {
    const calendar = calendarIn({
      version: 2,
      dayLength: 86_400,
      calendars: [
        { id: 'w', name: 'W', parts: [{ name: 'Only', days: 10 }], leapRules: [], epoch: 0, eras: [{ label: 'Old', from: -315 }, { label: 'New', from: 1 }], notation: {} },
      ],
      primary: 'w',
    })
    const year = (n: number) => positionOf(calendar, { year: n, part: 0, day: 1, hour: 0, minute: 0, second: 0 })!
    // Old 315 is line year -1; Old 320 would be New 4, which is not a round year.
    expect(snapToStep(calendar, year(-1), { unit: 'year', count: 10 })).toBe(year(1))
    expect(snapToStep(calendar, year(1), { unit: 'year', count: 10 })).toBe(year(1))
  })

  it('lands on the grid, no further than the step, and stays there', () => {
    fc.assert(
      fc.property(warb.calendarSet, fc.integer({ min: -1e14, max: 1e14 }), step, (set, ms, chosen) => {
        const calendar = calendarIn(set)
        const position = BigInt(ms)
        const moved = snapToStep(calendar, position, chosen)
        expect(snapToStep(calendar, moved, chosen)).toBe(moved)
        const date = dateAt(calendar, moved)
        const { count } = eraOf(calendar.definition, date.year)
        if (chosen.unit === 'year') {
          expect([date.part, date.day, date.hour, date.minute, date.second]).toEqual([0, 1, 0, 0, 0])
          if (chosen.count === 1) expect(Math.abs(date.year - dateAt(calendar, position).year)).toBeLessThanOrEqual(1)
        } else if (chosen.unit === 'month') {
          expect([date.day, date.hour, date.minute, date.second]).toEqual([1, 0, 0, 0])
        } else if (chosen.unit === 'day') {
          expect([date.hour, date.minute, date.second]).toEqual([0, 0, 0])
          expect(Number(moved > position ? moved - position : position - moved)).toBeLessThanOrEqual(calendar.dayMs / 2)
        }
        expect(count).toBeGreaterThanOrEqual(1)
      }),
      arb.runs(1000)
    )
  })

  it('refines a step down to a day, and keeps the coarser of two', () => {
    fc.assert(
      fc.property(warb.calendarSet, fc.integer({ min: 1, max: 1e15 }), step, (set, ms, other) => {
        const calendar = calendarIn(set)
        const chosen = snapStepFor(calendar, ms)
        const coarser = coarserStep(chosen, other)
        expect([chosen, other]).toContainEqual(coarser)
        expect(meanUnitMs(calendar, chosen.unit) * chosen.count).toBeGreaterThanOrEqual(Math.min(ms, meanUnitMs(calendar, 'year') * 1e9))
        let finer: SnapStep | null = coarser
        for (let i = 0; finer && i < 20; i++) finer = finerStep(finer)
        expect(finer).toBeNull()
        expect(['year', 'month', 'day']).toContain(precisionOfStep(coarser))
      }),
      arb.runs(500)
    )
  })
})

describe('the time shown around a date alone', () => {
  it('is years for a year and about a year for anything closer', () => {
    const calendar = primaryCalendar(null)
    expect(spanAroundDate(calendar, 'year') / (365.2425 * DAY)).toBeCloseTo(5)
    expect(spanAroundDate(calendar, 'month') / (365.2425 * DAY)).toBeCloseTo(0.5)
    expect(spanAroundDate(calendar, 'day')).toBe(spanAroundDate(calendar, 'month'))
  })
})
