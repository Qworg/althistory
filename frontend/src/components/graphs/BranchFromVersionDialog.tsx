import { useId, useState, type FormEvent } from 'react'
import { ModalBase } from '@/components/modals/ModalBase'
import { useDiscardGuard } from '@/components/modals/useDiscardGuard'
import { PRIMARY_BUTTON, quoted, SECONDARY_BUTTON } from '@/components/branch/branchUi'
import { useBranchGraph, useSwitchGraph, type BranchMade } from '@/hooks/useGraphs'
import { StillWorking } from '@/components/ui/Waiting'
import { BranchCreated, OpenMadeBranch } from '@/components/branch/BranchOutcome'
import { branchFailureText, branchToOpen, type BranchMadeBefore } from '@/services/failureText'

/** The API's limit on a graph name. */
const API_NAME_LIMIT = 255

const reasonOf = (error: unknown): string => {
  const message = error instanceof Error ? error.message.trim() : ''
  if (!message) return 'The server did not say why.'
  return /[.!?]$/.test(message) ? message : `${message}.`
}

export interface BranchFromVersionDialogProps {
  graphId: string
  graphName: string | undefined
  version: number
  /** The name given to the version, if any. */
  label?: string
  onClose: () => void
}

/**
 * A branch that starts from an earlier version: the graph as it was then,
 * with that version recorded as the point it was forked at, so a later
 * comparison or merge knows what the two had in common.
 */
export function BranchFromVersionDialog({ graphId, graphName, version, label, onClose }: BranchFromVersionDialogProps) {
  const branchGraph = useBranchGraph()
  const switchGraph = useSwitchGraph({ quiet: true })
  const id = useId()
  const graph = graphName ?? 'this graph'
  const suggestedName = `${graphName ? `${graphName} — ` : ''}from ${label ? quoted(label) : `version ${version}`}`.slice(0, API_NAME_LIMIT)
  const suggestedDescription = `Branched from version ${version}${label ? ` (${quoted(label)})` : ''}.`
  const [name, setName] = useState(suggestedName)
  const [description, setDescription] = useState(suggestedDescription)
  const [created, setCreated] = useState<BranchMade | null>(null)
  const [madeBefore, setMadeBefore] = useState<BranchMadeBefore | null>(null)
  const [error, setError] = useState<string | null>(null)
  const busy = branchGraph.isPending || switchGraph.isPending
  const dirty = !created && (name !== suggestedName || description !== suggestedDescription)
  const { requestClose, dialog: discardDialog } = useDiscardGuard(dirty, onClose)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!name.trim() || busy) return
    setError(null)
    setMadeBefore(null)
    try {
      setCreated(
        await branchGraph.mutateAsync({
          id: graphId,
          data: { branchName: name.trim(), description: description.trim() || undefined, version },
        })
      )
    } catch (err) {
      setError(branchFailureText(err, name))
      setMadeBefore(branchToOpen(err))
    }
  }

  const openBranch = async (branch: BranchMadeBefore) => {
    setError(null)
    try {
      await switchGraph.mutateAsync(branch.id)
      onClose()
    } catch (err) {
      setError(`Couldn’t switch to ${quoted(branch.name)}: ${reasonOf(err)}`)
    }
  }

  const field =
    'w-full rounded-md border border-line bg-card px-3 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-selected'

  return (
    <ModalBase
      isOpen
      graphId={graphId}
      onClose={requestClose}
      title={`Branch from version ${version}`}
      size="lg"
      busy={busy}
      footer={
        <div className="flex flex-wrap justify-end gap-3">
          {created ? (
            <>
              <button type="button" onClick={onClose} disabled={busy} className={SECONDARY_BUTTON}>
                Stay on {graph}
              </button>
              <button type="button" onClick={() => void openBranch(created)} disabled={busy} className={PRIMARY_BUTTON}>
                {switchGraph.isPending ? 'Switching…' : 'Switch to branch'}
              </button>
            </>
          ) : (
            <>
              <button type="button" onClick={requestClose} disabled={busy} className={SECONDARY_BUTTON}>
                Cancel
              </button>
              <button type="submit" form={`${id}-form`} disabled={!name.trim() || busy} className={PRIMARY_BUTTON}>
                {branchGraph.isPending ? 'Creating branch…' : 'Create branch'}
              </button>
            </>
          )}
        </div>
      }
    >
      {discardDialog}
      <div className="space-y-4 text-sm text-ink-secondary">
        {created ? (
          <p role="status" className="text-ink">
            <BranchCreated branch={created} source={graph} /> {created.madeFrom === undefined && `${graph} is unchanged.`}
          </p>
        ) : (
          <form id={`${id}-form`} onSubmit={submit} className="space-y-4" noValidate>
            <p>
              The branch starts as <span className="font-medium text-ink">{graph}</span> was at version {version}
              {label ? ` (${quoted(label)})` : ''}, without what was changed since. {graph} stays as it is.
            </p>
            <div>
              <label htmlFor={`${id}-name`} className="mb-1 block font-medium text-ink">
                Branch name
              </label>
              <input
                id={`${id}-name`}
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={API_NAME_LIMIT}
                required
                aria-invalid={!name.trim() || undefined}
                aria-describedby={!name.trim() ? `${id}-hint` : undefined}
                disabled={busy}
                data-autofocus
                className={field}
              />
              {!name.trim() && (
                <p id={`${id}-hint`} className="mt-1 text-xs text-danger">
                  Give the branch a name.
                </p>
              )}
            </div>
            <div>
              <label htmlFor={`${id}-description`} className="mb-1 block font-medium text-ink">
                Description <span className="font-normal text-ink-muted">(optional)</span>
              </label>
              <textarea
                id={`${id}-description`}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                rows={2}
                disabled={busy}
                className={field}
              />
            </div>
            {branchGraph.isPending && <StillWorking late="A large graph can take a minute." />}
          </form>
        )}
        {error && (
          <div role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-ink">
            {error}
            <OpenMadeBranch branch={madeBefore} onOpen={() => madeBefore && void openBranch(madeBefore)} disabled={busy} />
          </div>
        )}
      </div>
    </ModalBase>
  )
}
