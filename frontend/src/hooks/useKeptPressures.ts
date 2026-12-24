import { useCallback, useContext, useState } from 'react'
import { QueryClientContext } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import type { InferredPressure } from '@/types'
import { useActiveGraphId } from './useGraphs'
import { useGraphEditHistory } from './useGraphEditHistory'
import { type KeyAccess, useKeyAccess } from './useKeyAccess'

export interface KeptPressures {
  /** Whether this browser's key may keep and remove pressures. */
  access: KeyAccess
  /** A write is on its way. */
  busy: boolean
  /** Why the last one failed. */
  error: string | null
  /** Makes a suggested pressure a record of the graph. Answers whether it is one now. */
  keep: (pressure: InferredPressure) => Promise<boolean>
  /** Takes a kept pressure out of the graph. Answers whether it is gone now. */
  remove: (pressure: InferredPressure) => Promise<boolean>
  clearError: () => void
}

/** Keeping the pressures the graph suggests, and removing kept ones: both can be undone. */
export function useKeptPressures(): KeptPressures {
  const graphId = useActiveGraphId()
  const queryClient = useContext(QueryClientContext)
  const { recorded } = useGraphEditHistory()
  const access = useKeyAccess('write:events')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const run = useCallback(
    async (write: () => Promise<unknown>, done: number, record: () => void, what: string): Promise<boolean> => {
      setBusy(true)
      setError(null)
      try {
        await write()
        record()
      } catch (failure) {
        // Someone else did it first: it is as asked, and theirs to undo.
        if ((failure as { status?: unknown } | null)?.status !== done) {
          setError(`${what} ${failure instanceof Error ? failure.message : 'Try again.'}`)
          return false
        }
      } finally {
        setBusy(false)
        for (const root of ['inference', 'graphs']) void queryClient?.invalidateQueries({ queryKey: [root] })
      }
      return true
    },
    [queryClient]
  )

  const scope = graphId ? { graphId } : undefined
  return {
    access,
    busy,
    error,
    keep: (pressure) =>
      run(() => apiClient.inference.keepPressure(pressure, scope), 409, () => recorded.pressureKept(pressure), 'The pressure could not be kept.'),
    remove: (pressure) =>
      run(() => apiClient.inference.removePressure(pressure.id, scope), 404, () => recorded.pressureRemoved(pressure), 'The pressure could not be removed.'),
    clearError: useCallback(() => setError(null), []),
  }
}
