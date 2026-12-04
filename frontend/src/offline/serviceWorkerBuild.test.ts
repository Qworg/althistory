import { describe, it, expect } from 'vitest'
import swSource from '../../public/sw.js?raw'
import { buildIdOf, buildServiceWorker, stampServiceWorker, UNBUILT_ID_LINE } from './serviceWorkerBuild'

describe('stamping the service worker with the build', () => {
  it('gives two builds with different files two ids, and the same files one', () => {
    expect(buildIdOf(['assets/a-1.js', 'assets/b-1.js'], swSource)).toBe(buildIdOf(['assets/b-1.js', 'assets/a-1.js'], swSource))
    expect(buildIdOf(['assets/a-1.js'], swSource)).not.toBe(buildIdOf(['assets/a-2.js'], swSource))
    expect(buildIdOf([], swSource)).toMatch(/^[0-9a-f]{8}$/)
  })

  it('gives a deploy that changes only the worker a cache name of its own', () => {
    // Same files, a changed worker: were the cache name the same, the new
    // worker would install into (and a failed install could empty) the cache
    // the current worker serves from.
    const files = ['assets/index-1.js']
    const changed = swSource.replace('/*', '/* a change to the worker only\n')
    const idOf = (worker: string) => /const BUILD_ID = '([0-9a-z-]+)'/.exec(worker)?.[1]
    expect(idOf(buildServiceWorker(changed, files))).not.toBe(idOf(buildServiceWorker(swSource, files)))
    // And the same worker and files give the same id, build after build.
    expect(buildServiceWorker(swSource, files)).toBe(buildServiceWorker(swSource, [...files]))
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
