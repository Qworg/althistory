/**
 * What the build does to `public/sw.js` (the `precache-manifest` plugin in
 * vite.config.ts), kept here so it can be tested.
 *
 * A browser installs a new service worker only when the worker's bytes
 * change. `public/sw.js` is the same in every build, so without a stamp a
 * deploy would never install a worker that reads the deploy's chunk list: a
 * chunk new in it would not be cached for offline, and the old build's files
 * would stay in the one cache for ever. The build therefore writes an id of
 * its files, and of the worker's own source, into the worker's cache name:
 * each deploy installs a worker that caches its own files, and that worker's
 * activation deletes the old cache. The source counts too, so a deploy that
 * changes only `sw.js` still gets a cache of its own: a new worker shares its
 * cache name with the worker it would replace in practice never (a 32-bit
 * hash), and public/sw.js's install leaves a cache it did not create alone.
 */

/** The line in public/sw.js that the build rewrites. */
export const UNBUILT_ID_LINE = "const BUILD_ID = 'unbuilt'"

/**
 * An id of a build, from the names of its files and the worker's source (as
 * in `public/sw.js`, before the stamp). The names carry content hashes, so
 * any change to a script, stylesheet or font changes it; any change to the
 * worker does too. (FNV-1a, 32 bits: this tells builds apart, it guards
 * nothing.)
 */
export function buildIdOf(files: readonly string[], workerSource: string): string {
  let hash = 0x811c9dc5
  for (const char of `${[...files].sort().join('\n')}\0${workerSource}`) {
    hash ^= char.charCodeAt(0)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** The worker as built: its source stamped with the id of the build and of itself. */
export function buildServiceWorker(source: string, files: readonly string[]): string {
  return stampServiceWorker(source, buildIdOf(files, source))
}

/** The worker's source with the build's id in place of `unbuilt`. */
export function stampServiceWorker(source: string, buildId: string): string {
  if (!source.includes(UNBUILT_ID_LINE)) {
    throw new Error(`public/sw.js has no "${UNBUILT_ID_LINE}" line for the build to stamp`)
  }
  if (!/^[0-9a-z-]+$/.test(buildId)) throw new Error(`Not a build id: ${buildId}`)
  return source.replace(UNBUILT_ID_LINE, `const BUILD_ID = '${buildId}'`)
}
