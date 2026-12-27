import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { subscribeMutationQueue, wasSent, type QueuedMutation } from '@/offline/mutationQueue'
import { editsOnTheWay, subscribeEditsOnTheWay, withEdits, type LaidEdit } from '@/offline/onTheWay'
import { queuedEditsIn } from '@/offline/queuedEdits'

interface Edits {
  queued: QueuedMutation[]
  /** Those sent since, and when: laid over what was read before then. */
  sent: Array<{ mutation: QueuedMutation; at: number }>
}
const NONE: Edits = { queued: [], sent: [] }

/**
 * The events or arcs read from the server as they will be once the edits
 * waiting on this device, and those on their way, are saved, so that they are drawn where they were put
 * and the next edit starts from there. An edit that is refused or discarded,
 * in any tab, is no longer laid over them; one that is sent is, until they are
 * read again. With no edit waiting this is `records` itself.
 *
 * @param updatedAt when `records` were last read (the query's `dataUpdatedAt`)
 */
export function useWithQueuedEdits<T extends { id: string; metadata?: unknown }>(
  kind: 'event' | 'arc',
  graphId: string | null,
  records: T[],
  updatedAt: number
): T[] {
  const held = useRef<Edits | null>(null)
  if (held.current === null) held.current = { queued: queuedEditsIn(kind, graphId), sent: [] }
  const [edits, setEdits] = useState<Edits>(held.current)
  const onTheWay = useSyncExternalStore(subscribeEditsOnTheWay, editsOnTheWay)

  useEffect(() => {
    const read = (before: Edits) => {
      const queued = queuedEditsIn(kind, graphId)
      const waiting = new Set(queued.map(({ id }) => id))
      const at = Date.now()
      const gone = before.queued.filter(({ id }) => !waiting.has(id) && wasSent(id))
      const sent = [...before.sent, ...gone.map((mutation) => ({ mutation, at }))]
      const now = queued.length === 0 && sent.length === 0 ? NONE : { queued, sent }
      held.current = now
      setEdits(now)
    }
    // Another graph has edits of its own; one sent while this was drawing is still seen.
    read(held.current!.queued.every((mutation) => mutation.graphId === graphId) ? held.current! : NONE)
    return subscribeMutationQueue(() => read(held.current!))
  }, [kind, graphId])

  return useMemo(() => {
    // What was saved since the records were read, by when; then what waits; then what is being sent, the latest last.
    const saved: Array<{ edit: Partial<LaidEdit>; at: number }> = edits.sent.map(({ mutation, at }) => ({ edit: mutation, at }))
    for (const edit of onTheWay) if (edit.answeredAt !== undefined) saved.push({ edit, at: edit.answeredAt })
    const since = saved.filter(({ at }) => updatedAt <= at).sort((a, b) => a.at - b.at)
    const byKey = new Map<string, Partial<LaidEdit>[]>()
    for (const edit of [...since.map((each) => each.edit), ...edits.queued, ...onTheWay.filter((each) => each.answeredAt === undefined)]) {
      // Another graph was opened just now: a branch has the same ids.
      if (edit.graphId !== graphId || !edit.entityKey?.startsWith(`${kind}:`)) continue
      byKey.set(edit.entityKey, [...(byKey.get(edit.entityKey) ?? []), edit])
    }
    if (byKey.size === 0) return records
    return records.map((record) => {
      const own = byKey.get(`${kind}:${record.id}`)
      return own ? withEdits(record, own) : record
    })
  }, [kind, graphId, records, updatedAt, edits, onTheWay])
}
