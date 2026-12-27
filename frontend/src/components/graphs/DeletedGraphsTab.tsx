import { useState } from 'react'
import { LoadFailed } from '@/components/ui/LoadFailed'
import { countNoun, quoted } from '@/components/branch/branchUi'
import { useGraphs, useRestoreGraph } from '@/hooks/useGraphs'
import { gated, useKeyAccess } from '@/hooks/useKeyAccess'
import type { Graph } from '@/types'
import { PermanentDeleteDialog } from './DeleteGraphDialog'

interface DeletedGraphsTabProps {
  /** The graphs that are not deleted. */
  graphs: readonly Graph[]
  /** Something happened here to say above the tabs' contents. */
  onDone: (message: string) => void
}

const ADMIN_ONLY = 'This browser’s key can’t delete graphs permanently (it needs admin).'

/** When it was deleted, in the viewer's own time (it is not historical time). */
function deletedOn(graph: Graph, timeStyle: 'short' | 'medium' = 'short'): string | null {
  const at = new Date(graph.deleted?.at ?? NaN)
  return Number.isNaN(at.getTime())
    ? null
    : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle }).format(at)
}

/** The deleted graphs, each with the way back and the way out for good. */
export function DeletedGraphsTab({ graphs, onDone }: DeletedGraphsTabProps) {
  const { data, error, refetch, isFetching, isLoading } = useGraphs({ status: 'deleted' })
  const restore = useRestoreGraph()
  const changing = useKeyAccess('write:graphs')
  const { allowed: isAdmin } = useKeyAccess('admin')
  const [removing, setRemoving] = useState<Graph | null>(null)
  const [failure, setFailure] = useState<{ id: string; reason: string } | null>(null)

  const handleRestore = async (graph: Graph) => {
    if (restore.isPending) return
    setFailure(null)
    try {
      await restore.mutateAsync(graph.id)
      onDone(`${quoted(graph.name)} was restored. It is in Graphs again.`)
    } catch (err) {
      setFailure({ id: graph.id, reason: err instanceof Error && err.message ? err.message : 'The server did not say why.' })
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <h3 className="font-display text-xl font-semibold text-ink">Deleted graphs</h3>
        <p className="mt-1 text-sm text-ink-secondary">
          A deleted graph keeps everything it held until you restore it or delete it permanently.
        </p>
      </div>
      {!data && error ? (
        <LoadFailed what="the deleted graphs" error={error} onRetry={() => void refetch()} isRetrying={isFetching} />
      ) : isLoading || !data ? (
        <p className="py-8 text-center text-ink-muted">Loading deleted graphs…</p>
      ) : data.graphs.length === 0 ? (
        <p className="py-8 text-center text-ink-muted">No deleted graphs.</p>
      ) : (
        <ul className="divide-y divide-line border-y border-line">
          {data.graphs.map((graph) => {
            const when = deletedOn(graph)
            // Two of one name are told apart by when they were deleted, to the second.
            const twin = data.graphs.some((other) => other.id !== graph.id && other.name === graph.name)
            const called = twin ? `${graph.name}, deleted ${deletedOn(graph, 'medium') ?? 'at an unknown time'}` : graph.name
            const restoring = restore.isPending && restore.variables === graph.id
            return (
              <li key={graph.id} data-graph-row className="px-3 py-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <h4 className="break-words text-base font-semibold text-ink">{graph.name}</h4>
                    <p className="mt-1 text-sm text-ink-muted">
                      {when && <>Deleted {when} · </>}
                      {countNoun(graph.metadata.eventCount, 'event')} · {countNoun(graph.metadata.arcCount, 'arc')}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void handleRestore(graph)}
                      // Not `disabled` in the row being restored: it holds the focus, and keeps it if that fails.
                      disabled={restore.isPending && !restoring}
                      aria-disabled={restoring || undefined}
                      aria-label={`Restore ${called}`}
                      className="rounded bg-baseline px-3 py-1 text-sm text-on-accent hover:bg-baseline/90 disabled:opacity-50 aria-disabled:opacity-50"
                      {...gated(changing)}
                    >
                      {restoring ? 'Restoring…' : 'Restore'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setRemoving(graph)}
                      disabled={restoring}
                      // The words on it come first, for a person who speaks them.
                      aria-label={`Delete permanently: ${called}`}
                      className="rounded border border-danger/40 px-3 py-1 text-sm text-danger hover:bg-danger/10 disabled:opacity-50"
                      {...gated({ allowed: isAdmin, reason: ADMIN_ONLY })}
                    >
                      Delete permanently…
                    </button>
                  </div>
                </div>
                {failure?.id === graph.id && (
                  <p role="alert" className="mt-3 rounded-md border border-danger/40 bg-danger/10 p-2 text-sm text-ink">
                    Couldn’t restore it: {failure.reason}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {removing && (
        <PermanentDeleteDialog
          graph={removing}
          graphs={graphs}
          onClose={() => setRemoving(null)}
          onDeleted={(complete) => {
            onDone(
              `${quoted(removing.name)} was permanently deleted.` +
                (complete ? '' : ' Some of its files could not be removed; the server removes them when it next starts.')
            )
            setRemoving(null)
          }}
        />
      )}
    </div>
  )
}
