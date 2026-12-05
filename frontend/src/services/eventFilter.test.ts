/**
 * The app's filters as the event list takes them (#106), and the route's rule
 * mirrored, so a filtered page can take the app's writes in place.
 */
import { describe, it, expect } from 'vitest'
import { toInstant } from '@althistory/calendar'
import type { Event, FilterState } from '@/types'
import { eventFilterKey, eventFilterOfKey, matchesEventFilter, serverEventFilter } from './eventFilter'

const none: FilterState = {
  searchQuery: '',
  actors: [],
  targets: [],
  eventTypes: [],
  arcLevels: [],
  dateRange: null,
  causalWeightRange: [0, 1],
  confidenceThreshold: 0,
}
const range = (start: string, end: string) => ({ start: toInstant(start), end: toInstant(end) })

const event: Event = {
  id: 'e1',
  description: 'The Treaty of Paris',
  actor: 'France',
  target: 'Britain',
  timestamp: '1763-02-10T00:00:00.000Z',
  created_at: '',
  updated_at: '',
}

describe('serverEventFilter', () => {
  it('is null when none of the filters the route takes is set', () => {
    expect(serverEventFilter(none)).toBeNull()
    expect(serverEventFilter({ ...none, searchQuery: '   ' })).toBeNull()
  })

  it('sends the search trimmed, the names, and the bounds', () => {
    expect(
      serverEventFilter({
        ...none,
        searchQuery: ' treaty ',
        actors: ['France'],
        targets: ['Britain'],
        dateRange: range('1763-01-01T00:00:00.000Z', '1764-01-01T00:00:00.000Z'),
      })
    ).toEqual({
      q: 'treaty',
      actor: ['France'],
      target: ['Britain'],
      startTime: '1763-01-01T00:00:00.000Z',
      endTime: '1764-01-01T00:00:00.000Z',
    })
  })

  it('sends a range whose start is its end (the events at that instant), and not one that runs backwards', () => {
    const at = '1763-02-10T00:00:00.000Z'
    const same = serverEventFilter({ ...none, dateRange: range(at, at) })
    expect(same).toEqual({ startTime: at, endTime: at })
    expect(matchesEventFilter(event, same!)).toBe(true)

    expect(
      serverEventFilter({ ...none, dateRange: range('1764-01-01T00:00:00.000Z', at) })
    ).toBeNull()
  })
})

describe('eventFilterKey', () => {
  it('is the same for the same filter, whatever the order of its names, and reads back', () => {
    const a = eventFilterKey({ actor: ['B', 'A'], q: 'x' })
    const b = eventFilterKey({ q: 'x', actor: ['A', 'B'] })
    expect(a).toBe(b)
    expect(eventFilterOfKey(a)).toEqual({ q: 'x', actor: ['A', 'B'] })
    expect(eventFilterKey(null)).toBeNull()
  })
})
