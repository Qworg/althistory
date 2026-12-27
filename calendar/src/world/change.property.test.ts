import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import * as arb from '../test/arbitraries'
import * as warb from '../test/worldArbitraries'
import {
  type ShownMoment,
  type WorldCalendarSet,
  calendarIn,
  calendarSetIssues,
  calendarsAgree,
  dateAt,
  positionOf,
  sameDateIn,
  shownMoment,
  splitPosition,
} from '../index'

const precision = fc.constantFrom('day' as const, 'month' as const, 'year' as const)
const at = fc.oneof(fc.bigInt({ min: -(10n ** 13n), max: 10n ** 13n }), fc.bigInt({ min: -(10n ** 9n), max: 10n ** 9n }))
const moment: fc.Arbitrary<ShownMoment> = fc.oneof(
  fc.record({ at, precision, calendar: fc.constantFrom(undefined, 'world', 'second') }),
  fc.record({ at, end: fc.constant(true) })
)

/**
 * A set, and one that writes every date the same way at other moments: another
 * day length and epoch, longer months. Two sets to make and check for each,
 * several milliseconds a run whatever the seed: hence fewer runs below.
 */
const pair = fc
  .tuple(warb.calendarSet, warb.dayLength, fc.integer({ min: -5000, max: 5000 }), fc.nat(5))
  .map(([from, dayLength, shift, longer]): [WorldCalendarSet, WorldCalendarSet] => [
    from,
    {
      ...from,
      dayLength,
      calendars: from.calendars.map((definition) => ({
        ...definition,
        epoch: definition.epoch + shift,
        // A festival of one day is written without its day, so its length stays.
        parts: definition.parts.map((part) => (part.intercalary ? part : { ...part, days: Math.min(1000, part.days + longer) })),
      })),
    },
  ])
  .filter(([, to]) => calendarSetIssues(to).length === 0)

describe('a calendar replaced by another (Req 19)', () => {
  it('leaves every date where it is when nothing changed, a month or a year at its start', () => {
    fc.assert(
      fc.property(warb.calendarSet, moment, (set, shown) => {
        const moved = sameDateIn(shown, set, set)
        expect(moved.ok, moved.ok ? '' : moved.reason).toBe(true)
        if (!moved.ok) return
        if ((shown.precision ?? 'day') === 'day') expect(moved.at).toBe(shown.at)
        else expect(shownMoment({ ...shown, at: moved.at }, set)).toBe(shownMoment(shown, set))
      }),
      arb.runs(1000)
    )
  })

  it('writes the same text at the moment it moves a date to, and moves it back', () => {
    fc.assert(
      fc.property(pair, moment, ([from, to], shown) => {
        const moved = sameDateIn(shown, from, to)
        fc.pre(moved.ok)
        if (!moved.ok) return
        const there = { ...shown, at: moved.at }
        expect(shownMoment(there, to)).toBe(shownMoment(shown, from))
        const back = sameDateIn(there, to, from)
        expect(back.ok).toBe(true)
        if (!back.ok) return
        expect(shownMoment({ ...shown, at: back.at }, from)).toBe(shownMoment(shown, from))
        // To the second: only the milliseconds of a longer second can be lost.
        const calendar = calendarIn(from)
        if ((shown.precision ?? 'day') === 'day' && !shown.end) expect(positionOf(calendar, dateAt(calendar, back.at))).toBe(positionOf(calendar, dateAt(calendar, shown.at)))
      }),
      arb.runs(500)
    )
  })

  it('keeps the order of two dates of one calendar', () => {
    fc.assert(
      fc.property(pair, at, fc.bigInt({ min: 0n, max: 10n ** 10n }), ([from, to], first, later) => {
        const a = sameDateIn({ at: first }, from, to)
        const b = sameDateIn({ at: first + later }, from, to)
        fc.pre(a.ok && b.ok)
        if (a.ok && b.ok) expect(a.at).toBeLessThanOrEqual(b.at)
      }),
      arb.runs(500)
    )
  })

  it("keeps an end on its day's last moment", () => {
    fc.assert(
      fc.property(pair, at, ([from, to], position) => {
        const calendar = calendarIn(from)
        const { msInDay } = splitPosition(calendar, position)
        const end = position + BigInt(calendar.dayMs - 1 - msInDay)
        const moved = sameDateIn({ at: end, end: true }, from, to)
        fc.pre(moved.ok)
        if (moved.ok) expect(splitPosition(calendarIn(to), moved.at).msInDay).toBe(calendarIn(to).dayMs - 1)
      }),
      arb.runs(400)
    )
  })
})

describe('a date the new calendar does not have', () => {
  const world = (change: object = {}, dayLength = 108_000): WorldCalendarSet => ({
    version: 2,
    dayLength,
    primary: 'vael',
    calendars: [
      {
        id: 'vael',
        name: 'the Reckoning of the Rising',
        parts: ['Lowtide', 'Greywater', 'Thaw'].map((name) => ({ name, days: 30 })),
        epoch: 0,
        eras: [{ label: 'AR', from: 1 }],
        time: { hoursPerDay: 20, minutesPerHour: 100, secondsPerMinute: 100 },
        ...change,
      },
    ],
  })
  const calendar = calendarIn(world())
  const thaw30: ShownMoment = { at: positionOf(calendar, { year: 312, part: 2, day: 30, hour: 19, minute: 5, second: 0 })! }
  const reason = (to: WorldCalendarSet, moment = thaw30) => {
    const moved = sameDateIn(moment, world(), to)
    return moved.ok ? null : moved.reason
  }

  it('is refused with the reason: its month, its day, its hour, its era, its year', () => {
    expect(shownMoment(thaw30, world())).toBe('Thaw 30, 312 AR, 19:05')
    expect(reason(world())).toBeNull()
    expect(reason(world({}, 86_400))).toBeNull()
    expect(reason(world({ parts: [{ name: 'Lowtide', days: 90 }] }))).toBe('the Reckoning of the Rising has no month "Thaw"')
    expect(reason(world({ parts: ['Lowtide', 'Greywater', 'Thaw'].map((name) => ({ name, days: 28 })) }))).toBe('Thaw has 28 days that year, so no day 30')
    expect(reason(world({ time: { hoursPerDay: 10, minutesPerHour: 100, secondsPerMinute: 100 } }))).toBe('a day has hours 0 to 9')
    expect(reason(world({ eras: [{ label: 'SR', from: 1 }] }))).toContain('"AR" is not an era')
    expect(reason(world({ eras: [{ label: 'AR', from: 1 }, { label: 'SR', from: 300 }] }))).toContain('counts AR only to 299')
    const before: ShownMoment = { at: positionOf(calendar, { year: -5, part: 0, day: 1, hour: 0, minute: 0, second: 0 })! }
    expect(shownMoment(before, world())).toBe('Lowtide 1, 6 before AR')
    expect(reason(world({ eras: [{ label: 'SR', from: 1 }] }), before)).toBe('the Reckoning of the Rising has no year "6 before AR"')
  })

  it('reads in the Gregorian calendar without a world', () => {
    expect(shownMoment({ at: 0n }, null)).toBe('Jan 1, 1970')
    expect(shownMoment({ at: 0n, precision: 'month' }, null)).toBe('Jan 1970')
    expect(shownMoment({ at: 86_400_000n - 1n, end: true }, null)).toBe('Jan 1, 1970')
  })

  /** A set, and the same calendars with other names for some parts and eras: their own, new ones, or two that changed places. */
  const renamed = fc
    .tuple(warb.calendarSet, fc.infiniteStream(fc.nat(9)))
    .map(([from, draws]): [WorldCalendarSet, WorldCalendarSet] => {
      const draw = () => draws.next().value as number
      const calendars = from.calendars.map((definition) => {
        const parts = definition.parts.map((part) => (draw() < 2 ? { ...part, name: `${part.name}new` } : part))
        const [one, other] = [draw() % parts.length, draw() % parts.length]
        if (draw() < 4) [parts[one], parts[other]] = [{ ...parts[one]!, name: parts[other]!.name }, { ...parts[other]!, name: parts[one]!.name }]
        const eras = definition.eras?.map((era) => (era.label && draw() < 2 ? { ...era, label: `${era.label} new` } : era))
        return { ...definition, parts, ...(eras ? { eras } : {}), notation: draw() < 5 ? {} : definition.notation }
      })
      return [from, { ...from, calendars }]
    })
    .filter(([, to]) => calendarSetIssues(to).length === 0)

  it('agrees with a set of other names only when no date they both write is elsewhere', () => {
    fc.assert(
      fc.property(renamed, moment, ([from, to], shown) => {
        const agree = calendarsAgree(from, to)
        expect(calendarsAgree(to, from)).toBe(agree)
        // A month the other lacks is read as none here, not as the start of a longer name.
        const names = (set: WorldCalendarSet) => new Set(set.calendars.flatMap(({ parts }) => parts.map(({ name }) => name.toLowerCase())))
        const known = [...names(from)].every((name) => names(to).has(name))
        const moved = sameDateIn(shown, from, to)
        if (agree && known && moved.ok && (shown.precision ?? 'day') === 'day') expect(moved.at).toBe(shown.at)
      }),
      arb.runs(1000)
    )
  })

  it('agrees with itself shown and written another way, and with no set laid out otherwise', () => {
    fc.assert(
      fc.property(pair, fc.nat(2), ([from, to], first) => {
        const shown = { ...from, primary: from.calendars[first % from.calendars.length]!.id }
        expect(calendarsAgree(from, shown)).toBe(true)
        expect(calendarsAgree(from, null)).toBe(false)
        const alike =
          from.dayLength === to.dayLength &&
          from.calendars.every(({ epoch, parts }, index) => {
            const other = to.calendars[index]!
            return epoch === other.epoch && parts.every(({ days }, place) => days === other.parts[place]!.days)
          })
        expect(calendarsAgree(from, to)).toBe(alike)
      }),
      arb.runs(300)
    )
    expect(calendarsAgree(null, null)).toBe(true)
  })

  it('does not agree when two months or two eras change places', () => {
    const set = (parts: string[], eras: string[]): WorldCalendarSet => ({
      version: 2,
      dayLength: 86_400,
      primary: 'one',
      calendars: [
        { id: 'one', name: 'One', epoch: 0, parts: parts.map((name) => ({ name, days: 30 })), eras: eras.map((label, index) => ({ label, from: 1 + index * 100 })) },
      ],
    })
    const own = set(['Thaw', 'Reap'], ['AR', 'BR'])
    expect(calendarsAgree(own, set(['Melt', 'Reap'], ['AR', 'BR']))).toBe(true)
    expect(calendarsAgree(own, set(['Thaw', 'Reap'], ['AR', 'CR']))).toBe(true)
    expect(calendarsAgree(own, set(['Reap', 'Thaw'], ['AR', 'BR']))).toBe(false)
    expect(calendarsAgree(own, set(['Thaw', 'Reap'], ['BR', 'AR']))).toBe(false)
  })
})
