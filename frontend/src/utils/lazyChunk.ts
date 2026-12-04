/**
 * Code-split components whose failure to load can be told apart (#103).
 *
 * A chunk can fail to load: the connection dropped, or a deploy removed it
 * while this tab was open. The failure is thrown as a `ChunkLoadError`, which
 * the boundaries (`ChunkLoadBoundary`, the view's `ErrorBoundary`) answer with
 * "couldn't load" and a Try again that reloads the page
 * (`retryChunkLoad`, utils/chunkReload).
 *
 * Try again cannot simply import the chunk again: Chromium keeps a failed
 * dynamic `import()` in the page's module map, and every later import of that
 * URL fails at once without a request. Only a new page loads it.
 */
import { lazy, type ComponentType } from 'react'

/** A code-split chunk that could not be loaded. */
export class ChunkLoadError extends Error {
  /** What the import threw. */
  readonly original: unknown

  constructor(original: unknown) {
    super(`Could not load part of the app: ${original instanceof Error ? original.message : String(original)}`)
    this.name = 'ChunkLoadError'
    this.original = original
  }
}

/**
 * `React.lazy`, for a named export, whose failure to load is a `ChunkLoadError`.
 *
 * `load` is the dynamic import; `pick` takes the component from the module.
 */
export function lazyChunk<M, P extends object>(
  load: () => Promise<M>,
  pick: (module: M) => ComponentType<P>
): ComponentType<P> {
  return lazy(() =>
    load().then(
      (module) =>
        // Undefined when the vite:preloadError handler has started a reload
        // (utils/chunkReload): wait for it, rather than show a failure.
        module === undefined ? new Promise<never>(() => undefined) : { default: pick(module) },
      (error: unknown) => {
        throw new ChunkLoadError(error)
      }
    )
  ) as unknown as ComponentType<P>
}
