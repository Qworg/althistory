import { describe, expect, it } from 'vitest'
import type { Arc, Event } from '@/types'
import { msApart } from '@althistory/calendar'
import { maxZoomFor, paddedExtent, rangeAroundEvent } from './timelineExtent'

const event = (id: string, timestamp: string): Event =>
  ({ id, description: id, actor: 'a', target: 'b', timestamp, created_at: '', updated_at: '' }) as Event
const arc = (start_time: string, end_time: string) => ({ id: 'arc', name: 'arc', start_time, end_time, level: 0 }) as Arc
const zoomOf = (events: Event[], arcs: Arc[] = []) => maxZoomFor(events, arcs, paddedExtent(events, arcs, null)!, 728)

describe('maxZoomFor', () => {
  it('is 20 for a history whose events are already far enough apart', () => {
    expect(zoomOf([event('a', '1900-01-01T00:00:00.000Z'), event('b', '1950-01-01T00:00:00.000Z')])).toBe(20)
  })

  // #165: four events of one century were one dot in a history from the dinosaurs on.
  it('separates the two closest events, however long the history', () => {
    const events = [event('dinosaurs', '-65999999-01-01T00:00:00.000Z'), event('a', '1914-06-28T00:00:00.000Z'), event('b', '1914-08-04T00:00:00.000Z')]
    const extent = paddedExtent(events, [], null)!
    const span = msApart(extent.start, extent.end)
    const closest = 37 * 86_400_000
    expect((closest / (span / zoomOf(events))) * 728).toBeCloseTo(48, 3)
  })

  it('separates two events a minute apart in 500 million years', () => {
    const events = [event('old', '-249999999-01-01T00:00:00.000Z'), event('far', '+250000000-01-01T00:00:00.000Z'), event('a', '1969-07-20T20:17:00.000Z'), event('b', '1969-07-20T20:18:00.000Z')]
    const extent = paddedExtent(events, [], null)!
    expect(msApart(extent.start, extent.end)).toBeGreaterThan(1.5e19)
    const shown = msApart(extent.start, extent.end) / zoomOf(events)
    expect((60_000 / shown) * 728).toBeGreaterThan(40)
  })

  it('counts the length of an arc, and not two events at one moment', () => {
    const far = [event('a', '1000-01-01T00:00:00.000Z'), event('b', '2000-01-01T00:00:00.000Z'), event('twin', '2000-01-01T00:00:00.000Z')]
    expect(zoomOf(far)).toBe(20)
    expect(zoomOf(far, [arc('1500-01-01T00:00:00.000Z', '1500-01-02T00:00:00.000Z')])).toBeGreaterThan(1000)
  })
})

describe('rangeAroundEvent', () => {
  it('reaches past the nearest event at another moment, or shows the year around one alone', () => {
    const a = event('a', '1914-06-28T00:00:00.000Z')
    const events = [a, event('twin', a.timestamp), event('b', '1914-08-04T00:00:00.000Z'), event('c', '1990-01-01T00:00:00.000Z')]
    const range = rangeAroundEvent(a, events, null)!
    expect(msApart(range.start, range.end)).toBe(37 * 86_400_000 * 8)
    const alone = rangeAroundEvent(a, [a], null)!
    expect(msApart(alone.start, alone.end) / 86_400_000).toBeCloseTo(365.2425)
  })
})
