import { useCallback } from 'react'
import { useDeleteEvent, useRestoreEvent } from '@/hooks/useAPI'
import { useGlobalStore } from '@/stores/globalStore'
import type { EditHistoryEntry } from '@/hooks/useEditHistory'
import type { CausalRelationship, ErrorState, Event } from '@/types'
import { apiErrorType, isRefusal } from '@/services/rateLimitNotice'
import { getTabGraphId } from '@/services/activeGraph'
import { isOnline } from '@/offline/connectivity'
import { changedSince, goneSince, isFinal, linksAt, readEvent, sameLink, sameValue } from './graphEdits'

/** An error's message as the end of a sentence: no stop of its own, so the caller's does not double it. */
function sentence(error: unknown): string {
  const text = error instanceof Error && error.message ? error.message : 'unknown error'
  return text.replace(/[.\s]+$/, '')
}

/** The status the server answered a failed request with, if it answered. */
const statusOf = (error: unknown): unknown => (error as { status?: unknown } | null)?.status

/** The graph this tab has open now, as the rest of the app reads it. */
function openGraphId(): string | null {
  return getTabGraphId()
}

/**
 * The lasting notices these entries have left, by notice id, with the graph each
 * belongs to. They name events of that graph, so they go when another graph is
 * opened (as the edit history itself is reset). This listener lives at module
 * scope, not in a component, so it works whichever view is mounted.
 */
const noticeGraph = new Map<string, string | null>()

if (typeof window !== 'undefined') {
  const onGraphSwitched = (event: globalThis.Event) => {
    const now = (event as CustomEvent<{ graphId?: string | null }>).detail?.graphId ?? openGraphId()
    const { errors, removeError } = useGlobalStore.getState()
    for (const [id, graph] of noticeGraph) {
      if (graph === now) continue
      if (errors.some((e) => e.id === id)) removeError(id)
      noticeGraph.delete(id)
    }
  }
  window.addEventListener('graph-switched', onGraphSwitched)
  // A hot reload evaluates this module again: do not leave the old listener.
  import.meta.hot?.dispose(() => window.removeEventListener('graph-switched', onGraphSwitched))
}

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
 * A delete queued while offline is not recorded: the server has not seen it,
 * and the replay queue owns it.
 */
export function useUndoableEventDelete(record: (entry: EditHistoryEntry) => void) {
  // mutateAsync is stable across renders, so the entries' closures, which
  // outlive this render, keep working.
  const { mutateAsync: deleteEvent } = useDeleteEvent()
  const { mutateAsync: restoreEvent } = useRestoreEvent()
  const addError = useGlobalStore((state) => state.addError)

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
      if (outcome.delivery === 'queued') return
      // An earlier undo may have restored this event: it is gone again.
      restoredEvents.get(event.id)?.()
      restoredEvents.delete(event.id)

      // This entry's lasting notices, by id, two slots per history entry (so two
      // events with identical text never share a notice):
      //  - state: what is true of the event now ("is back, but 2 links weren't
      //    restored"). Taken down only by a step that changes that state: an undo
      //    that restores the event, or a redo that deletes it.
      //  - failure: why the last attempt failed. Replaced on every attempt.
      let stateSlot: string[] = []
      let failureSlot: string[] = []
      /** The event as the undo left it, with the ids of its links: what a redo may delete. */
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

      const takeDown = (ids: string[]) => {
        const { errors, removeError } = useGlobalStore.getState()
        for (const id of ids) {
          if (errors.some((e) => e.id === id)) removeError(id)
          noticeGraph.delete(id)
        }
      }
      const clearState = () => {
        takeDown(stateSlot)
        stateSlot = []
      }
      const clearFailure = () => {
        takeDown(failureSlot)
        failureSlot = []
      }

      /**
       * A lasting notice for this entry, tied to the event's graph. If another
       * graph has been opened since, it names events nobody is looking at, so
       * it is not posted.
       */
      const tell = (
        message: string,
        kind: 'state' | 'failure',
        type: ErrorState['type'] = 'general'
      ) => {
        if (openGraphId() !== graphId) return
        const id = addError({ type, message })
        ;(kind === 'state' ? stateSlot : failureSlot).push(id)
        noticeGraph.set(id, graphId)
      }

      record({
        description,
        // One request, which the server does whole or not at all.
        undo: async () => {
          clearFailure()
          if (!isOnline()) {
            tell('You are offline, so the deletion cannot be undone yet.', 'failure', 'network')
            return false
          }
          try {
            const { lostLinks, releasedFromArc, ...restored } = await restoreEvent({ id: event.id, ...scope })
            left = restored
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
              // Someone else put it back, or an older version was restored:
              // what the undo is for is done.
              restoredEvents.set(event.id, clearState)
              tell(`"${event.description}" is already back in the graph.`, 'state', 'info')
              return true
            }
            const gone = statusOf(error) === 404
            const why = gone
              ? 'the graph has no record of its deletion'
              : isRefusal(error)
                ? 'the server is busy, try again shortly'
                : sentence(error).split(event.id).join('it')
            tell(
              `"${event.description}" could not be restored: ${why}.${gone ? '' : ' It is still in Version history.'}`,
              'failure',
              apiErrorType(error, 'network')
            )
            // What will not come back must not stand before the older changes.
            return isFinal(error) ? { standAside: `Nothing was undone: "${event.description}" could not be restored.` } : false
          }
        },
        redo: async () => {
          clearFailure()
          // Restored, then changed, linked or deleted somewhere else: that is
          // not this entry's to delete. (Offline there is nothing to ask, and
          // the delete is queued, as the first one would be.)
          const now = isOnline() ? await readEvent(event.id, scope) : undefined
          if (now === null) return goneSince('redo', event.description)
          const touching = now && (await linksAt(event.id, scope))
          if (isOnline() && !(now && touching)) {
            tell(`"${event.description}" could not be deleted again: it could not be read.`, 'failure', 'network')
            return false
          }
          if (now && touching) {
            const same =
              (['description', 'actor', 'target', 'timestamp'] as const).every((field) => sameValue(field, now[field], left.event[field])) &&
              sameValue('metadata', now.metadata ?? {}, left.event.metadata ?? {}) &&
              touching.every((link) => {
                const was = links.find((other) => other.id === link.id)
                return left.links.includes(link.id) && (!was || sameLink(link, was))
              })
            if (!same) return changedSince('redo', event.description)
          }
          try {
            const again = await deleteEvent({ id: event.id, ...scope })
            // Deleted again (or queued to be, offline): "is back, but…" no longer holds.
            clearState()
            restoredEvents.delete(event.id)
            if (again.delivery !== 'sent') {
              tell('You are offline; it will be deleted again when you reconnect.', 'failure', 'network')
            }
            return true
          } catch (error) {
            tell(
              `"${event.description}" could not be deleted again: ${
                isRefusal(error) ? 'the server is busy, try again shortly' : sentence(error)
              }.`,
              'failure',
              'network'
            )
            return false
          }
        },
      })
    },
    [record, addError, deleteEvent, restoreEvent]
  )
}
