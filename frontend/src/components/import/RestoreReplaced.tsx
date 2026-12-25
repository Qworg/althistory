import { useEffect, useRef, useState } from 'react'
import { announce } from '@/components/a11y/announcer'
import { focusWasLost } from '@/components/a11y/lostFocus'
import { useRollbackGraph } from '@/hooks/useGraphs'
import { gated, useKeyAccess } from '@/hooks/useKeyAccess'

/**
 * Takes back a "Replace graph" import: restores the version the graph was at
 * before it, saved as a new version (nothing is lost either way).
 */
export function RestoreReplaced({ graphId, version }: { graphId: string; version: number }) {
  const rollback = useRollbackGraph()
  const changing = useKeyAccess('write:graphs')
  const [savedAs, setSavedAs] = useState<number | null | undefined>(undefined)
  const [failure, setFailure] = useState<string | null>(null)
  // The button goes once it is done: its focus goes on to what came of it,
  // which is read with that; where it had none, it is said.
  const done = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (savedAs === undefined || !done.current) return
    if (focusWasLost()) done.current.focus()
    else announce(done.current.textContent ?? '')
  }, [savedAs])
  // Version 0 is a graph's first, which holds all a branch or an import began
  // with. Below it, the replace made the first version: there is none before.
  if (version < 0) return null

  const restore = async () => {
    setFailure(null)
    try {
      const restored = await rollback.mutateAsync({ id: graphId, version })
      setSavedAs(typeof restored?.restoredAsVersion === 'number' ? restored.restoredAsVersion : null)
    } catch (error) {
      setFailure(error instanceof Error && error.message ? error.message : 'The server did not say why.')
    }
  }

  return (
    <div className="rounded-lg border border-line bg-card p-4 text-sm text-ink-secondary">
      {savedAs !== undefined ? (
        <p ref={done} tabIndex={-1} className="rounded-sm text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected">
          Restored version {version}
          {savedAs !== null && ` as version ${savedAs}`}. The graph is as it was before the import.
        </p>
      ) : (
        <>
          <p>The graph as it was before the import is version {version} in Version history.</p>
          <button
            type="button"
            onClick={() => !rollback.isPending && void restore()}
            aria-disabled={rollback.isPending || undefined}
            {...gated(changing)}
            className="mt-2 rounded-md border border-line bg-card px-3 py-1.5 text-sm font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            {rollback.isPending ? 'Restoring…' : `Restore version ${version}`}
          </button>
        </>
      )}
      {failure && (
        <p role="alert" className="mt-2 text-danger">
          Couldn’t restore version {version}: {failure}
        </p>
      )}
    </div>
  )
}
