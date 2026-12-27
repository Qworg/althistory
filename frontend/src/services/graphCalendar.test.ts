import { describe, expect, it } from 'vitest'
import { mayWriteDates } from './graphCalendar'

describe('mayWriteDates', () => {
  it.each([
    ['post', '/events'],
    ['PUT', '/arcs/a1'],
    ['post', '/batch/events'],
    // A stretch to fill is given by two moments.
    ['post', '/generate/expand'],
  ])('names the calendar with a %s to %s', (method, url) => {
    expect(mayWriteDates(method, url)).toBe(true)
  })

  it.each([
    ['get', '/events'],
    ['delete', '/events/e1'],
    ['post', '/generate/branch'],
    ['post', '/generate/timeline'],
    ['post', '/graphs/g1/merge'],
    [undefined, undefined],
  ])('does not with a %s to %s', (method, url) => {
    expect(mayWriteDates(method, url)).toBe(false)
  })
})
