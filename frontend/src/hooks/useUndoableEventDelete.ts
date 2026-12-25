import { useCallback } from 'react'
import { useDeleteEvent, useRestoreEvent } from '@/hooks/useAPI'
import type { EditHistoryEntry } from '@/hooks/useEditHistory'
import type { CausalRelationship, Event } from '@/types'
import { apiErrorType, isRefusal } from '@/services/rateLimitNotice'
import { getTabGraphId } from '@/services/activeGraph'
import { isOnline } from '@/offline/connectivity'
import type { OfflineWriteOutcome } from '@/offline/offlineSync'
import { hasWaiting, queuedWrite } from '@/offline/waiting'
import { changedSince, dropReason, goneSince, linksAt, readEvent, ReadFailed, sameLink, sameValue, Tries } from './graphEdits'
import { entryNotices } from './undoNotices'

/** An error's message as the end of a sentence: no stop of its own, so the caller's does not double it. */
function sentence(error: unknown): string {
  const text = error instanceof Error && error.message ? error.message : 'unknown error'
  return text.replace(/[.\s]+$/, '')
}

/** The status the server answered a failed request with, if it answered. */
const statusOf = (error: unknown): unknown => (error as { status?: unknown } | null)?.status

/**
 * The restored events that still have a "weren't restored" notice, by event id,
 * each with the function that takes it down. Deleting such an event by any other
 * route makes the notice false ("is back").
 */
const restoredEvents = new Map<string, () => void>()

/** At most this many links are named in a notice; the rest are counted. */
const MAX_NAMED_LINKS = 3

/**
 * Delete an event and record how to take it back.
 *
 * Undo asks the server to restore the event, which brings it back under the
 * same id with its links and its place in an arc, so a branch, a merge or an
 * older version still knows it. Redo deletes it again.
 *
 * A delete that is queued is not recorded: the server has not seen it, and the
 * replay queue owns it. `queued` is told instead, as nothing before it can be
 * undone until it is sent.
 */
export function useUndoableEventDelete(record: (entry: EditHistoryEntry) => void, queued?: (what: string, outcome: OfflineWriteOutcome<unknown>) => void) {
  // mutateAsync is stable across renders, so the entries' closures, which
  // outlive this render, keep working.
  const { mutateAsync: deleteEvent } = useDeleteEvent()
  const { mutateAsync: restoreEvent } = useRestoreEvent()

  return useCallback(
    async (
      event: Event,
      relationships: CausalRelationship[],
      /** The graph's events (the caller's query data), to name a link's other end. */
      graphEvents: readonly Event[],
      /** The graph the event is in: the delete, its undo and its redo all go there. */
      graphId: string | null = getTabGraphId()
    ): Promise<void> => {
      const scope = graphId ? { graphId } : {}
      const links = relationships.filter(
        (link) => link.cause_event_id === event.id || link.effect_event_id === event.id
      )
      const outcome = await deleteEvent({ id: event.id, ...scope })
      if (outcome.delivery === 'queued') {
        queued?.(`delete "${event.description}"`, outcome)
        return
      }
      // An earlier undo may have restored this event: it is gone again.
      restoredEvents.get(event.id)?.()
      restoredEvents.delete(event.id)

      const tries = new Tries()
      const notices = entryNotices(graphId)
      const { tell } = notices
      const clearState = () => notices.clear('state')
      const clearFailure = () => notices.clear('failure')
      /**
       * The event as this entry last knew it, with the ids of its links: what a
       * redo may delete. When someone else brought it back it stays as it was
       * before the deletion, so that what they did with it since is not deleted.
       */
      let left = { event, links: links.map((link) => link.id) }
      const linkCount = links.length
      const description = `deleted "${event.description}"${
        linkCount ? ` and its ${linkCount} causal link${linkCount === 1 ? '' : 's'}` : ''
      }`

      /** An event's name where the graph's events have it, or its id. */
      const nameOf = (id: string): string => {
        if (id === event.id) return `"${event.description}"`
        // The graph's events as the caller read them (the store keeps none, #95)
        const known = graphEvents.find((e) => e.id === id)
        return known ? `"${known.description}"` : id
      }

      record({
        description,
        needs: 'write:events',
        // One request, which the server does whole or not at all.
        undo: async () => {
          clearFailure()
          if (!isOnline()) {
            tell('You are offline, so the deletion cannot be undone yet.', 'failure', 'network')
            return false
          }
          if (hasWaiting(graphId)) {
            // The delete itself may be one of them: then it is not gone yet.
            tell('Earlier changes are still waiting to be sent, so the deletion cannot be undone yet.', 'failure', 'info')
            return false
          }
          try {
            const { lostLinks, releasedFromArc, ...restored } = await tries.send(() => restoreEvent({ id: event.id, ...scope }))
            left = restored
            tries.reset()
            // A step that restores the event follows a delete, which already took
            // down what was said before, so there is nothing to clear here.
            restoredEvents.set(event.id, clearState)
            if (lostLinks.length > 0) {
              const named = lostLinks
                .slice(0, MAX_NAMED_LINKS)
                .map(
                  (link) => `${nameOf(link.causeEventId)} → ${nameOf(link.effectEventId)} (${sentence(new Error(link.reason))})`
                )
              const more = lostLinks.length - named.length
              tell(
                `"${event.description}" is back, but ${lostLinks.length} of its causal links could not be restored: ${
                  more > 0 ? `${named.join(', ')}, and ${more} more` : named.join(', ')
                }.`,
                'state'
              )
            }
            if (releasedFromArc) {
              tell(
                `"${event.description}" is back, but not in its arc, which was deleted or no longer covers its date.`,
                'state'
              )
            }
            return true
          } catch (error) {
            if (statusOf(error) === 409) {
              // An undo of ours that got no answer put it back, or someone else
              // did: what the undo is for is done.
              const ours = tries.mayBeDone
              let touching: CausalRelationship[]
              try {
                if (!(await readEvent(event.id, scope))) return goneSince('undo', event.description)
                touching = await linksAt(event.id, scope)
              } catch (unread) {
                tell(`"${event.description}" is back, but it could not be read.`, 'failure', apiErrorType(unread instanceof ReadFailed ? unread.why : unread, 'network'))
                return false
              }
              tries.reset()
              restoredEvents.set(event.id, clearState)
              const lost = links.filter((link) => !touching.some((other) => other.id === link.id)).length
              if (lost > 0) tell(`"${event.description}" is back, but without ${lost} of its causal links.`, 'state')
              else if (!ours) tell(`"${event.description}" is already back in the graph.`, 'state', 'info')
              return true
            }
            const gone = statusOf(error) === 404
            // What will not come back must not stand before the older changes.
            const kept = tries.keeps(error)
            const failedTwice = !kept && Number(statusOf(error)) >= 500
            const because = failedTwice ? `, because ${dropReason(error)}` : ''
            const why = gone
              ? 'the graph has no record of its deletion'
              : failedTwice
                ? 'the server failed twice'
                : isRefusal(error)
                  ? 'the server is busy, try again shortly'
                  : sentence(error).split(event.id).join('it')
            tell(
              `"${event.description}" could not be restored: ${why}.${gone ? '' : ' It is still in Version history.'}`,
              'failure',
              apiErrorType(error, 'network')
            )
            return kept ? false : { standAside: `Nothing was undone: "${event.description}" could not be restored${because}.` }
          }
        },
        redo: async () => {
          clearFailure()
          // Restored, then changed, linked or deleted somewhere else: that is
          // not this entry's to delete. (Offline there is nothing to ask, nor
          // while a change to it waits to be sent: the delete is queued then,
          // as the first one would be.)
          if (isOnline() && !hasWaiting(graphId, `event:${event.id}`)) {
            let now: Event | null
            let touching: CausalRelationship[] = []
            try {
              now = await readEvent(event.id, scope)
              if (now) touching = await linksAt(event.id, scope)
            } catch (unread) {
              tell(`"${event.description}" could not be deleted again: it could not be read.`, 'failure', apiErrorType(unread instanceof ReadFailed ? unread.why : unread, 'network'))
              return false
            }
            if (!now) {
              if (!tries.mayBeDone) return goneSince('redo', event.description)
              // The last attempt deleted it, though its answer was lost.
              tries.reset()
              clearState()
              restoredEvents.delete(event.id)
              return true
            }
            const { event: was, links: known } = left
            const same =
              (['description', 'actor', 'target', 'timestamp'] as const).every((field) => sameValue(field, now[field], was[field])) &&
              sameValue('metadata', now.metadata ?? {}, was.metadata ?? {}) &&
              touching.every((link) => {
                const before = links.find((other) => other.id === link.id)
                return known.includes(link.id) && (!before || sameLink(link, before))
              })
            if (!same) return changedSince('redo', event.description)
          }
          try {
            const again = await tries.send(() => deleteEvent({ id: event.id, ...scope }))
            tries.reset()
            // Deleted again (or queued to be, offline): "is back, but…" no longer holds.
            clearState()
            restoredEvents.delete(event.id)
            const write = queuedWrite(again)
            if (!write) return true
            tell(
              isOnline() ? 'It will be deleted again once the changes before it are sent.' : 'You are offline; it will be deleted again when you reconnect.',
              'failure',
              'network'
            )
            return { queued: write }
          } catch (error) {
            if (statusOf(error) === 404) return goneSince('redo', event.description)
            if (!tries.keeps(error)) {
              return { standAside: `Nothing was redone: "${event.description}" could not be deleted again, because ${dropReason(error)}.` }
            }
            tell(
              `"${event.description}" could not be deleted again: ${
                isRefusal(error) ? 'the server is busy, try again shortly' : sentence(error)
              }.`,
              'failure',
              apiErrorType(error, 'network')
            )
            return false
          }
        },
      })
    },
    [record, queued, deleteEvent, restoreEvent]
  )
}
