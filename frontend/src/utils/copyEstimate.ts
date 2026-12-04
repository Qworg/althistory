/** Below this much time watched, or this much progress made, a rate says nothing yet. */
const MIN_ELAPSED_MS = 2000
const MIN_PROGRESS = 1

/** A copy's progress (percent) as this browser saw it, at a time on this browser's clock. */
export interface CopyObservation {
  progress: number
  at: number
}

/**
 * How long a running copy has left, in ms, or null while that cannot be told
 * (Req 11.3): the rate seen since this browser first saw the copy, for the
 * progress left. Both times are this browser's, so a server clock that runs
 * ahead or behind (the copy's `created_at`) does not skew it.
 */
export function copyTimeLeft(first: CopyObservation, latest: CopyObservation): number | null {
  const progress = latest.progress
  if (!Number.isFinite(progress) || progress >= 100) return null
  const made = progress - first.progress
  const elapsed = latest.at - first.at
  if (!Number.isFinite(made) || made < MIN_PROGRESS) return null
  if (!Number.isFinite(elapsed) || elapsed < MIN_ELAPSED_MS) return null
  return (elapsed * (100 - progress)) / made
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
