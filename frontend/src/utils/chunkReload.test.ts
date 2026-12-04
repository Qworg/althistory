import { describe, it, expect, vi } from 'vitest'
import { reloadForMissingChunk, type ChunkReloadEnvironment } from './chunkReload'

function environment(overrides: Partial<ChunkReloadEnvironment> = {}) {
  const stored = new Map<string, string>()
  let now = 1_000_000
  const env = {
    reload: vi.fn(),
    now: () => now,
    online: () => true,
    storage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    },
    ...overrides,
  }
  return { env, advance: (ms: number) => (now += ms) }
}

const preloadError = () => new Event('vite:preloadError', { cancelable: true })

describe('reloadForMissingChunk (#103)', () => {
  it('reloads for a chunk a deploy removed, and keeps Vite from throwing meanwhile', () => {
    const { env } = environment()
    const event = preloadError()
    expect(reloadForMissingChunk(event, env)).toBe(true)
    expect(env.reload).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(true)
  })

  it('reloads once a minute at most, so a chunk missing after the reload too reaches the boundary', () => {
    const { env, advance } = environment()
    reloadForMissingChunk(preloadError(), env)

    advance(5_000)
    const again = preloadError()
    expect(reloadForMissingChunk(again, env)).toBe(false)
    expect(again.defaultPrevented).toBe(false)
    expect(env.reload).toHaveBeenCalledTimes(1)

    advance(60_000)
    expect(reloadForMissingChunk(preloadError(), env)).toBe(true)
    expect(env.reload).toHaveBeenCalledTimes(2)
  })

  it('does not reload offline, where a reload fails the same way', () => {
    const { env } = environment({ online: () => false })
    expect(reloadForMissingChunk(preloadError(), env)).toBe(false)
    expect(env.reload).not.toHaveBeenCalled()
  })

  it('does not reload when it cannot record the reload (storage refused)', () => {
    const { env } = environment({
      storage: {
        getItem: () => null,
        setItem: () => {
          throw new DOMException('denied', 'SecurityError')
        },
      },
    })
    expect(reloadForMissingChunk(preloadError(), env)).toBe(false)
    expect(env.reload).not.toHaveBeenCalled()
  })
})
