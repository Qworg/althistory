import { describe, it, expect } from 'vitest'
import swSource from '../../public/sw.js?raw'
import { buildIdOf, stampServiceWorker, UNBUILT_ID_LINE } from './serviceWorkerBuild'

describe('stamping the service worker with the build', () => {
  it('gives two builds with different files two ids, and the same files one', () => {
    expect(buildIdOf(['assets/a-1.js', 'assets/b-1.js'])).toBe(buildIdOf(['assets/b-1.js', 'assets/a-1.js']))
    expect(buildIdOf(['assets/a-1.js'])).not.toBe(buildIdOf(['assets/a-2.js']))
    expect(buildIdOf([])).toMatch(/^[0-9a-f]{8}$/)
  })

  it('writes the id into the worker’s cache name', () => {
    expect(swSource).toContain(UNBUILT_ID_LINE)
    const stamped = stampServiceWorker(swSource, 'abc123')
    expect(stamped).toContain("const BUILD_ID = 'abc123'")
    expect(stamped).not.toContain(UNBUILT_ID_LINE)
  })

  it('fails the build when the worker has nothing to stamp, or the id is not one', () => {
    expect(() => stampServiceWorker('const CACHE_NAME = "x"', 'abc123')).toThrow(/for the build to stamp/)
    expect(() => stampServiceWorker(swSource, "x'; evil()")).toThrow(/Not a build id/)
  })
})
