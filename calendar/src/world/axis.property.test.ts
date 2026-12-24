import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import * as arb from '../test/arbitraries'
import { MAX_TIME } from '../test/arbitraries'
import { expectLabelsReadBack } from '../test/axisLabels'
import * as warb from '../test/worldArbitraries'
import type { WorldCalendarSet } from './definition'
import { calendarIn, compileCalendar, dateAt, daysBeforeYear, formatWorldFields, gregorianDefinition, gregorianTicks, meanUnitMs, positionOf, splitPosition, worldAxisDays, worldBound, worldBoundExamples, worldLabelsDistinct, worldTicks } from './index'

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
        // Each labelled differently, a time by the dated tick before it (or the first day in view).
        expectLabelsReadBack(calendar, lo, ticks)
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

  it('steps a day of 20 hours evenly, and names each day once (#177)', () => {
    const set = {
      version: 2 as const,
      dayLength: 108_000,
      primary: 'vael',
      calendars: [
        {
          id: 'vael',
          name: 'the Reckoning of the Rising',
          parts: [{ name: 'Thaw', days: 30 }],
          epoch: 0,
          eras: [{ label: 'AR', from: 1 }],
          time: { hoursPerDay: 20, minutesPerHour: 100, secondsPerMinute: 100 },
        },
      ],
    }
    const calendar = calendarIn(set)
    const day = BigInt(calendar.dayMs)
    // Was "Thaw 4, 1 AR", "Thaw 4, 1 AR, 12:00", "Thaw 5, 1 AR", ...: 12 hours, then 8, the date on every tick.
    expect(worldTicks(calendar, [day * 3n, day * 6n - 1n], 6).map((tick) => tick.label)).toEqual(['Thaw 4, 1 AR', '10:00', 'Thaw 5, 1 AR', '10:00', 'Thaw 6, 1 AR', '10:00'])
    expect(worldTicks(calendar, [day * 3n + 1n, day * 4n - 1n], 4).map((tick) => tick.label)).toEqual(['04:00', '08:00', '12:00', '16:00'])
  })

  it('ticks inside a minute of 61 seconds, which no step but 1 divides', () => {
    const set: WorldCalendarSet = {
      version: 2,
      dayLength: 1_000_000,
      primary: 'world',
      calendars: [{ id: 'world', name: 'The Reckoning', parts: [{ name: 'Qaa', days: 1 }], epoch: 0, time: { hoursPerDay: 3, minutesPerHour: 74, secondsPerMinute: 61 } }],
    }
    expect(worldTicks(calendarIn(set), [10712031531533, 10712032713043], 2).length).toBeGreaterThanOrEqual(1)
  })

  it('leaves no gap under half another across midnight, however a day is divided', () => {
    fc.assert(
      fc.property(warb.calendarSet, fc.integer({ min: 2, max: 12 }), fc.integer({ min: 1, max: 5 }), (set, maxTicks, days) => {
        const calendar = calendarIn(set)
        const day = BigInt(calendar.dayMs)
        const ticks = worldTicks(calendar, [0n, day * BigInt(days)], maxTicks)
        fc.pre(ticks.length > 2 && ticks.some((tick) => tick.position % day !== 0n))
        const gaps = ticks.slice(1).map((tick, index) => Number(tick.position - ticks[index]!.position))
        // A millisecond of rounding: a second starts on a whole one.
        expect(Math.min(...gaps) * 2 + 2, JSON.stringify(ticks.map((tick) => tick.label))).toBeGreaterThanOrEqual(Math.max(...gaps))
      }),
      arb.runs(500)
    )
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

  it('labels milliseconds as a decimal of the second only where a second is 1,000 ms (#118)', () => {
    // Days of 30 hours divided as Earth's: a second is 1,250 ms, so ".250" would not be a quarter of one.
    const set = { version: 2 as const, dayLength: 108_000, primary: 'x', calendars: [{ id: 'x', name: 'X', parts: [{ name: 'Q', days: 10 }], epoch: 0 }] }
    const calendar = calendarIn(set)
    const day = BigInt(calendar.dayMs) * 3n
    const label = (from: bigint, to: bigint, max: number) => worldTicks(calendar, [day + from, day + to], max).map((tick) => tick.label)
    // The second's start by its time, the ticks after it by their milliseconds alone, short enough for a tick's room.
    expect(label(6_250n, 6_300n, 6)).toEqual(['00:00:05', '+10ms', '+20ms', '+30ms', '+40ms', '+50ms'])
    expect(label(6_250n, 9_000n, 10)).toEqual(['00:00:05', '+500ms', '00:00:06', '+500ms', '00:00:07'])
    // A first tick inside its second says both.
    expect(label(6_400n, 9_000n, 10)).toEqual(['00:00:05+500ms', '00:00:06', '+500ms', '00:00:07'])
    // Never closer than a step to the next second's start (1,000 ms into a 1,250 ms second stepped by 500).
    const positions = worldTicks(calendar, [day + 6_250n, day + 9_000n], 10).map((tick) => tick.position - day)
    expect(positions).toEqual([6_250n, 6_750n, 7_500n, 8_000n, 8_750n])
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1e6 }), fc.integer({ min: 1, max: 20_000 }), fc.integer({ min: 2, max: 12 }), (from, width, max) => {
        const ticks = worldTicks(calendar, [day + BigInt(from), day + BigInt(from + width)], max)
        const labels = ticks.map((tick) => tick.label)
        expect(worldLabelsDistinct(labels), JSON.stringify(labels)).toBe(true)
        // Short: a tick after its second's start is the milliseconds alone; only a first tick inside its second is longer.
        for (const [index, text] of labels.entries()) expect(text.length, text).toBeLessThanOrEqual(index === 0 ? 15 : 8)
        // A tick crowds no other: no gap is under half the set's widest, which a restart at each second would make.
        const gaps = ticks.slice(1).map((tick, index) => Number(tick.position - ticks[index]!.position))
        if (gaps.length > 1) expect(Math.min(...gaps) * 2, JSON.stringify(gaps)).toBeGreaterThanOrEqual(Math.max(...gaps))
      }),
      arb.runs(300)
    )
  })

  it("names an axis's days wherever a tick is not a day's own", () => {
    fc.assert(
      fc.property(warb.calendarSet, fc.integer({ min: -1e9, max: 1e9 }), fc.integer({ min: 1, max: 3e8 }), fc.integer({ min: 2, max: 12 }), (set, from, width, max) => {
        const calendar = calendarIn(set)
        const [lo, hi] = [BigInt(from), BigInt(from + width)]
        const ticks = worldTicks(calendar, [lo, hi], max).map((tick) => tick.position)
        const day = (at: bigint) => formatWorldFields(calendar, dateAt(calendar, at), 'day')
        const startsItsDay = (at: bigint) => splitPosition(calendar, at - 1n).axisDay !== splitPosition(calendar, at).axisDay
        const caption = worldAxisDays(calendar, [lo, hi], ticks)
        if (ticks.length > 0 && ticks.every(startsItsDay)) expect(caption).toBeNull()
        else expect(caption).toBe(day(lo) === day(hi) ? day(lo) : `${day(lo)} – ${day(hi)}`)
      }),
      arb.runs(300)
    )
  })

  it('puts every tick inside a domain whose ends are not whole milliseconds (#118)', () => {
    fc.assert(
      fc.property(warb.calendarSet, fc.double({ min: -1e7, max: 1e7, noNaN: true }), fc.double({ min: 0, max: 1e5, noNaN: true }), fc.integer({ min: 2, max: 12 }), (set, lo, width, maxTicks) => {
        const hi = lo + width
        for (const ticks of [worldTicks(calendarIn(set), [lo, hi], maxTicks), worldTicks(calendarIn(set), [hi, lo], maxTicks), gregorianTicks([lo, hi], maxTicks)]) {
          for (const tick of ticks) {
            expect(Number(tick.position)).toBeGreaterThanOrEqual(lo)
            expect(Number(tick.position)).toBeLessThanOrEqual(hi)
          }
        }
      }),
      arb.runs(500)
    )
    const g = compileCalendar(gregorianDefinition({ eraLabel: 'AR' }), 86_400)
    // The reviewer's case: a tick at 0 lay past the domain's end.
    expect(worldTicks(g, [-1.5, -0.5], 5)).toEqual([])
    expect(worldTicks(g, [10.5, 12.9], 5).map((tick) => tick.position)).toEqual([11n, 12n])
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
    expect(worldLabelsDistinct(ticks.map((tick) => tick.label))).toBe(true)
  })
})

/**
 * `actual` equals `expected` to within `ulps` units in the last place of
 * `expected`. A mean is a quotient, rounded, and multiplying it back rounds
 * again: at 2^51 ms (a long leap cycle of million-second days) one unit in
 * the last place is 0.5 ms, so an absolute "to the millisecond" can fail on
 * a result that is as exact as a double holds.
 */
function expectWithinUlps(actual: number, expected: number, ulps: number) {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(ulps * Number.EPSILON * Math.abs(expected))
}

describe('a unit\'s mean length in a world (a rate per its own month or day)', () => {
  /** The mean, multiplied back, against the exact count; each step rounds once. */
  function holdsForCycle(set: WorldCalendarSet, year: number) {
    const calendar = calendarIn(set)
    expect(meanUnitMs(calendar, 'day')).toBe(calendar.dayMs)
    expectWithinUlps(meanUnitMs(calendar, 'hour') * calendar.time.hoursPerDay, calendar.dayMs, 2)
    // A cycle of years starting anywhere holds the cycle's days.
    const cycleDays = daysBeforeYear(calendar, year + calendar.cycleYears) - daysBeforeYear(calendar, year)
    expectWithinUlps(meanUnitMs(calendar, 'year') * calendar.cycleYears, cycleDays * calendar.dayMs, 4)
    expectWithinUlps(meanUnitMs(calendar, 'month') * calendar.definition.parts.length, meanUnitMs(calendar, 'year'), 4)
    expect(meanUnitMs(calendar, 'week')).toBe((calendar.definition.week?.days.length ?? 7) * calendar.dayMs)
  }

  it('is the world\'s own day, and its year is the days of a leap cycle over its years', () => {
    fc.assert(fc.property(warb.calendarSet, fc.integer({ min: -2000, max: 2000 }), holdsForCycle))
  })

  it('holds for a cycle of 8,400 years of million-second days, whose total is past 2^51 ms', () => {
    // FC_SEED=-1300547377 found this: the mean year times 8,400 came back
    // 2252421000000000.5 for 2252421000000000, one unit in the last place.
    const parts = [39, 31, 17, 58, 3, 38, 14, 6, 2, 59].map((days, index) => ({ name: `Q${'abcdefghij'[index]}x`, days }))
    const set = {
      version: 2,
      dayLength: 1_000_000,
      calendars: [
        {
          id: 'world',
          name: 'The Reckoning',
          parts,
          leapRules: [
            { every: 400, offset: 0, part: 0, days: 1 },
            { every: 3, offset: 0, part: 0, days: 3 },
            { every: 7, offset: 0, part: 0, days: 1 },
          ],
          epoch: 0,
          eras: [{ label: '', from: 1 }],
          notation: {},
        },
      ],
      primary: 'world',
    } as WorldCalendarSet
    const calendar = calendarIn(set)
    expect(calendar.cycleYears * calendar.dayMs * (calendar.cycleDays / calendar.cycleYears)).toBeGreaterThan(2 ** 51)
    holdsForCycle(set, 0)
  })

  it('is the Gregorian mean in the Gregorian calendar: a month of 30.436875 days', () => {
    const calendar = compileCalendar(gregorianDefinition({ id: 'g', name: 'G', eraLabel: 'CE' }), 86_400)
    expect(meanUnitMs(calendar, 'month')).toBeCloseTo(30.436875 * 86_400_000, 0)
    expect(meanUnitMs(calendar, 'week')).toBe(7 * 86_400_000)
  })
})
