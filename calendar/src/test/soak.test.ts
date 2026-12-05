import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MAX_SCALE, repeatSeed, soakRepeats } from './soak'

describe('FC_SCALE', () => {
  it('repeats every project once when unset', () => {
    expect(soakRepeats(undefined)).toBe(1)
    expect(soakRepeats('')).toBe(1)
  })

  it('repeats every project as many times as it says, up to the cap', () => {
    expect(soakRepeats('20')).toBe(20)
    expect(soakRepeats(String(MAX_SCALE))).toBe(MAX_SCALE)
  })

  it('refuses a value above the cap, or one that is not a whole number, saying why', () => {
    expect(() => soakRepeats(String(MAX_SCALE + 1))).toThrow(/FC_SCALE must be a whole number from 1 to 100, not "101"/)
    expect(() => soakRepeats('0')).toThrow(/FC_SCALE/)
    expect(() => soakRepeats('2.5')).toThrow(/FC_SCALE/)
    expect(() => soakRepeats('lots')).toThrow(/FC_SCALE/)
  })
})

describe('FC_SEED under FC_SCALE', () => {
  it('leaves the seed to fast-check when FC_SEED is unset', () => {
    expect(repeatSeed(undefined, '3')).toBeUndefined()
  })

  it('gives the first repetition FC_SEED itself, so a printed seed replays alone', () => {
    expect(repeatSeed('1234', undefined)).toBe(1234)
    expect(repeatSeed('1234', '0')).toBe(1234)
  })

  it('gives every repetition its own seed, the same on every run', () => {
    const seeds = Array.from({ length: 20 }, (_, i) => repeatSeed('-7', String(i)))
    expect(new Set(seeds).size).toBe(20)
    expect(seeds).toEqual(Array.from({ length: 20 }, (_, i) => repeatSeed('-7', String(i))))
  })

  it('stays a 32-bit seed at the top of the range', () => {
    expect(repeatSeed(String(2 ** 31 - 1), '1')).toBe(-(2 ** 31))
  })

  it('refuses a seed that is not a whole number', () => {
    expect(() => repeatSeed('abc', '0')).toThrow(/FC_SEED must be a whole number/)
  })

  it('is what setup.ts gives this project: the seed for its repetition', () => {
    expect(process.env.FC_REPEAT).toMatch(/^\d+$/)
    expect(fc.readConfigureGlobal().seed).toBe(repeatSeed(process.env.FC_SEED, process.env.FC_REPEAT))
  })
})
