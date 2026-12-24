/**
 * What waits in the offline queue to be sent. A queue can hold writes while the
 * device is online too: the server did not answer the replay, or refused it to
 * this browser's key. What the server holds is then not yet what was changed
 * here, so a step that depends on those writes cannot be judged by asking it.
 */

import { DEMO_MODE } from '@/demo/flag'
import { isOnline } from './connectivity'
import { getQueuedMutations } from './mutationQueue'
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

/** A line that holds while one write waits in the queue; null once it is sent (or given up). */
export type WaitingLine = () => string | null

/** The {@link WaitingLine} of a write that was queued; undefined for one that was sent. */
export function waitingLine(outcome: unknown): WaitingLine | undefined {
  const queued = outcome as OfflineWriteOutcome<unknown> | null | undefined
  if (queued?.delivery !== 'queued') return undefined
  const id = queued.mutation?.id
  return () => (getQueuedMutations().some((mutation) => mutation.id === id) ? whenSent() : null)
}
