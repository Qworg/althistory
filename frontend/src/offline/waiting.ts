/**
 * What waits in the offline queue to be sent. A queue can hold writes while the
 * device is online too: the server did not answer the replay, or refused it to
 * this browser's key. What the server holds is then not yet what was changed
 * here, so a step that depends on those writes cannot be judged by asking it.
 */

import { DEMO_MODE } from '@/demo/flag'
import { isOnline } from './connectivity'
import { getQueuedMutations, wasSent } from './mutationQueue'
import { mayBeSameGraph } from './mutationReplay'
import type { OfflineWriteOutcome } from './offlineSync'

/** Whether a write to the graph waits to be sent; with `entityKey` (`event:<id>`), one to that event or arc. */
export function hasWaiting(graphId: string | null | undefined, entityKey?: string): boolean {
  // The demo never queues (see `submitMutation`).
  if (DEMO_MODE) return false
  return getQueuedMutations().some(
    (mutation) => mayBeSameGraph(mutation.graphId, graphId) && (entityKey === undefined || mutation.entityKey === entityKey)
  )
}

/** When a write that waits is sent, as a sentence without its stop. */
export const whenSent = (): string => (isOnline() ? 'It is not sent yet' : 'It is sent when you are back online')

/** What becomes of a write that was queued. */
export interface QueuedWrite {
  /** {@link whenSent}, for as long as it waits; then null. */
  waits: () => string | null
  /** It never will be sent: the server refused it, or it was discarded. */
  dropped: () => boolean
}

/** The {@link QueuedWrite} of a write that was queued; undefined for one that was sent. */
export function queuedWrite(outcome: unknown): QueuedWrite | undefined {
  const queued = outcome as OfflineWriteOutcome<unknown> | null | undefined
  if (queued?.delivery !== 'queued') return undefined
  const { id } = queued.mutation
  const isQueued = () => getQueuedMutations().some((mutation) => mutation.id === id)
  return {
    waits: () => (isQueued() ? whenSent() : null),
    dropped: () => !wasSent(id) && !isQueued(),
  }
}
