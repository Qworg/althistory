import { useState } from 'react'
import { useGlobalStore } from '@/stores/globalStore'
import { useRestoreGraph } from '@/hooks/useGraphs'
import { gated, useKeyAccess } from '@/hooks/useKeyAccess'
import { getHttpStatus } from './mutationReplay'
import { discardGraphWrites, releaseGraphWrites } from './offlineSync'

/**
 * Edits made offline in a graph that has been deleted since. They wait here
 * while it can be restored, instead of being thrown away. It renders inside
 * the notification stack, as `UnscopedPrompt` does.
 */
export function DeletedGraphPrompt() {
  const waiting = useGlobalStore((state) => state.deletedGraphMutations)
  // The graph hooks need a query client; nothing here mounts them until asked.
  return waiting.map((graph) => <PromptBody key={graph.graphId} {...graph} />)
}

/** The prompt is gone with its decision; leave focus on the page, not on <body>. */
const focusPage = () => document.getElementById('main-view')?.focus({ preventScroll: true })

function PromptBody({ graphId, name, count }: { graphId: string; name: string; count: number }) {
  const restore = useRestoreGraph()
  const changing = useKeyAccess('write:graphs')
  const [confirming, setConfirming] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const one = count === 1
  const changes = `${count} ${one ? 'change' : 'changes'}`
  const button =
    'rounded-md px-3 py-1.5 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-selected focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50'
  const quiet = `${button} border border-line text-ink hover:bg-subtle`

  const handleRestore = async () => {
    if (restore.isPending) return
    setFailure(null)
    try {
      await restore.mutateAsync(graphId)
      focusPage()
    } catch (error) {
      // Restored or removed for good by someone else: the next try says which.
      if ([404, 409].includes(getHttpStatus(error) ?? 0)) {
        releaseGraphWrites(graphId)
        focusPage()
      } else setFailure(error instanceof Error && error.message ? error.message : 'The server did not say why.')
    }
  }

  return (
    <div
      role="group"
      aria-label={`Changes made in the deleted graph ${name}`}
      data-testid="deleted-graph-prompt"
      className="pointer-events-auto rounded-lg border border-line bg-card px-4 py-3 text-sm text-ink shadow-lg"
    >
      <p className="break-words">
        {changes} saved on this device {one ? 'was' : 'were'} made in “{name}”, which has been deleted. {one ? 'It stays' : 'They stay'} here
        until you restore the graph or discard {one ? 'it' : 'them'}.
      </p>
      {failure && (
        // Said by the live region around the prompts.
        <p data-testid="deleted-graph-problem" className="mt-2">
          Couldn’t restore it: {failure}
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {confirming ? (
          <>
            <button
              type="button"
              onClick={() => {
                discardGraphWrites(graphId)
                focusPage()
              }}
              className={`${button} border border-danger bg-danger/10 text-danger hover:bg-danger/20`}
            >
              Discard {changes}?
            </button>
            <button type="button" onClick={() => setConfirming(false)} className={quiet}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              // Not `disabled`: it holds the focus, and keeps it if that fails.
              aria-disabled={restore.isPending || undefined}
              onClick={() => void handleRestore()}
              className={`${button} bg-ink text-canvas hover:opacity-90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50`}
              {...gated(changing)}
            >
              {restore.isPending ? 'Restoring…' : 'Restore the graph'}
            </button>
            <button type="button" disabled={restore.isPending} onClick={() => setConfirming(true)} className={quiet}>
              Discard
            </button>
          </>
        )}
      </div>
    </div>
  )
}
