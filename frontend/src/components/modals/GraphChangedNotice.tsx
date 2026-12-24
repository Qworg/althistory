import { useContext, useSyncExternalStore } from 'react'
import { QueryClientContext } from '@tanstack/react-query'
import { getWaitingSwitch, subscribeDialogHold } from '@/services/dialogHold'
import { getTabGraphId, subscribeTabGraph } from '@/services/activeGraph'
import { graphKeys } from '@/hooks/graphKeys'
import type { Graph } from '@/types'

export interface GraphChangedNoticeProps {
  /** The graph this dialog writes to; left out, the one the tab shows. */
  graphId?: string | null
  className?: string
}

/**
 * Said inside an open dialog when the active graph was changed elsewhere: what
 * it does still goes to the graph it was opened on. Shows nothing otherwise.
 */
export function GraphChangedNotice({ graphId, className = '' }: GraphChangedNoticeProps) {
  const waiting = useSyncExternalStore(subscribeDialogHold, getWaitingSwitch, getWaitingSwitch)
  const tabGraphId = useSyncExternalStore(subscribeTabGraph, getTabGraphId, getTabGraphId)
  // Without a query client (a dialog drawn alone in a test) the graphs just have no names.
  const queryClient = useContext(QueryClientContext)
  const boundId = graphId ?? tabGraphId
  // Named from what is already read: a dialog asks the server nothing for this.
  const nameOf = (id: string | null) => {
    if (!id || !queryClient) return null
    const name = queryClient.getQueryData<Graph>(graphKeys.detail(id))?.name
    if (name) return name
    for (const [, list] of queryClient.getQueriesData<{ graphs: Graph[] }>({ queryKey: graphKeys.lists() })) {
      const graph = list?.graphs?.find((g) => g.id === id)
      if (graph) return graph.name
    }
    return null
  }

  const now = waiting
    ? { id: waiting.id, name: waiting.name ?? nameOf(waiting.id) }
    : boundId !== tabGraphId
      ? { id: tabGraphId, name: nameOf(tabGraphId) }
      : null
  if (!now || !boundId || now.id === boundId) return null

  const bound = nameOf(boundId)
  return (
    <div
      role="status"
      data-testid="graph-changed-notice"
      className={`rounded-md border border-line border-l-4 border-l-warning bg-subtle px-3 py-2 text-sm text-ink ${className}`}
    >
      {now.name ? `The open graph was changed elsewhere to “${now.name}”.` : 'The open graph was changed elsewhere.'}{' '}
      {bound ? `What you do here still applies to “${bound}”.` : 'What you do here still applies to the graph it was opened on.'}
    </div>
  )
}
