/**
 * Code-split components whose load can be tried again (#103).
 *
 * `React.lazy` keeps the promise it was given: once a chunk fails to load (the
 * connection dropped, or a deploy removed it while this tab was open), the
 * component throws that same error on every render, and "Try again" cannot
 * help. A component made here starts a fresh `React.lazy` after a failure, so
 * the next render after `retryFailedChunks()` fetches the chunk again.
 */
import { createElement, lazy, type ComponentType, type LazyExoticComponent } from 'react'

/** A code-split chunk that could not be loaded: the boundaries offer to try again. */
export class ChunkLoadError extends Error {
  /** What the import threw. */
  readonly original: unknown

  constructor(original: unknown) {
    super(`Could not load part of the app: ${original instanceof Error ? original.message : String(original)}`)
    this.name = 'ChunkLoadError'
    this.original = original
  }
}

/** The resets of every lazy component whose last load failed. */
const failed = new Set<() => void>()

/** Let every component whose chunk failed to load fetch it again at its next render. */
export function retryFailedChunks(): void {
  const resets = [...failed]
  failed.clear()
  for (const reset of resets) reset()
}

/**
 * `React.lazy`, for a named export, with a load that can be tried again.
 *
 * `load` is the dynamic import; `pick` takes the component from the module.
 */
export function lazyWithRetry<M, P extends object>(
  load: () => Promise<M>,
  pick: (module: M) => ComponentType<P>
): ComponentType<P> {
  let current: LazyExoticComponent<ComponentType<P>>
  const reset = () => {
    current = lazy(() =>
      load().then(
        (module) =>
          // Undefined when the vite:preloadError handler has started a reload
          // (utils/chunkReload): wait for it, rather than show a failure.
          module === undefined ? new Promise<never>(() => undefined) : { default: pick(module) },
        (error: unknown) => {
          failed.add(reset)
          throw new ChunkLoadError(error)
        }
      )
    )
  }
  reset()
  const Retryable = (props: P) => createElement(current as ComponentType<P>, props)
  return Retryable
}
