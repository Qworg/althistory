import { useId, useState, type FormEvent } from 'react'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ModalBase } from '@/components/modals/ModalBase'
import { countNoun, joinList, quoted, SECONDARY_BUTTON } from '@/components/branch/branchUi'
import { useDeleteGraphPermanently, useVersionCount } from '@/hooks/useGraphs'
import type { Graph } from '@/types'
import { branchLabel, nextOpenGraph } from './graphTree'

/** "22 events, 4 arcs, 17 causal links and 50 versions": all that a graph holds. */
function contentsOf({ metadata }: Graph, versions?: number | null): string {
  return joinList([
    countNoun(metadata.eventCount, 'event'),
    countNoun(metadata.arcCount, 'arc'),
    countNoun(metadata.relationshipCount, 'causal link'),
    versions == null ? 'version history' : countNoun(versions, 'version'),
  ])
}

interface DeleteGraphDialogProps {
  graph: Graph
  /** Every graph listed: its branches, and what opens next, are among them. */
  graphs: readonly Graph[]
  activeGraphId: string | null
  isDeleting: boolean
  onConfirm: () => void | Promise<void>
  onCancel: () => void
}

/** Says what goes with a graph, what becomes of its branches, and that it can come back. */
export function DeleteGraphDialog({ graph, graphs, activeGraphId, isDeleting, onConfirm, onCancel }: DeleteGraphDialogProps) {
  const versions = useVersionCount(graph.id)

  const branches = graphs.filter((each) => each.parentGraphId === graph.id && each.status !== 'deleted')
  const names = branches.map((branch) => quoted(branchLabel(branch, graph)))
  const listed = names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} more`] : names
  const next = nextOpenGraph(graphs, graph)
  const message = [
    `Its ${contentsOf(graph, versions)} go with it.`,
    branches.length > 0 &&
      `${branches.length === 1 ? 'Its branch' : 'Its branches'} ${joinList(listed)} ${branches.length === 1 ? 'stays' : 'stay'}, ` +
        'but can’t be compared or merged with it while it is deleted.',
    graph.id === activeGraphId &&
      (next ? `This graph is open: ${quoted(next.name)} opens in its place.` : 'This graph is open, and no other is there to open in its place.'),
    'You can restore it from Deleted in the Graph Manager.',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <ConfirmDialog
      isOpen
      title={`Delete ${quoted(graph.name)}?`}
      message={message}
      confirmLabel="Delete"
      onConfirm={onConfirm}
      onCancel={onCancel}
      isLoading={isDeleting}
      loadingLabel="Deleting..."
    />
  )
}

interface PermanentDeleteDialogProps {
  graph: Graph
  /** The graphs that are not deleted: a branch among them keeps no way back. */
  graphs: readonly Graph[]
  onClose: () => void
  /** `complete` is false when some of its files are left for the server's next start. */
  onDeleted: (complete: boolean) => void
}

/** A name as it can be typed: the page shows a run of spaces as one. The server compares it the same way. */
const asTyped = (name: string): string => name.normalize('NFC').replace(/\s+/g, ' ').trim()

/** The one deletion that cannot be undone: asked for by typing the graph's name. */
export function PermanentDeleteDialog({ graph, graphs, onClose, onDeleted }: PermanentDeleteDialogProps) {
  const [typed, setTyped] = useState('')
  const [error, setError] = useState<string | null>(null)
  const deletion = useDeleteGraphPermanently()
  const id = useId()
  const matches = asTyped(typed) === asTyped(graph.name)
  const hasBranches = graphs.some((each) => each.parentGraphId === graph.id)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!matches || deletion.isPending) return
    setError(null)
    try {
      onDeleted((await deletion.mutateAsync({ id: graph.id, name: graph.name })) !== false)
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'The server did not say why.')
    }
  }

  return (
    <ModalBase
      isOpen
      onClose={onClose}
      title={`Permanently delete ${quoted(graph.name)}?`}
      size="md"
      busy={deletion.isPending}
      // A deleted graph is never the open one: a change of that is nothing to this dialog.
      graphNotice={false}
      footer={
        <div className="flex flex-wrap justify-end gap-3">
          <button type="button" onClick={onClose} disabled={deletion.isPending} className={SECONDARY_BUTTON}>
            Cancel
          </button>
          <button
            type="submit"
            form={`${id}-form`}
            disabled={!matches || deletion.isPending}
            className="inline-flex items-center justify-center rounded-md bg-danger px-4 py-2 text-sm font-semibold text-on-accent hover:bg-danger/90 focus:outline-none focus-visible:ring-2 focus-visible:ring-danger focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {deletion.isPending ? 'Deleting…' : 'Delete permanently'}
          </button>
        </div>
      }
    >
      <form id={`${id}-form`} onSubmit={submit} className="space-y-3 text-sm text-ink">
        <p>
          Its {contentsOf(graph)} are removed for good, with the server’s backups and exports of it. Files you downloaded
          stay. This cannot be undone.
          {hasBranches && ' Its branches stay, but can never be compared or merged with it again.'}
        </p>
        <div>
          <label htmlFor={`${id}-name`} className="mb-1 block font-medium">
            Type <span className="select-all break-words font-semibold">{graph.name}</span> to confirm
          </label>
          <input
            id={`${id}-name`}
            type="text"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            autoComplete="off"
            data-autofocus
            disabled={deletion.isPending}
            className="w-full rounded-md border border-line bg-card px-3 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-selected"
          />
        </div>
        {error && (
          <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3">
            Couldn’t delete it: {error}
          </p>
        )}
      </form>
    </ModalBase>
  )
}
