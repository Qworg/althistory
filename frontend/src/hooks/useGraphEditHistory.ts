import { useCallback, useContext, useEffect, useMemo } from 'react'
import { QueryClientContext } from '@tanstack/react-query'
import type { Arc, CausalRelationship, DeletedArc, Event, InferredPressure } from '@/types'
import type { OfflineWriteOutcome } from '@/offline/offlineSync'
import { queuedWrite } from '@/offline/waiting'
import { announce } from '@/components/a11y/announcer'
import { BULK_WRITE_EVENT, type BulkWrite } from '@/services/bulkWrites'
import { useGlobalStore } from '@/stores/globalStore'
import { useActiveGraphId } from './useGraphs'
import { type EditHistory, type EditHistoryEntry, useEditHistory } from './useEditHistory'
import * as edits from './graphEdits'
import { endMoveRuns, hasUnsavedMoves } from './moveRuns'

export interface GraphEdits {
  eventCreated: (event: Event, link?: CausalRelationship) => void
  eventEdited: (before: Event, after: Event, description?: EditHistoryEntry['description']) => void
  arcCreated: (arc: Arc) => void
  arcEdited: (before: Arc, after: Arc) => void
  arcDeleted: (arc: Arc, held?: DeletedArc) => void
  linkCreated: (link: CausalRelationship, name: string) => void
  linkEdited: (before: CausalRelationship, after: CausalRelationship, name: string) => void
  linkDeleted: (link: CausalRelationship, name: string) => void
  pressureKept: (pressure: InferredPressure) => void
  pressureRemoved: (pressure: InferredPressure) => void
  /** A change that waits in the offline queue: it cannot be undone until it is sent, and nor can what came before it. */
  queued: (what: string, outcome: OfflineWriteOutcome<unknown>) => void
}

/** Says that a change is queued while it waits to be sent, and goes once it is; or that it was not saved. */
function untilSent(what: string, outcome: OfflineWriteOutcome<unknown>): () => string | null {
  const write = queuedWrite(outcome)
  return () => {
    const waits = write?.waits()
    if (waits) return `Queued: ${what}. ${waits}.`
    return write?.dropped() ? `Not saved: ${what}` : null
  }
}

/** How a link is named: its two events. */
export function linkName(cause: string | undefined, effect: string | undefined): string {
  return `${cause ?? 'an event'} → ${effect ?? 'an event'}`
}

const nothing = () => {}
/** Records nothing. */
const NOT_KEPT: GraphEdits = {
  eventCreated: nothing,
  eventEdited: nothing,
  arcCreated: nothing,
  arcEdited: nothing,
  arcDeleted: nothing,
  linkCreated: nothing,
  linkEdited: nothing,
  linkDeleted: nothing,
  pressureKept: nothing,
  pressureRemoved: nothing,
  // No line of it is shown, and its notice is silent.
  queued: (what, outcome) => announce(untilSent(what, outcome)() ?? ''),
}

export interface GraphEditHistory extends EditHistory {
  /** Puts a change made to the open graph into its history. */
  recorded: GraphEdits
  /** The same for a change made to the graph named (a form stays on the one it was opened on): kept only while that graph is the open one. */
  recordedIn: (graphId: string | null | undefined) => GraphEdits
}

/**
 * The open graph's one history of changes, whichever view makes them: Undo
 * always takes back the latest.
 */
export function useGraphEditHistory(): GraphEditHistory {
  const graphId = useActiveGraphId()
  const queryClient = useContext(QueryClientContext)
  // An undo pressed while a move is being saved is of that move.
  const underWay = useMemo(() => ({ any: () => hasUnsavedMoves(graphId), finish: () => endMoveRuns(graphId) }), [graphId])
  const history = useEditHistory({ resetKey: graphId, keepAs: 'graph', underWay })
  const { record: put, amend: replace, clear } = history
  // A write that ends after another graph was opened is not put in that one's history.
  const record = useCallback((entry: EditHistoryEntry) => put(entry, graphId), [put, graphId])
  const amend = useCallback((entry: EditHistoryEntry, next: EditHistoryEntry | null) => replace(entry, next, graphId), [replace, graphId])
  // What is said of a queued change is read again as the queue empties, and as the connection comes and goes.
  useGlobalStore((state) => state.pendingMutationCount)
  useGlobalStore((state) => state.isOnline)

  const recorded = useMemo<GraphEdits>(() => {
    const ctx = { queryClient, graphId }
    const keep = (entry: EditHistoryEntry | null) => {
      if (entry) record(entry)
    }
    return {
      eventCreated: (event, link) => keep(edits.eventCreated(ctx, event, link)),
      eventEdited: (before, after, description) => keep(edits.eventEdited(ctx, before, after, description)),
      arcCreated: (arc) => keep(edits.arcCreated(ctx, arc)),
      arcEdited: (before, after) => keep(edits.arcEdited(ctx, before, after)),
      arcDeleted: (arc, held) => keep(edits.arcDeleted(ctx, arc, held)),
      linkCreated: (link, name) => keep(edits.linkCreated(ctx, link, name)),
      linkEdited: (before, after, name) => keep(edits.linkEdited(ctx, before, after, name)),
      linkDeleted: (link, name) => keep(edits.linkDeleted(ctx, link, name)),
      pressureKept: (pressure) => keep(edits.pressureKept(ctx, pressure)),
      pressureRemoved: (pressure) => keep(edits.pressureRemoved(ctx, pressure)),
      queued: (what, outcome) => clear(untilSent(what, outcome), graphId),
    }
  }, [queryClient, record, clear, graphId])
  const recordedIn = useCallback((id: string | null | undefined) => (!id || id === graphId ? recorded : NOT_KEPT), [recorded, graphId])

  return { ...history, record, amend, recorded, recordedIn }
}

/**
 * Keeps the graph's history while any view is open (MainLayout calls it), and
 * forgets it when an import, a merge or a restore changes the graph whole:
 * Undo would otherwise take back an older change than the latest.
 */
export function useKeepGraphEditHistory(): void {
  const graphId = useActiveGraphId()
  const { clear } = useEditHistory({ resetKey: graphId, keepAs: 'graph' })
  const onBulkWrite = useCallback(
    (event: globalThis.Event) => {
      const write = (event as CustomEvent<BulkWrite>).detail
      if (write.graphId && graphId && write.graphId !== graphId) return
      const [it, version] = write.added ? ['them', 'the version from before them'] : ['it', 'the version before it']
      clear(`${write.what}. To take ${it} back, open Versions and restore ${version}.`, undefined, { saidElsewhere: write.saidThere })
    },
    [clear, graphId]
  )
  useEffect(() => {
    window.addEventListener(BULK_WRITE_EVENT, onBulkWrite)
    return () => window.removeEventListener(BULK_WRITE_EVENT, onBulkWrite)
  }, [onBulkWrite])
}
