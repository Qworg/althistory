import { describe, it, expect } from 'vitest'
import { copyTimeLeft, formatTimeLeft } from './copyEstimate'

const seen = (progress: number, at: number) => ({ progress, at })

describe('copyTimeLeft (Req 11.3)', () => {
  it('extrapolates the rate seen since this browser first saw the copy', () => {
    expect(copyTimeLeft(seen(0, 1_000), seen(25, 11_000))).toBe(30_000)
    // First seen half way: only the progress made since counts.
    expect(copyTimeLeft(seen(50, 0), seen(75, 30_000))).toBe(30_000)
  })

  it('goes by this browser’s clock alone, whatever the server’s', () => {
    // A server clock an hour ahead would have made `created_at` an hour in
    // the future; there is no server time in the sum.
    expect(copyTimeLeft(seen(10, 5_000), seen(20, 15_000))).toBe(80_000)
  })

  it('says nothing before there is a rate to go by', () => {
    expect(copyTimeLeft(seen(0, 0), seen(0, 30_000))).toBeNull()
    expect(copyTimeLeft(seen(40, 0), seen(40, 30_000))).toBeNull()
    expect(copyTimeLeft(seen(10, 0), seen(40, 500))).toBeNull()
    expect(copyTimeLeft(seen(10, 0), seen(100, 30_000))).toBeNull()
    expect(copyTimeLeft(seen(10, 0), seen(Number.NaN, 30_000))).toBeNull()
  })
})

describe('formatTimeLeft', () => {
  it('rounds to what a reader needs', () => {
    expect(formatTimeLeft(2_000)).toBe('a few seconds left')
    expect(formatTimeLeft(31_000)).toBe('about 35 s left')
    expect(formatTimeLeft(150_000)).toBe('about 3 min left')
    expect(formatTimeLeft(2 * 3_600_000)).toBe('about 2 h left')
  })
})
