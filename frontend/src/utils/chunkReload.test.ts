import { describe, it, expect, vi } from 'vitest'
import {
  canReloadApp,
  chunkRetry,
  reloadForMissingChunk,
  retryChunkLoad,
  type ChunkReloadEnvironment,
} from './chunkReload'

function environment(overrides: Partial<ChunkReloadEnvironment> = {}) {
  const stored = new Map<string, string>()
  let now = 1_000_000
  const env: ChunkReloadEnvironment & { reload: ReturnType<typeof vi.fn> } = {
    reload: vi.fn(),
    now: () => now,
    online: () => true,
    controlled: () => false,
    storage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    },
    ...overrides,
  } as ChunkReloadEnvironment & { reload: ReturnType<typeof vi.fn> }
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

  it('does not reload offline with no service worker, where a reload fails the same way', () => {
    const { env } = environment({ online: () => false })
    expect(reloadForMissingChunk(preloadError(), env)).toBe(false)
    expect(env.reload).not.toHaveBeenCalled()
  })

  it('reloads offline under the service worker (it answers with its build), still once a minute', () => {
    const { env } = environment({ online: () => false, controlled: () => true })
    expect(reloadForMissingChunk(preloadError(), env)).toBe(true)
    expect(reloadForMissingChunk(preloadError(), env)).toBe(false)
    expect(env.reload).toHaveBeenCalledTimes(1)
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

describe('what Try again can do (chunkRetry, retryChunkLoad)', () => {
  it('reloads online, as often as asked', () => {
    const { env } = environment()
    expect(chunkRetry(env)).toBe('reload')
    expect(retryChunkLoad(env)).toBe(true)
    expect(retryChunkLoad(env)).toBe(true)
    expect(env.reload).toHaveBeenCalledTimes(2)
  })

  it('offline with no service worker: needs a connection, and does not reload', () => {
    const { env } = environment({ online: () => false })
    expect(canReloadApp(env)).toBe(false)
    expect(chunkRetry(env)).toBe('needs-connection')
    expect(retryChunkLoad(env)).toBe(false)
    expect(env.reload).not.toHaveBeenCalled()
  })

  it('offline under the service worker: reloads, until a reload has just landed on the same failure', () => {
    const { env, advance } = environment({ online: () => false, controlled: () => true })
    expect(canReloadApp(env)).toBe(true)
    expect(chunkRetry(env)).toBe('reload')
    // The automatic reload (or a Try again) reloads once...
    expect(reloadForMissingChunk(preloadError(), env)).toBe(true)
    // ...and the page that comes back fails the same way: wait for a connection.
    expect(chunkRetry(env)).toBe('when-online')
    expect(retryChunkLoad(env)).toBe(false)
    expect(env.reload).toHaveBeenCalledTimes(1)

    advance(60_000)
    expect(chunkRetry(env)).toBe('reload')
  })

  it('back online after that, reloads again', () => {
    let online = false
    const { env } = environment({ online: () => online, controlled: () => true })
    retryChunkLoad(env)
    expect(chunkRetry(env)).toBe('when-online')
    online = true
    expect(chunkRetry(env)).toBe('reload')
    expect(retryChunkLoad(env)).toBe(true)
  })
})
