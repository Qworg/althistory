import { afterEach, describe, expect, it } from 'vitest'
import { addInstantMs, MAX_AXIS_MS, MIN_AXIS_MS, readWorldTimestamp, toAxisTime, toInstant } from '@althistory/calendar'
import type { Event } from '@/types'
import type { EventPeriods } from '@/services/api'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { VAEL } from '@/test/fixtures/worldCalendars'
import {
  barHeight, barText, countBefore, countsFor, crowdedAbove, eventsByTime, eventsWithin, MIN_BAR_PX, missingEvents, missingIn, periodBars,
  stretchText, type Span,
} from './timelineDensity'

const DAY = 86_400_000
const event = (id: string, timestamp: string): Event => ({
  id, description: id, actor: 'A', target: 'B', timestamp, created_at: '', updated_at: '',
})
const span = (start: string, end: string): Span => ({ start: toAxisTime(start)!, end: toAxisTime(end)! })
/** `count` events, one a day from `from`. */
const daily = (count: number, from = '1200-01-01T00:00:00.000Z') =>
  Array.from({ length: count }, (_, i) => event(`d${i}`, addInstantMs(toInstant(from), i * DAY).toISOString()))
/** The server's answer for `events`: `n` periods of one length. */
function counted(events: readonly Event[], n: number): EventPeriods {
  const { times } = eventsByTime(events)
  const first = times[0]!
  const width = (times[times.length - 1]! - first) / BigInt(n) + 1n
  const iso = (at: bigint) => addInstantMs(toInstant(events[0]!.timestamp), Number(at - toAxisTime(events[0]!.timestamp)!)).toISOString()
  const counts = new Map<bigint, number>()
  for (const t of times) counts.set((t - first) / width, (counts.get((t - first) / width) ?? 0) + 1)
  return {
    total: times.length,
    first: iso(first),
    last: iso(times[times.length - 1]!),
    periods: [...counts].map(([place, count]) => ({ start: iso(first + place * width), end: iso(first + (place + 1n) * width), count })),
  }
}
const total = (bars: Array<{ count: number }>) => bars.reduce((sum, bar) => sum + bar.count, 0)

afterEach(() => useWorldCalendarStore.getState().setCalendar(null))

describe('timelineDensity', () => {
  it('draws bars above a few hundred events, fewer on a phone, more for a search, and holds to them near the limit', () => {
    expect(crowdedAbove(1200, false, false)).toBe(300)
    expect(crowdedAbove(320, false, false)).toBe(120)
    expect(crowdedAbove(320, true, false)).toBe(600)
    expect(crowdedAbove(1200, false, true)).toBe(240)
  })

  it('finds events by time in any order given, and keeps those with no date', () => {
    const index = eventsByTime([event('b', '1300-01-01'), event('?', 'long ago'), event('a', '1200-01-01'), event('c', '1400-01-01')])
    expect(index.events.map((e) => e.id)).toEqual(['a', 'b', 'c'])
    expect(countBefore(index.times, toAxisTime('1300-01-01')!)).toBe(1)
    // Both ends included.
    expect(eventsWithin(index, span('1200-01-01', '1300-01-01')).map((e) => e.id)).toEqual(['a', 'b', '?'])
  })

  it('puts every event in one bar, each wide enough to point at, and keeps the bars while panning', () => {
    const index = eventsByTime(daily(4000))
    const whole = span('1200-01-01', '1211-01-01')
    const msPerPx = Number(whole.end - whole.start) / 1000
    const bars = periodBars(index, null, whole, msPerPx)
    expect(total(bars)).toBe(4000)
    for (const bar of bars) {
      expect(Number(bar.end - bar.start) / msPerPx).toBeGreaterThanOrEqual(MIN_BAR_PX)
      expect(Number(bar.end - bar.start) / msPerPx).toBeLessThan(2 * MIN_BAR_PX)
    }
    const panned = periodBars(index, null, span('1203-05-05', '1214-05-05'), msPerPx)
    const before = new Map(bars.map((bar) => [bar.key, bar.count]))
    const shared = panned.filter((bar) => before.has(bar.key))
    expect(shared.length).toBeGreaterThan(5)
    for (const bar of shared) expect(before.get(bar.key)).toBe(bar.count)
  })

  it('counts what is not loaded where it lies, so no stretch with events is without a bar', () => {
    const all = daily(4000)
    const loaded = eventsByTime(all.slice(0, 1000))
    const missing = missingEvents(counted(all, 1000), loaded, null)!
    const whole = span('1200-01-01', '1211-01-01')
    expect(missingIn(missing, whole)).toBe(3000)
    expect(missingIn(missing, span('1200-01-01', '1201-01-01'))).toBe(0)
    const msPerPx = Number(whole.end - whole.start) / 1000
    const bars = periodBars(loaded, missing, whole, msPerPx)
    expect(total(bars)).toBe(4000)
    expect(bars.reduce((sum, bar) => sum + bar.missing, 0)).toBe(3000)
    // One after another, from the first event to the last: no gap.
    for (let i = 1; i < bars.length; i++) expect(bars[i]!.start).toBe(bars[i - 1]!.end)
    // Beside marks, only what is missing.
    const hollow = periodBars(eventsByTime([]), missing, whole, msPerPx)
    expect(total(hollow)).toBe(3000)
    expect(hollow.every((bar) => bar.missing === bar.count)).toBe(true)
  })

  it('misses nothing where all is loaded, though the counts are a moment behind', () => {
    const all = daily(400)
    const counts = counted(all, 100)
    // Twenty deleted here; the counts still hold them.
    const loaded = eventsByTime(all.slice(20))
    expect(missingIn(missingEvents(counts, loaded, null), span('1200-01-01', '1202-01-01'))).toBe(20)
    expect(missingIn(missingEvents(counts, loaded, span('1200-01-01', '1200-03-01')), span('1200-01-01', '1202-01-01'))).toBe(0)
    // And one made here that they do not hold yet is no less than nothing.
    expect(missingIn(missingEvents(counts, eventsByTime([...all, event('new', '1200-02-02T03:00:00Z')]), null), span('1200-01-01', '1202-01-01'))).toBe(0)
  })

  it('takes the finer counts while they cover the view, and none where all in view is loaded', () => {
    const all = daily(4000)
    const none = eventsByTime([])
    const whole = missingEvents(counted(all, 100), none, null)!
    const window = missingEvents(counted(all.slice(1000, 2000), 100), none, null, span('1202-10-01', '1205-06-01'))!
    const pick = (view: Span, loadedWhole: Span | null = null) => countsFor(view, whole.covers, whole, window, loadedWhole)
    expect(pick(span('1203-01-01', '1204-01-01'))).toBe(window)
    expect(pick(span('1202-01-01', '1204-01-01'))).toBe(whole)
    expect(pick(span('1203-01-01', '1204-01-01'), span('1202-12-01', '1204-02-01'))).toBeNull()
    // Zoomed out past the history's ends: loaded from its first event to its last is loaded whole.
    expect(pick(span('1100-01-01', '1300-01-01'), span('1200-01-01', '1210-12-31'))).toBeNull()
  })

  it('counts a history past a Date’s range by its exact times', () => {
    const deep = [event('a', '-1000000-01-01T00:00:00.000Z'), event('b', '-1000000-06-01T00:00:00.000Z'), event('c', '+300000-01-01T00:00:00.000Z')]
    const all = span('-1000000-01-01T00:00:00.000Z', '+300000-01-01T00:00:00.000Z')
    const bars = periodBars(eventsByTime(deep), null, all, Number(all.end - all.start) / 1000)
    expect(bars.map((bar) => bar.count)).toEqual([2, 1])
    expect(stretchText(bars[0]!)).toMatch(/–/)
    expect(stretchText(bars[0]!)).not.toMatch(/Invalid|NaN/)
  })

  it('names a stretch by its years, or by its dates within one', () => {
    expect(stretchText({ start: toAxisTime('1200-01-01')!, end: toAxisTime('1208-01-01')! })).toBe('1200 – 1207')
    expect(stretchText({ start: toAxisTime('1200-03-01')!, end: toAxisTime('1200-03-05')! })).toMatch(/^Mar 1, 1200 .*– Mar (4|5), 1200/)
  })

  it('names a stretch in the world’s own calendar', () => {
    useWorldCalendarStore.getState().setCalendar(VAEL)
    const at = (text: string) => toAxisTime(readWorldTimestamp(VAEL, text)!.iso)!
    const text = stretchText({ start: at('Thaw 10, 312 AR'), end: at('Thaw 10, 320 AR') })
    expect(text).toMatch(/^312 AR – (319|320) AR$/)
    expect(stretchText({ start: at('Thaw 10, 312 AR'), end: at('Thaw 12, 312 AR') })).toMatch(/^Thaw 10, 312 AR.* – Thaw 1[12], 312 AR/)
  })

  it('says what a bar holds, and when none of it is loaded', () => {
    const bar = { key: 'k', ...span('1200-01-01', '1208-01-01'), count: 1200, missing: 40 }
    expect(barText(bar)).toEqual({ period: '1200 – 1207', count: '1,200 events' })
    expect(barText({ ...bar, count: 1, missing: 1 }).count).toBe('1 event, not loaded yet')
  })

  it('ends no bar past the first or the last moment there is, and names them all', () => {
    const events = Array.from({ length: 571 }, (_, i) => {
      const year = -285_000_000 + i * 1_000_000
      return event(`y${i}`, `${year < 0 ? '-' : '+'}${String(Math.abs(year)).padStart(9, '0')}-03-04T00:00:00.000Z`)
    })
    const index = eventsByTime(events)
    const all: Span = { start: index.times[0]!, end: index.times[570]! }
    const found = periodBars(index, null, all, Number(all.end - all.start) / 1000)
    expect(found.reduce((sum, bar) => sum + bar.count, 0)).toBe(571)
    // The grid itself goes on past both.
    expect(found[0]!.start).toBe(MIN_AXIS_MS)
    expect(found[found.length - 1]!.end).toBe(MAX_AXIS_MS)
    expect(found[0]!.key).not.toContain(String(MIN_AXIS_MS))
    for (const bar of found) expect(stretchText(bar)).not.toBe('')
    for (const [i, bar] of found.slice(1).entries()) expect(bar.start).toBe(found[i]!.end)
  })

  it('draws the fullest bar as tall as there is room, and one event still to be seen', () => {
    expect(barHeight(400, 400, 80)).toBe(80)
    expect(barHeight(100, 400, 80)).toBe(20)
    expect(barHeight(1, 4000, 80)).toBe(4)
  })

  it('reads no event to draw a frame, however many there are', () => {
    let reads = 0
    const counting = (events: Event[]) => {
      const index = eventsByTime(events)
      return { ...index, times: new Proxy(index.times, { get: (from, key) => (reads++, Reflect.get(from, key) as unknown) }) }
    }
    const frame = (count: number) => {
      const index = counting(daily(count))
      const all: Span = { start: toAxisTime('1200-01-01')!, end: toAxisTime('1200-01-01')! + BigInt(count * DAY) }
      reads = 0
      periodBars(index, null, all, Number(all.end - all.start) / 1000)
      return reads
    }
    // A binary search for each bar: some forty bars.
    expect(frame(40_000)).toBeLessThan(45 * 40)
    expect(frame(40_000) / frame(400)).toBeLessThan(4)
  })
})
