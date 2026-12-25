import type { WorldCalendarSet } from '@althistory/calendar'
import { describe, expect, it } from 'vitest'
import { describeExportFilters } from './exportWords'

const WORLD: WorldCalendarSet = {
  version: 2,
  dayLength: 86_400,
  primary: 'main',
  calendars: [
    {
      id: 'main',
      name: 'the Long Count',
      parts: ['Thaw', 'Highsun', 'Gale'].map((name) => ({ name, days: 100 })),
      epoch: 0,
      eras: [{ label: 'AR', from: 1 }],
    },
  ],
}

// A program sends a bound as text; the export reads it with `rangeBound` (#185).
describe('describeExportFilters', () => {
  it('says a year or a month as the whole of it', () => {
    expect(describeExportFilters({ timeRange: { end: '1834' } }, null)).toBe('Events, until Dec 31, 1834')
    expect(describeExportFilters({ timeRange: { start: '1834-02', end: '1834-02' } }, null)).toBe('Events, from Feb 1, 1834 to Feb 28, 1834')
  })

  it('says a bound in the notation of a world, and an instant in it', () => {
    expect(describeExportFilters({ timeRange: { start: 'Highsun 312 AR', end: '312 AR' } }, WORLD)).toBe(
      'Events, from Highsun 1, 312 AR to Gale 100, 312 AR'
    )
    expect(describeExportFilters({ timeRange: { start: '1970-01-04T00:00:00.000Z' } }, WORLD)).toBe('Events, from Thaw 4, 1 AR')
  })

  it('shows as it is a bound that no longer reads', () => {
    expect(describeExportFilters({ timeRange: { start: '312 AR' } }, null)).toBe('Events, from “312 AR”')
  })
})
