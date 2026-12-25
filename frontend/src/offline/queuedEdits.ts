import { calendarsReadFor } from '@/services/graphCalendar'
import { applyMetadataPatch } from './metadataPatch'
import { getQueuedMutations, type QueuedMutation } from './mutationQueue'
import { withDatesIn } from './queuedDates'

/** The edits of one event or arc (`event:<id>`, `arc:<id>`) that this device has not sent yet, oldest first. */
export function queuedEditsOf(entityKey: string, graphId: string | null): QueuedMutation[] {
  return getQueuedMutations().filter(
    (mutation) => mutation.method === 'PUT' && mutation.entityKey === entityKey && mutation.graphId === graphId
  )
}

/**
 * An edit as it reads in the graph's calendars now. Where they have changed
 * since it was made, it has the date the person gave, not the moment that was:
 * so it is shown until they say which of the two it keeps
 * (`CalendarHeldPrompt`), and a save of the form does not say it for them.
 */
function asWritten(edit: QueuedMutation): QueuedMutation {
  const now = edit.calendar === undefined ? undefined : calendarsReadFor(edit.graphId)
  if (now === undefined) return edit
  const there = withDatesIn(edit, now)
  return there.ok ? there.mutation : edit
}

/** The same for every event, or every arc, of a graph. */
export function queuedEditsIn(kind: 'event' | 'arc', graphId: string | null): QueuedMutation[] {
  return getQueuedMutations().filter(
    (mutation) => mutation.method === 'PUT' && mutation.graphId === graphId && mutation.entityKey?.startsWith(`${kind}:`)
  )
}

/** `record` as it will be once `edits` are sent; the record itself when there are none. */
export function withQueuedEdits<T extends { metadata?: unknown }>(record: T, edits: readonly QueuedMutation[]): T {
  return edits.map(asWritten).reduce<T>((shown, { body, metadataPatch }) => {
    const next = { ...shown, ...(typeof body === 'object' ? body : null) }
    if (metadataPatch) next.metadata = applyMetadataPatch(next.metadata, metadataPatch)
    return next
  }, record)
}
