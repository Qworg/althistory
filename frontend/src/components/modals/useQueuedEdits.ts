import { useCallback, useEffect, useRef, useState } from 'react'
import { queuedEditsOf, withQueuedEdits } from '@/offline/queuedEdits'
import { subscribeMutationQueue, wasSent, type QueuedMutation } from '@/offline/mutationQueue'

interface Editable {
  id: string
  metadata?: unknown
}

/**
 * The edits made offline to what an open form edits. The server does not have
 * them yet, so a form filled from its copy would show the old values, as if
 * the edit had been lost.
 *
 * @param onDropped an edit held was refused by the server or discarded, here or
 *   in another tab: `now` no longer lays it over what it is given.
 */
export function useQueuedEdits(kind: 'event' | 'arc', graphId: string | null, onDropped: () => void) {
  const held = useRef<QueuedMutation[]>([])
  // Those of them that have been sent.
  const sent = useRef<ReadonlySet<string>>(new Set())
  const [waiting, setWaiting] = useState(false)

  /** What the server last gave, as it will be once the edits held are sent. */
  const now = useCallback(<T extends Editable>(record: T): T => withQueuedEdits(record, held.current), [])

  /** What the form opens on, with the edits queued then. */
  const opened = useCallback(<T extends Editable>(record: T | null): T | null => {
    held.current = record ? queuedEditsOf(`${kind}:${record.id}`, graphId) : []
    sent.current = new Set()
    setWaiting(held.current.length > 0)
    return record && now(record)
  }, [kind, graphId, now])

  /**
   * The same thing read again. An edit sent is laid over the copy it was made
   * on until a later one is read: in between, the old copy would look like a
   * change made elsewhere.
   */
  const reread = useCallback(<T extends Editable>(record: T): T => {
    held.current = held.current.filter(({ id }) => !sent.current.has(id))
    return now(record)
  }, [now])

  const dropped = useRef(onDropped)
  useEffect(() => {
    dropped.current = onDropped
  })
  useEffect(
    () =>
      subscribeMutationQueue((queue) => {
        const queued = new Map(queue.map((edit) => [edit.id, edit]))
        const before = held.current
        sent.current = new Set(before.filter(({ id }) => !queued.has(id) && (sent.current.has(id) || wasSent(id))).map(({ id }) => id))
        // As it is in the queue: its dates may have been settled in a new calendar.
        held.current = before.filter(({ id }) => queued.has(id) || sent.current.has(id)).map((edit) => queued.get(edit.id) ?? edit)
        setWaiting(held.current.some(({ id }) => queued.has(id)))
        if (held.current.length < before.length) dropped.current()
      }),
    []
  )
  return { opened, reread, now, waiting }
}
