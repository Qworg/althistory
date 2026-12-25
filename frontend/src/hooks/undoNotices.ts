import { getTabGraphId } from '@/services/activeGraph'
import { useGlobalStore } from '@/stores/globalStore'
import type { ErrorState } from '@/types'

/**
 * The lasting notices that undo entries have left, by notice id, with the graph
 * each belongs to. They name what is in that graph, so they go when another
 * graph is opened (as the edit history itself is reset). This listener lives at
 * module scope, not in a component, so it works whichever view is mounted.
 */
const noticeGraph = new Map<string, string | null>()

function takeDown(ids: string[]): void {
  const { errors, removeError } = useGlobalStore.getState()
  for (const id of ids) {
    if (errors.some((e) => e.id === id)) removeError(id)
    noticeGraph.delete(id)
  }
}

if (typeof window !== 'undefined') {
  const onGraphSwitched = (event: globalThis.Event) => {
    const now = (event as CustomEvent<{ graphId?: string | null }>).detail?.graphId ?? getTabGraphId()
    takeDown([...noticeGraph].filter(([, graph]) => graph !== now).map(([id]) => id))
  }
  window.addEventListener('graph-switched', onGraphSwitched)
  // A hot reload evaluates this module again: do not leave the old listener.
  import.meta.hot?.dispose(() => window.removeEventListener('graph-switched', onGraphSwitched))
}

/**
 * One undo entry's notices, by id, so two entries that read the same never
 * share one:
 *  - state: what is true of the entity now ("is back, but 2 links weren't
 *    restored"). Taken down only by a step that changes that state.
 *  - failure: why the last attempt failed. Taken down by the next attempt.
 */
export interface EntryNotices {
  tell: (message: string, kind: 'state' | 'failure', type?: ErrorState['type']) => void
  clear: (kind: 'state' | 'failure') => void
}

export function entryNotices(graphId: string | null | undefined): EntryNotices {
  const slots: Record<'state' | 'failure', string[]> = { state: [], failure: [] }
  return {
    tell: (message, kind, type = 'general') => {
      // Another graph has been opened since: this names what nobody is looking at.
      if (graphId && getTabGraphId() !== graphId) return
      const id = useGlobalStore.getState().addError({ type, message })
      slots[kind].push(id)
      noticeGraph.set(id, graphId ?? getTabGraphId())
    },
    clear: (kind) => {
      takeDown(slots[kind])
      slots[kind] = []
    },
  }
}
