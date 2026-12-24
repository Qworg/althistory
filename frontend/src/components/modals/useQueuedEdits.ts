import { useCallback, useEffect, useRef, useState } from 'react'
import { queuedEditsOf, withQueuedEdits } from '@/offline/queuedEdits'
import { subscribeMutationQueue, type QueuedMutation } from '@/offline/mutationQueue'

/**
 * The edits made offline to what an open form edits. The server does not have
 * them yet, so a form filled from its copy would show the old values, as if
 * the edit had been lost.
 */
export function useQueuedEdits(kind: 'event' | 'arc', graphId: string | null) {
  const held = useRef<QueuedMutation[]>([])
  // The edits held that still wait to be sent.
  const [waiting, setWaiting] = useState(false)

  /** What the form opens on, as it will be once the queued edits are sent. */
  const opened = useCallback(<T extends { id: string; metadata?: unknown }>(record: T | null): T | null => {
    held.current = record ? queuedEditsOf(`${kind}:${record.id}`, graphId) : []
    setWaiting(held.current.length > 0)
    return record && withQueuedEdits(record, held.current)
  }, [kind, graphId])

  /**
   * The same thing read again. An edit is laid over the copy it was made on
   * until a later one is read, not until it is sent: in between, the old copy
   * would look like a change made elsewhere.
   */
  const reread = useCallback(<T extends { id: string; metadata?: unknown }>(record: T): T => {
    const queued = new Set(queuedEditsOf(`${kind}:${record.id}`, graphId).map(({ id }) => id))
    held.current = held.current.filter(({ id }) => queued.has(id))
    return withQueuedEdits(record, held.current)
  }, [kind, graphId])

  useEffect(
    () => subscribeMutationQueue((queue) => setWaiting(held.current.some(({ id }) => queue.some((mutation) => mutation.id === id)))),
    []
  )
  return { opened, reread, waiting }
}
