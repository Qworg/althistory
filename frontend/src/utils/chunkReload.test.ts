import { describe, it, expect, vi, afterEach } from 'vitest'
import { canReloadApp, page, reloadForMissingChunk, retryChunkLoad, type ChunkReloadEnvironment } from './chunkReload'

function environment(overrides: Partial<ChunkReloadEnvironment> = {}) {
  const stored = new Map<string, string>()
  let now = 1_000_000
  const env = {
    reload: vi.fn(),
    now: () => now,
    canReload: () => true,
    storage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    },
    ...overrides,
  }
  return { env, advance: (ms: number) => (now += ms) }
}

const preloadError = () => new Event('vite:preloadError', { cancelable: true })

describe('canReloadApp', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    // jsdom has no service worker container: take back the stand-in.
    Reflect.deleteProperty(navigator, 'serviceWorker')
  })
  const controller = (worker: object | null) =>
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, get: () => ({ controller: worker }) })

  it('is true online', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    expect(canReloadApp()).toBe(true)
  })

  it('offline, is true only when the service worker controls the page (it answers with its cached build)', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    expect(canReloadApp()).toBe(false)
    controller({})
    expect(canReloadApp()).toBe(true)
    controller(null)
    expect(canReloadApp()).toBe(false)
  })

  it('lets Try again reload offline under the service worker, and not without it', () => {
    const reload = vi.spyOn(page, 'reload').mockImplementation(() => {})
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    expect(retryChunkLoad()).toBe(false)
    expect(reload).not.toHaveBeenCalled()
    controller({})
    expect(retryChunkLoad()).toBe(true)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('lets a missing chunk reload the page offline under the service worker, still once a minute', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    controller({})
    const { env } = environment({ canReload: canReloadApp })
    expect(reloadForMissingChunk(preloadError(), env)).toBe(true)
    expect(reloadForMissingChunk(preloadError(), env)).toBe(false)
    expect(env.reload).toHaveBeenCalledTimes(1)
  })
})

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

  it('does not reload when a reload cannot load the app (offline, no service worker)', () => {
    const { env } = environment({ canReload: () => false })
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
