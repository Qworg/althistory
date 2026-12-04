import type { CopyOperation } from '@/types'

/** Below this much elapsed time, or this much progress, a rate says nothing yet. */
const MIN_ELAPSED_MS = 2000
const MIN_PROGRESS = 1

/**
 * How long a running copy has left, in ms, or null while that cannot be told
 * (Req 11.3). The server's own estimate when it sends one; otherwise the
 * rate so far: the time taken for the progress made, for the progress left.
 * Copy times are wall-clock times (when the copy was made), not historical
 * dates.
 */
export function copyTimeLeft(
  operation: Pick<CopyOperation, 'progress' | 'created_at' | 'estimated_completion'>,
  now: number
): number | null {
  if (operation.estimated_completion) {
    const at = new Date(operation.estimated_completion).getTime()
    if (Number.isFinite(at)) return Math.max(0, at - now)
  }
  const progress = operation.progress
  if (!Number.isFinite(progress) || progress < MIN_PROGRESS || progress >= 100) return null
  const started = new Date(operation.created_at).getTime()
  const elapsed = now - started
  if (!Number.isFinite(elapsed) || elapsed < MIN_ELAPSED_MS) return null
  return (elapsed * (100 - progress)) / progress
}

/** "about 40 s left", "about 3 min left", "about 2 h left". */
export function formatTimeLeft(ms: number): string {
  const seconds = Math.ceil(ms / 1000)
  if (seconds < 5) return 'a few seconds left'
  if (seconds < 60) return `about ${Math.ceil(seconds / 5) * 5} s left`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `about ${minutes} min left`
  return `about ${Math.round(minutes / 60)} h left`
}
