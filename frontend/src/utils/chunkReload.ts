/**
 * A tab left open across a deploy asks for chunks the server no longer has
 * (#103). Vite announces each such failure with a `vite:preloadError` event;
 * reloading picks up the new build, whose chunks exist. One reload at most a
 * minute, so a chunk that is missing from the new build too (or a server that
 * answers every path with the page) cannot reload the tab for ever: past that,
 * the failure reaches the boundary around the part that needed the chunk,
 * which offers to try again.
 *
 * Offline, a reload helps only when the service worker controls the page: it
 * answers the reload with the build it installed. A worker is only installed
 * with its build's shell and file list (public/sw.js refuses an install
 * without them), and so holds that build, short of a single file it could not
 * fetch and no older cache had. A tab still running the build before a deploy
 * gets the new build that way. With no worker, an offline reload would fail
 * the same way, so none is made; nor, offline, within a minute of the last
 * reload for a chunk. That guard is the tab's, not a chunk's: it does not
 * say this chunk was tried, only that the page has just been reloaded.
 */

const RELOADED_AT_KEY = 'althistory:chunk-reload-at'
const MIN_RELOAD_INTERVAL_MS = 60_000

export interface ChunkReloadEnvironment {
  reload: () => void
  now: () => number
  online: () => boolean
  /** Whether the service worker controls the page (it answers a reload offline). */
  controlled: () => boolean
  storage: Pick<Storage, 'getItem' | 'setItem'>
}

/** The page's reload, behind an object so a test can stand in for it (jsdom cannot reload). */
export const page = {
  reload: (): void => window.location.reload(),
}

const browser = (): ChunkReloadEnvironment => ({
  reload: () => page.reload(),
  now: () => Date.now(),
  online: () => typeof navigator !== 'undefined' && navigator.onLine,
  controlled: () => typeof navigator !== 'undefined' && Boolean(navigator.serviceWorker?.controller),
  storage: window.sessionStorage,
})

/** When this tab last reloaded for a chunk, or null (none, or storage refused). */
function lastReload(env: ChunkReloadEnvironment): number | null {
  try {
    const at = Number(env.storage.getItem(RELOADED_AT_KEY))
    return Number.isFinite(at) && at > 0 ? at : null
  } catch {
    return null
  }
}

const reloadedRecently = (env: ChunkReloadEnvironment) => {
  const at = lastReload(env)
  return at !== null && env.now() - at < MIN_RELOAD_INTERVAL_MS
}

/** Note a reload for a chunk; false when storage refuses (then no reload is made). */
function markReload(env: ChunkReloadEnvironment): boolean {
  try {
    env.storage.setItem(RELOADED_AT_KEY, String(env.now()))
    return true
  } catch {
    return false
  }
}

/**
 * What Try again can do for a chunk that failed to load:
 * - `reload`: reload the page (online, or offline under the service worker);
 * - `needs-connection`: offline with no service worker, a reload would fail;
 * - `when-online`: offline, and the page reloaded for a chunk (this one or
 *   another) within the last minute: no other reload until back online.
 */
export type ChunkRetry = 'reload' | 'needs-connection' | 'when-online'

export function chunkRetry(env: ChunkReloadEnvironment = browser()): ChunkRetry {
  if (env.online()) return 'reload'
  if (!env.controlled()) return 'needs-connection'
  return reloadedRecently(env) ? 'when-online' : 'reload'
}

/** Whether a reload can load the app now: online, or offline with the service worker's cached build. */
export function canReloadApp(env: ChunkReloadEnvironment = browser()): boolean {
  return env.online() || env.controlled()
}

/** Reload for a `vite:preloadError`, once a minute at most; true when it did. */
export function reloadForMissingChunk(event: Event, env: ChunkReloadEnvironment = browser()): boolean {
  // A reload that would fail the same way is left to the boundary; so is one
  // within a minute of the last, or one whose guard storage refuses to keep.
  if (!canReloadApp(env) || reloadedRecently(env) || !markReload(env)) return false
  // Vite then resolves the import with nothing instead of throwing; the lazy
  // components wait for the reload (utils/lazyChunk).
  event.preventDefault()
  env.reload()
  return true
}

/**
 * "Try again" after a chunk failed to load: a new page, the only way to load
 * it (see utils/lazyChunk), with no once-a-minute guard since the user asked,
 * except offline within a minute of the last reload for a chunk. When
 * Try again cannot help (`chunkRetry`), nothing happens: false.
 */
export function retryChunkLoad(env: ChunkReloadEnvironment = browser()): boolean {
  if (chunkRetry(env) !== 'reload') return false
  markReload(env)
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
