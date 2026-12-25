import { getQueuedMutations, type QueuedMutation } from './mutationQueue'
import { withEdits } from './onTheWay'

/** The edits of one event or arc (`event:<id>`, `arc:<id>`) that this device has not sent yet, oldest first. */
export function queuedEditsOf(entityKey: string, graphId: string | null): QueuedMutation[] {
  return getQueuedMutations().filter(
    (mutation) => mutation.method === 'PUT' && mutation.entityKey === entityKey && mutation.graphId === graphId
  )
}

/** The same for every event, or every arc, of a graph. */
export function queuedEditsIn(kind: 'event' | 'arc', graphId: string | null): QueuedMutation[] {
  return getQueuedMutations().filter(
    (mutation) => mutation.method === 'PUT' && mutation.graphId === graphId && mutation.entityKey?.startsWith(`${kind}:`)
  )
}

/** `record` as it will be once `edits` are sent; the record itself when there are none. */
export function withQueuedEdits<T extends { metadata?: unknown }>(record: T, edits: readonly QueuedMutation[]): T {
  return withEdits(record, edits)
}
