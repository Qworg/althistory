import { describe, it, expect } from 'vitest'
import { copyTimeLeft, formatTimeLeft } from './copyEstimate'

const start = new Date('2026-11-30T00:00:00Z').getTime()
const copy = (progress: number, estimated_completion?: string) => ({
  progress,
  created_at: '2026-11-30T00:00:00Z',
  ...(estimated_completion ? { estimated_completion } : {}),
})

describe('copyTimeLeft (Req 11.3)', () => {
  it('extrapolates the rate so far', () => {
    expect(copyTimeLeft(copy(25), start + 10_000)).toBe(30_000)
    expect(copyTimeLeft(copy(50), start + 60_000)).toBe(60_000)
  })

  it('prefers the server’s estimate when it sends one', () => {
    expect(copyTimeLeft(copy(10, '2026-11-30T00:01:00Z'), start + 15_000)).toBe(45_000)
    expect(copyTimeLeft(copy(10, '2026-11-30T00:01:00Z'), start + 90_000)).toBe(0)
  })

  it('says nothing before there is a rate to go by', () => {
    expect(copyTimeLeft(copy(0), start + 30_000)).toBeNull()
    expect(copyTimeLeft(copy(40), start + 500)).toBeNull()
    expect(copyTimeLeft(copy(100), start + 30_000)).toBeNull()
    expect(copyTimeLeft({ progress: 40, created_at: 'not a time' }, start + 30_000)).toBeNull()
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
