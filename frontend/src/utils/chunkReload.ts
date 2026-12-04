/**
 * A tab left open across a deploy asks for chunks the server no longer has
 * (#103). Vite announces each such failure with a `vite:preloadError` event;
 * reloading picks up the new build, whose chunks exist. One reload at most a
 * minute, so a chunk that is missing from the new build too (or a server that
 * answers every path with the page) cannot reload the tab for ever: past that,
 * the failure reaches the boundary around the part that needed the chunk,
 * which offers to try again.
 */

const RELOADED_AT_KEY = 'althistory:chunk-reload-at'
const MIN_RELOAD_INTERVAL_MS = 60_000

export interface ChunkReloadEnvironment {
  reload: () => void
  now: () => number
  online: () => boolean
  storage: Pick<Storage, 'getItem' | 'setItem'>
}

const browser = (): ChunkReloadEnvironment => ({
  reload: () => window.location.reload(),
  now: () => Date.now(),
  online: () => navigator.onLine,
  storage: window.sessionStorage,
})

/** Reload for a `vite:preloadError`, once a minute at most; true when it did. */
export function reloadForMissingChunk(event: Event, env: ChunkReloadEnvironment = browser()): boolean {
  // Offline, a reload would fail the same way: leave it to the boundary.
  if (!env.online()) return false
  let last = Number.NaN
  try {
    last = Number(env.storage.getItem(RELOADED_AT_KEY))
  } catch {
    // Storage refused: no guard to read, so no reload either.
    return false
  }
  const now = env.now()
  if (Number.isFinite(last) && last > 0 && now - last < MIN_RELOAD_INTERVAL_MS) return false
  try {
    env.storage.setItem(RELOADED_AT_KEY, String(now))
  } catch {
    return false
  }
  // Vite then resolves the import with nothing instead of throwing; the lazy
  // components wait for the reload (utils/lazyWithRetry).
  event.preventDefault()
  env.reload()
  return true
}

/** Listen for Vite's chunk-load failures for the life of the page. */
export function installChunkReload(): void {
  if (typeof window === 'undefined') return
  window.addEventListener('vite:preloadError', (event) => {
    reloadForMissingChunk(event)
  })
}
