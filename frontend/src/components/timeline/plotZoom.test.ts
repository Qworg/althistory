import { describe, expect, it } from 'vitest'
import { msApart, toInstant } from '@althistory/calendar'
import { instantScale } from '@/utils/timeScale'
import { canGlide, rangeShown, zoomTransformAt } from './plotZoom'

describe('rangeShown, zoomed far into 500 million years', () => {
  const [first, last] = [toInstant('-249999999-01-01T00:00:00.000Z'), toInstant('+250000000-01-01T00:00:00.000Z')]
  const base = instantScale().domain([first, last]).range([56, 1056])
  const k = 2 ** 43.6

  it('keeps one width as it pans, and holds the time it was moved to within a few pixels', () => {
    const at = toInstant('1969-07-20T20:17:00.000Z')
    const wide = msApart(first, last) / k
    for (let pan = 0; pan < 400; pan += 7) {
      const x = -k * (msApart(first, at) / msApart(first, last)) * 1000 + pan
      const { start, end } = rangeShown(zoomTransformAt(x, k, 56), base)
      expect(Math.abs(msApart(start, end) - wide)).toBeLessThan(2)
      const px = (msApart(start, at) / wide) * 1000
      expect(Math.abs(px - pan)).toBeLessThan(8)
    }
  })

  it('does not glide where every frame between would be no number', () => {
    expect(canGlide({ k: 1 }, { k })).toBe(false)
    expect(canGlide({ k }, { k: k * 1.5 })).toBe(true)
  })
})
