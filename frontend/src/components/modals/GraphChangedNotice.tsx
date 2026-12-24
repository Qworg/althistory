import { useContext, useSyncExternalStore, type ReactNode } from 'react'
import { QueryClientContext, useQuery } from '@tanstack/react-query'
import { getWaitingSwitch, subscribeDialogHold } from '@/services/dialogHold'
import { getTabGraphId, subscribeTabGraph } from '@/services/activeGraph'
import { apiClient } from '@/services/api'
import { graphKeys } from '@/hooks/graphKeys'
import type { Graph } from '@/types'

export interface GraphChangedNoticeProps {
  /** The graph this dialog writes to; left out, the one the tab shows. */
  graphId?: string | null
  className?: string
}

/**
 * Said inside an open dialog when the active graph was changed elsewhere: what
 * it does still goes to the graph it was opened on, or can no longer go
 * anywhere if that graph is gone. Shows nothing otherwise.
 */
export function GraphChangedNotice({ graphId, className = '' }: GraphChangedNoticeProps) {
  const waiting = useSyncExternalStore(subscribeDialogHold, getWaitingSwitch, getWaitingSwitch)
  const tabGraphId = useSyncExternalStore(subscribeTabGraph, getTabGraphId, getTabGraphId)
  // Without a query client (a dialog drawn alone in a test) the graphs just have no names.
  const queryClient = useContext(QueryClientContext)
  const boundId = graphId ?? tabGraphId
  // Named from what is already read.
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
  const moved = now.name ? `The open graph was changed elsewhere to “${now.name}”.` : 'The open graph was changed elsewhere.'
  const applies = (
    <>
      {moved}{' '}
      {bound ? `What you do here still applies to “${bound}”.` : 'What you do here still applies to the graph it was opened on.'}
    </>
  )
  return (
    <div
      role="status"
      data-testid="graph-changed-notice"
      className={`rounded-md border border-line border-l-4 border-l-warning bg-subtle px-3 py-2 text-sm text-ink ${className}`}
    >
      {queryClient ? (
        <UnlessGone graphId={boundId} name={bound}>
          {applies}
        </UnlessGone>
      ) : (
        applies
      )}
    </div>
  )
}

/** How often the dialog's graph is asked after while the notice is up. */
const CHECK_MS = 15_000

/** `children`, unless the dialog's graph is gone: often why the open graph changed. */
function UnlessGone({ graphId, name, children }: { graphId: string; name: string | null; children: ReactNode }) {
  const { data, error } = useQuery({
    queryKey: graphKeys.detail(graphId),
    queryFn: () => apiClient.graphs.getById(graphId),
    refetchOnMount: 'always',
    refetchInterval: CHECK_MS,
  })
  const status = (error as { status?: unknown } | null)?.status
  if (data?.status !== 'deleted' && status !== 404 && status !== 403) return children
  return (
    <>
      {name ? `“${name}”, the graph this was opened on, is` : 'The graph this was opened on is'} no longer available, so
      nothing here can be saved. Copy anything you want to keep.
    </>
  )
}
