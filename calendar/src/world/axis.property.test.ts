import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import * as arb from '../test/arbitraries'
import { MAX_TIME } from '../test/arbitraries'
import * as warb from '../test/worldArbitraries'
import { calendarIn, compileCalendar, dateAt, formatWorldFields, gregorianDefinition, gregorianTicks, positionOf, worldBound, worldBoundExamples, worldTicks } from './index'

/** A domain as a timeline shows one: milliseconds to tens of thousands of years wide. */
const domain = fc
  .tuple(
    fc.integer({ min: -1e14, max: 1e14 }),
    fc.constantFrom(10, 1e3, 1e4, 6e4, 3.6e6, 8.64e7, 3e9, 3e10, 3e11, 3e12, 3e13, 3e14),
    fc.double({ min: 0.1, max: 10, noNaN: true })
  )
  .map(([start, scale, factor]) => [start, Math.min(MAX_TIME, start + Math.max(1, Math.round(scale * factor)))] as [number, number])

describe('a timeline in any world calendar (Req 17)', () => {
  it('puts at most the ticks asked for inside the domain, in order, on round units, each labelled differently', () => {
    fc.assert(
      fc.property(warb.calendarSet, domain, fc.integer({ min: 2, max: 12 }), (set, [lo, hi], maxTicks) => {
        const calendar = calendarIn(set)
        const ticks = worldTicks(calendar, [lo, hi], maxTicks)
        expect(ticks.length).toBeLessThanOrEqual(maxTicks)
        const minute = calendar.dayMs / (calendar.time.hoursPerDay * calendar.time.minutesPerHour)
        const second = calendar.dayMs / calendar.secondsPerDay
        for (const [index, tick] of ticks.entries()) {
          expect(tick.position).toBeGreaterThanOrEqual(lo)
          expect(tick.position).toBeLessThanOrEqual(hi)
          if (index > 0) expect(tick.position).toBeGreaterThan(ticks[index - 1]!.position)
          // On a boundary: the first millisecond of a second, one that starts a
          // minute unless the domain is a few minutes wide; a whole millisecond
          // only in a domain a few seconds wide.
          const date = dateAt(calendar, tick.position)
          if (hi - lo >= (maxTicks + 1) * minute) expect(date.second).toBe(0)
          if (hi - lo >= (maxTicks + 1) * second) expect(positionOf(calendar, date)).toBe(BigInt(tick.position))
        }
        expect(new Set(ticks.map((tick) => tick.label)).size).toBe(ticks.length)
        // Every domain has a tick, however narrow (#118: below two minutes there were none, or the year's).
        expect(ticks.length).toBeGreaterThanOrEqual(1)
      }),
      arb.runs(1500)
    )
  })
})

describe('a filter bound in a world calendar (Req 15)', () => {
  it('names, at its precision, the period that holds the date it was written from', () => {
    fc.assert(
      fc.property(warb.calendarSet, fc.integer({ min: -1e13, max: 1e13 }), fc.constantFrom('day', 'month', 'year') as fc.Arbitrary<'day' | 'month' | 'year'>, (set, p, precision) => {
        const calendar = calendarIn(set)
        const text = formatWorldFields(calendar, dateAt(calendar, p), precision)
        const start = worldBound(set, text, 'start')
        const end = worldBound(set, text, 'end')
        expect(start.ok && end.ok, text).toBe(true)
        if (!start.ok || !end.ok) return
        expect(start.precision).toBe(precision)
        expect(start.position).toBeLessThanOrEqual(BigInt(p))
        expect(BigInt(p)).toBeLessThanOrEqual(end.position)
        // The end is the last millisecond: one more is the next period.
        expect(formatWorldFields(calendar, dateAt(calendar, end.position), precision)).toBe(text)
        expect(formatWorldFields(calendar, dateAt(calendar, end.position + 1n), precision)).not.toBe(text)
      }),
      arb.runs(2000)
    )
  })

  it('gives examples for a hint that read as bounds at their precision', () => {
    fc.assert(
      fc.property(warb.calendarSet, (set) => {
        const examples = worldBoundExamples(set)
        for (const precision of ['year', 'month', 'day'] as const) {
          const read = worldBound(set, examples[precision], 'start')
          expect(read.ok, examples[precision]).toBe(true)
          if (read.ok) expect(read.precision).toBe(precision)
        }
      }),
      arb.runs(500)
    )
  })

  it('fills the room in a day divided very finely, and quickly', () => {
    const set = {
      version: 2 as const,
      dayLength: 86_400,
      primary: 'fine',
      calendars: [{ id: 'fine', name: 'Fine', parts: [{ name: 'Qaa', days: 10 }], epoch: 0, time: { hoursPerDay: 1000, minutesPerHour: 1000, secondsPerMinute: 1 } }],
    }
    const calendar = calendarIn(set)
    const day = worldTicks(calendar, [0, calendar.dayMs], 10)
    expect(day.length).toBeGreaterThanOrEqual(5)
    expect(day.length).toBeLessThanOrEqual(10)
    const started = performance.now()
    worldTicks(calendar, [calendar.dayMs * 3, calendar.dayMs * 3 + 1000], 10)
    expect(performance.now() - started).toBeLessThan(100)
  })

  it("keeps Earth's even steps in a Gregorian-shaped calendar", () => {
    const calendar = compileCalendar(gregorianDefinition({ eraLabel: 'AR' }), 86_400)
    const at = (iso: string) => Date.parse(iso)
    const labels = (from: string, to: string, max: number) => worldTicks(calendar, [at(from), at(to)], max).map((tick) => tick.label)
    expect(labels('2020-01-01T00:00:00Z', '2020-01-01T01:50:00Z', 4)).toEqual(['Jan 1, 2020 AR', '00:30', '01:00', '01:30'])
    expect(labels('2020-01-01T00:00:00Z', '2020-01-02T12:00:00Z', 3)).toEqual(['Jan 1, 2020 AR', 'Jan 2, 2020 AR'])
    expect(labels('2020-01-01T00:00:00Z', '2021-11-30T00:00:00Z', 5)).toEqual(['Jan 2020 AR', 'Jul 2020 AR', 'Jan 2021 AR', 'Jul 2021 AR'])
  })

  it('ticks a span under two minutes in seconds, and one under a second in milliseconds (#118)', () => {
    const calendar = compileCalendar(gregorianDefinition({ eraLabel: 'AR' }), 86_400)
    const at = (iso: string) => Date.parse(iso)
    const labels = (from: string, to: string, max: number) => worldTicks(calendar, [at(from), at(to)], max).map((tick) => tick.label)
    // Was one tick, the day's, or none at all.
    expect(labels('2020-01-01T00:00:00Z', '2020-01-01T00:00:30Z', 5)).toEqual(['Jan 1, 2020 AR', '00:00:10', '00:00:20', '00:00:30'])
    expect(labels('2020-01-01T00:00:05Z', '2020-01-01T00:00:50Z', 5)).toEqual(['00:00:10', '00:00:20', '00:00:30', '00:00:40', '00:00:50'])
    expect(labels('2020-01-01T12:00:00.100Z', '2020-01-01T12:00:00.900Z', 5)).toEqual(['12:00:00.200', '12:00:00.400', '12:00:00.600', '12:00:00.800'])
    expect(gregorianTicks([0, 30_000], 5).map((tick) => tick.label)).toEqual(['1970-01-01', '00:00:10', '00:00:20', '00:00:30'])
    expect(gregorianTicks([1_500, 1_900], 5).map((tick) => tick.label)).toEqual(['00:00:01.500', '00:00:01.600', '00:00:01.700', '00:00:01.800', '00:00:01.900'])
  })

  it("ticks a world's own seconds, written even where its notation leaves them out (#118)", () => {
    // Days of 30 hours divided as Earth's: each second is 1,250 ms.
    const set = {
      version: 2 as const,
      dayLength: 108_000,
      primary: 'tide',
      calendars: [{ id: 'tide', name: 'Tide', parts: [{ name: 'Qaa', days: 10 }], epoch: 0, notation: { time: '{hour}h{minute}' } }],
    }
    const calendar = calendarIn(set)
    const day = BigInt(calendar.dayMs) * 3n
    const ticks = worldTicks(calendar, [day + 5_000n, day + 30_000n], 6)
    expect(ticks.map((tick) => tick.label)).toEqual(['00h00:05', '00h00:10', '00h00:15', '00h00:20'])
    // Each on the first millisecond of its second.
    for (const tick of ticks) expect(positionOf(calendar, dateAt(calendar, tick.position))).toBe(tick.position)
    expect(ticks.map((tick) => tick.position - day)).toEqual([6_250n, 12_500n, 18_750n, 25_000n])
  })

  it('ticks a few milliseconds inside a second that lasts a whole day, and quickly (#118)', () => {
    // A day of a million seconds with one second in it: its second is 1e9 ms.
    const set = {
      version: 2 as const,
      dayLength: 1_000_000,
      primary: 'long',
      calendars: [{ id: 'long', name: 'Long', parts: [{ name: 'Qaa', days: 10 }], epoch: 0, time: { hoursPerDay: 1, minutesPerHour: 1, secondsPerMinute: 1 } }],
    }
    const calendar = calendarIn(set)
    const middle = BigInt(calendar.dayMs) * 3n + 500_000_000n
    const started = performance.now()
    const ticks = worldTicks(calendar, [middle, middle + 10n], 6)
    expect(performance.now() - started).toBeLessThan(100)
    expect(ticks.map((tick) => tick.position - middle)).toEqual([0n, 2n, 4n, 6n, 8n, 10n])
    expect(new Set(ticks.map((tick) => tick.label)).size).toBe(ticks.length)
  })
})
